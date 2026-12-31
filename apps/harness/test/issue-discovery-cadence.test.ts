import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Duration, Effect, Fiber, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { makeRepositoryRecord } from "@ready-for-agent/db-service/test"
import {
  GitHubRequestError,
  GitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  activateRepositoryPolling,
  enqueueRefreshRepositoryJob,
  suspendRepositoryPolling,
} from "@ready-for-agent/graphql-api"
import {
  IssueReconciler,
  type ReconciliationError,
} from "@ready-for-agent/issue-reconciler"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  WorkItemLifecycle,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { makeIssueDiscoveryCadence } from "../src/server/issue-discovery-cadence.js"
import { runJobWorker } from "../src/server/job-worker.js"
import {
  type PowerSource,
  readPowerSource,
} from "../src/server/power-source.js"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test"

// Up to an hour of simulated polling uses real database work, which takes
// several times longer when CI runs other test files on the same cores.
setDefaultTimeout(20_000)

const minutes = (count: number) => count * 60_000
/**
 * Discoveries at 0, 2, 6 and 14 minutes reach the longest delay. Each waits for
 * the next poll, so the last one can be two minutes later.
 */
const untilQuiet = minutes(17)
const start = Date.parse("2026-12-29T08:00:00Z")

let dispose: (() => Promise<void>) | undefined
const azureToken = process.env.AZURE_DEVOPS_EXT_PAT
beforeEach(() => {
  process.env.AZURE_DEVOPS_EXT_PAT = "test"
})
afterEach(async () => {
  await dispose?.()
  dispose = undefined
  if (azureToken === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
  else process.env.AZURE_DEVOPS_EXT_PAT = azureToken
})

/** The real worker, queue and database, with a counted Forge. */
const harness = async (
  options: {
    power?: PowerSource
    paused?: boolean
    forge?: "github" | "gitlab" | "azure-devops"
  } = {},
) => {
  const state = {
    power: options.power ?? ("battery" as PowerSource),
    changed: false,
    failure: undefined as ReconciliationError | undefined,
    workItems: [] as object[],
  }
  const calls = { discoveries: 0, counts: 0, gate: 0, handoffs: 0, repairs: 0 }
  const forge = {
    countOpenNonDraftPullRequests: () =>
      Effect.sync(() => {
        calls.counts++
        return 3
      }),
    observeCiGate: () =>
      Effect.sync(() => {
        calls.gate++
        return {
          defaultBranch: "main",
          observations: [
            { identity: "ci", kind: "observed" as const, runs: [] },
          ],
        }
      }),
    getPullRequestLifecycleStatus: () =>
      Effect.sync(() => {
        calls.handoffs++
        return { _tag: "open" as const }
      }),
  }
  const lifecycle = Layer.succeed(WorkItemLifecycle, {
    maxDurations: { implement: Duration.hours(2) },
    recoverOrphanedStepRuns: Effect.succeed(0),
    listWorkItemsForRepository: () => Effect.sync(() => state.workItems),
    considerAutomaticCiRepair: () =>
      Effect.sync(() => {
        calls.repairs++
        return null
      }),
    considerSpecValidation: () => Effect.void,
    stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
    completeParkedAttentionWhenIssueNoLongerRelevant: () => Effect.succeed(0),
    releaseWaitingForBlockers: () => Effect.succeed(0),
    releaseWaitingForCiRepair: () => Effect.succeed(0),
  } as never)
  const reconciler = Layer.succeed(IssueReconciler, {
    reconcile: () =>
      Effect.suspend(() => {
        calls.discoveries++
        if (state.failure !== undefined) return Effect.fail(state.failure)
        return Effect.succeed({
          fetched: 1,
          inserted: 0,
          updated: state.changed ? 1 : 0,
          deleted: 0,
          unchanged: state.changed ? 0 : 1,
          competingObservations: [],
        })
      }),
  })
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      lifecycle,
      reconciler,
      stubGitHubServiceLayer(forge),
      stubGitLabServiceLayer({
        ...forge,
        hasAmbientCredentials: () => Effect.succeed(true),
      }),
      stubAzureDevOpsServiceLayer(forge),
    ).pipe(
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(DatabaseTest),
      Layer.provideMerge(
        Layer.effectDiscard(TestClock.setTime(start)).pipe(
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  )
  const db = await runtime.runPromise(DbService)
  const { id } = await runtime.runPromise(
    db.addRepository({
      forge: options.forge ?? "github",
      forgeHost: "forge.example",
      projectPath: "acme/widgets",
      localPath: "/repos/widgets",
      isBare: true,
    }),
  )
  await runtime.runPromise(
    options.paused === false
      ? db.unpauseRepository(id)
      : db.pauseRepository(id),
  )
  const sql = await runtime.runPromise(SqlClient.SqlClient)
  await runtime.runPromise(sql`
    INSERT INTO ci_gate_definition (id, repository_id, identity, display_label, kind, created_at, updated_at)
    VALUES ('cgd-1', ${id}, 'ci', 'CI', 'workflow', 0, 0)`)
  const cadence = makeIssueDiscoveryCadence(Effect.sync(() => state.power))
  await runtime.runPromise(activateRepositoryPolling(id))
  // Leave only the schedule, so counts start with a scheduled attempt.
  await runtime.runPromise(
    sql`DELETE FROM job_queue WHERE queue='issue-refresh'`,
  )
  await runtime.runPromise(
    sql`UPDATE job_queue SET available_at=${start + 1_000}`,
  )
  const worker = runtime.runFork(
    runJobWorker({
      // Idle polls are most of the work. With 20% jitter this still polls
      // within every 5-second step.
      idlePollInterval: Duration.seconds(4),
      samplePollingDelay: Effect.succeed(Duration.seconds(37)),
      cadence,
    }),
  )
  const clock = await runtime.runPromise(
    TestClock.testClockWith(Effect.succeed),
  )
  // Database work takes real time. Both worker loops sleep again once it ends.
  const settled = async () => {
    while (clock.stateUnsafe().sleeps.length < 2) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  dispose = async () => {
    await runtime.runPromise(Fiber.interrupt(worker))
    await runtime.dispose()
  }
  return {
    calls,
    state,
    cadence,
    id,
    db,
    sql,
    runtime,
    /** What happened while this much time passed. */
    during: async (ms: number) => {
      const before = { ...calls }
      await settled()
      for (let left = ms; left > 0; left -= 5_000) {
        await runtime.runPromise(TestClock.adjust(Math.min(left, 5_000)))
        await settled()
      }
      return {
        discoveries: calls.discoveries - before.discoveries,
        counts: calls.counts - before.counts,
        gate: calls.gate - before.gate,
        handoffs: calls.handoffs - before.handoffs,
        repairs: calls.repairs - before.repairs,
      }
    },
  }
}

describe("a quiet 30 minutes", () => {
  test.each(["external", "unknown"] as const)(
    "keeps the normal cadence when power is %s",
    async (power) => {
      const { during, cadence, id } = await harness({ power })
      const seen = await during(minutes(30))
      expect(seen.discoveries).toBeGreaterThanOrEqual(45)
      expect(seen.discoveries).toBe(seen.gate)
      expect(cadence.delaySeconds(id)).toBe(0)
    },
  )

  test.each(["github", "gitlab", "azure-devops"] as const)(
    "discovers a paused %s Repository five times on battery and still checks CI",
    async (forge) => {
      const { during, cadence, id } = await harness({ forge })
      const seen = await during(minutes(30))
      expect(seen.discoveries).toBe(5)
      expect(seen.counts).toBe(forge === "azure-devops" ? 0 : 5)
      expect(seen.gate).toBeGreaterThanOrEqual(45)
      expect(seen.repairs).toBe(seen.gate)
      expect(cadence.delaySeconds(id)).toBe(600)
    },
  )

  test("slows an unpaused Repository only after repeated unchanged results", async () => {
    const { during, cadence, id } = await harness({ paused: false })
    expect((await during(minutes(1))).discoveries).toBe(2)
    expect(cadence.delaySeconds(id)).toBe(0)
    expect((await during(minutes(29))).discoveries).toBe(5)
  })
})

describe("the normal cadence returns", () => {
  const expectPrompt = async ({
    during,
  }: Awaited<ReturnType<typeof harness>>) => {
    expect((await during(45_000)).discoveries).toBeGreaterThanOrEqual(1)
  }
  const quietHarness = async () => {
    const quiet = await harness()
    await quiet.during(untilQuiet)
    expect((await quiet.during(45_000)).discoveries).toBe(0)
    return quiet
  }

  test.each(["external", "unknown"] as const)(
    "when power becomes %s, and slows down again on battery",
    async (power) => {
      const quiet = await quietHarness()
      quiet.state.power = power
      await expectPrompt(quiet)
      expect((await quiet.during(minutes(5))).discoveries).toBeGreaterThan(6)
      quiet.state.power = "battery"
      expect((await quiet.during(minutes(30))).discoveries).toBe(5)
    },
  )

  test("after an unpause", async () => {
    const quiet = await quietHarness()
    await quiet.runtime.runPromise(quiet.db.unpauseRepository(quiet.id))
    await expectPrompt(quiet)
  })

  test("while a Work Item is active, but not while it is parked", async () => {
    const quiet = await quietHarness()
    const workItem = {
      id: "wi-1",
      state: "implement",
      paused: false,
      waitingForBlockers: false,
      waitingForCiRepair: false,
      pullRequestNumber: 7,
      origin: "issue",
      issueNumber: 1,
      stepRuns: [{ step: "implement", status: "running" }],
    }
    quiet.state.workItems = [workItem]
    expect((await quiet.during(minutes(5))).discoveries).toBeGreaterThan(6)

    quiet.state.workItems = [
      { ...workItem, paused: true, waitingForBlockers: true },
    ]
    expect((await quiet.during(minutes(5))).discoveries).toBeGreaterThan(6)

    quiet.state.workItems = [
      { ...workItem, state: "needs_human", stepRuns: [] },
    ]
    const parked = await quiet.during(minutes(30))
    expect(parked.discoveries).toBe(5)
    // Its pull request handoff is still observed at every attempt.
    expect(parked.handoffs).toBe(parked.gate)
    expect(parked.handoffs).toBeGreaterThanOrEqual(45)
  })

  test("while a failed step waits for its provider, but not once recovery ends", async () => {
    const quiet = await quietHarness()
    quiet.state.workItems = [
      {
        id: "wi-1",
        state: "implement",
        paused: false,
        waitingForBlockers: false,
        waitingForCiRepair: false,
        pullRequestNumber: null,
        stepRuns: [{ step: "implement", status: "failed" }],
      },
    ]
    // The Work Item itself is a stub, so its row does not exist.
    await quiet.runtime.runPromise(quiet.sql`PRAGMA foreign_keys = OFF`)
    await quiet.runtime.runPromise(quiet.sql`
      INSERT INTO provider_recovery_episode (id, work_item_id, lifecycle_step,
        status, episode_started_at, attempt_count, generation, created_at, updated_at)
      VALUES ('prev-1', 'wi-1', 'implement', 'scheduled', 0, 1, 1, 0, 0)`)
    expect((await quiet.during(minutes(5))).discoveries).toBeGreaterThan(6)

    await quiet.runtime.runPromise(
      quiet.sql`UPDATE provider_recovery_episode SET status = 'exhausted'`,
    )
    expect((await quiet.during(minutes(30))).discoveries).toBe(5)
  })

  test("when a destination subscribes to available work", async () => {
    const quiet = await quietHarness()
    await quiet.runtime.runPromise(quiet.sql`
      INSERT INTO repository_subscription (id, repository_id, destination, event_type)
      VALUES ('sub', ${quiet.id}, 'routine', 'work_available')`)
    expect((await quiet.during(minutes(5))).discoveries).toBeGreaterThan(6)
  })

  test("when a scheduled discovery finds changed Issues", async () => {
    const quiet = await quietHarness()
    quiet.state.changed = true
    await quiet.during(minutes(11))
    expect(quiet.cadence.delaySeconds(quiet.id)).toBe(0)
    expect((await quiet.during(minutes(5))).discoveries).toBeGreaterThan(6)
  })

  test("after a manual refresh finds changed Issues, which always runs at once", async () => {
    const quiet = await quietHarness()
    // Keep the scheduled poll out of both 5-second windows below.
    const now = await quiet.runtime.runPromise(
      TestClock.testClockWith((clock) => clock.currentTimeMillis),
    )
    await quiet.runtime.runPromise(
      quiet.sql`UPDATE job_queue SET available_at=${now + 30_000}`,
    )
    const refresh = () =>
      quiet.runtime.runPromise(enqueueRefreshRepositoryJob(quiet.id))
    await refresh()
    expect((await quiet.during(5_000)).discoveries).toBe(1)
    expect(quiet.cadence.delaySeconds(quiet.id)).toBe(600)
    quiet.state.changed = true
    await refresh()
    expect((await quiet.during(5_000)).discoveries).toBe(1)
    expect(quiet.cadence.delaySeconds(quiet.id)).toBe(0)
    await expectPrompt(quiet)
  })
})

test("time asleep counts towards the delay, and a clock set back ends it", () =>
  Effect.gen(function* () {
    // The worker does not run while the machine sleeps, so none runs here.
    const repository = makeRepositoryRecord({ paused: true })
    const cadence = makeIssueDiscoveryCadence(Effect.succeed("battery"))
    const plan = cadence.plan(repository, Effect.succeed(false))
    yield* TestClock.setTime(start)
    for (let result = 0; result < 4; result++) {
      yield* cadence.recordUnchanged(repository)
    }
    yield* TestClock.adjust(minutes(10) - 1)
    expect(yield* plan).toBe("skip")
    yield* TestClock.adjust(minutes(120))
    expect(yield* plan).toBe("reduced")
    // One discovery after waking is enough to continue the quiet cadence.
    yield* cadence.recordUnchanged(repository)
    expect(yield* plan).toBe("skip")
    yield* TestClock.setTime(start)
    expect(yield* plan).toBe("reduced")
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise))

test("failures keep their backoff and throttling keeps the provider deadline", async () => {
  const quiet = await harness()
  await quiet.during(minutes(12))
  quiet.state.failure = new GitHubRequestError({ message: "unavailable" })
  await quiet.during(minutes(6))
  expect(quiet.cadence.delaySeconds(quiet.id)).toBe(0)
  // Discovery is retried by every backed-off attempt: 60, 120, 240 seconds.
  const failing = await quiet.during(minutes(8))
  expect(failing.discoveries).toBeGreaterThanOrEqual(1)
  expect(failing.discoveries).toBe(failing.gate)
  expect(failing.discoveries).toBeLessThanOrEqual(3)

  const now = await quiet.runtime.runPromise(
    TestClock.testClockWith((clock) => clock.currentTimeMillis),
  )
  const retryAt = now + minutes(20)
  quiet.state.failure = new GitHubThrottledError({
    retryAt,
    usedFallback: false,
  })
  await quiet.runtime.runPromise(
    quiet.sql`UPDATE job_queue SET available_at=${now}`,
  )
  expect((await quiet.during(minutes(19))).discoveries).toBe(1)
  quiet.state.failure = undefined
  expect((await quiet.during(minutes(1) + 5_000)).discoveries).toBe(1)
})

test("removing the credential stops polling and adding it starts at once", async () => {
  const quiet = await harness()
  await quiet.during(untilQuiet)
  await quiet.runtime.runPromise(suspendRepositoryPolling(quiet.id))
  expect(await quiet.during(minutes(15))).toMatchObject({
    discoveries: 0,
    gate: 0,
  })
  await quiet.runtime.runPromise(activateRepositoryPolling(quiet.id))
  expect((await quiet.during(5_000)).discoveries).toBe(1)
})

describe("readPowerSource", () => {
  const read = async (supplies: Record<string, Record<string, string>>) => {
    const root = await mkdtemp(join(tmpdir(), "power-supply-"))
    try {
      for (const [name, attributes] of Object.entries(supplies)) {
        await mkdir(join(root, name))
        for (const [attribute, value] of Object.entries(attributes)) {
          await writeFile(join(root, name, attribute), `${value}\n`)
        }
      }
      return await Effect.runPromise(readPowerSource(root))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  const battery = { type: "Battery", status: "Discharging" }

  test("reports battery only while discharging without external power", async () => {
    const unplugged = { type: "Mains", online: "0" }
    expect(await read({ AC: unplugged, BAT0: battery })).toBe("battery")
    expect(await read({ BAT0: battery })).toBe("battery")
    expect(
      await read({
        AC: unplugged,
        BAT0: battery,
        usb: { type: "USB", online: "1", scope: "System" },
      }),
    ).toBe("external")
    expect(await read({ AC: { type: "Mains", online: "1" } })).toBe("external")
  })

  test("is unknown without a clear answer", async () => {
    expect(await read({})).toBe("unknown")
    expect(await read({ BAT0: { type: "Battery", status: "Unknown" } })).toBe(
      "unknown",
    )
    expect(await read({ mouse: { ...battery, scope: "Device" } })).toBe(
      "unknown",
    )
    expect(await Effect.runPromise(readPowerSource("/does/not/exist"))).toBe(
      "unknown",
    )
  })
})
