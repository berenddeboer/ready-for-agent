import { BunServices } from "@effect/platform-bun"
import { Clock, Effect, Layer, ManagedRuntime, Option } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  GitHubThrottledError,
  PullRequestEventListenerError,
  type PullRequestEventProblem,
  type PullRequestEventSignal,
} from "@ready-for-agent/github-service"
import { QueueService } from "@ready-for-agent/queue-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleSteps,
  type LifecycleStepsShape,
  PullRequestEvents,
  WORK_ITEM_LIFECYCLE_QUEUE,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import {
  GitHubOperationCoordinator,
  makeGitHubOperationCoordinator,
} from "../src/server/github-operation-coordinator.js"
import { pullRequestEventsLayer } from "../src/server/pull-request-events.js"
import { afterEach, describe, expect, test } from "bun:test"

const start = Date.parse("2026-12-29T08:00:00Z")
const second = 1_000
const minute = 60 * second

let dispose: (() => Promise<void>) | undefined
afterEach(async () => {
  await dispose?.()
  dispose = undefined
})

interface Connection {
  readonly url: string
  open: boolean
  readonly signal: (signal: PullRequestEventSignal) => Effect.Effect<void>
  readonly fail: (problem: PullRequestEventProblem) => void
}

type Snapshot = Effect.Success<
  ReturnType<LifecycleStepsShape["watchPrStatusChecks"]>
>

/**
 * The real lifecycle, queue, database and coordinator, with a counted pull
 * request and a simulated event stream in place of `gh`.
 */
const harness = async (
  options: {
    /** Runs whenever a listener starts. Default: attach. */
    onConnect?: (connection: Connection) => Effect.Effect<void>
    forgeHost?: string
    forge?: "github" | "gitlab"
  } = {},
) => {
  const oldPullRequest = {
    createdAt: new Date(start - 60 * minute),
    headPushedAt: new Date(start - 60 * minute),
    headSha: "head-1",
    isDraft: false,
  }
  const state = {
    pullRequest: { _tag: "pending", ...oldPullRequest } as Snapshot,
    slept: 0,
    now: start,
    /** Runs once, while the next read is in progress. */
    duringRead: null as (() => Promise<void>) | null,
  }
  const readTimes: number[] = []
  const connections: Connection[] = []
  const coordinator = makeGitHubOperationCoordinator({ now: () => state.now })
  const steps = {
    createWorktree: () =>
      Effect.succeed({ worktreePath: "/tmp/wt", startingCommitOid: "abc" }),
    installDependencies: () => Effect.void,
    implement: () => Effect.succeed("ses_test"),
    assessChanges: () => Effect.succeed({ _tag: "changes" }),
    preCommit: () => Effect.void,
    review: () => Effect.succeed({ _tag: "clean" }),
    commit: () =>
      Effect.succeed({
        _tag: "committed",
        completion: "native",
        publicationTitle: "feat: test",
        publicationBody: "Why",
      }),
    createPr: () =>
      Effect.succeed({
        pullRequestNumber: 101,
        completion: "native",
        publicationTitle: "feat: test",
        publicationBody: "Why",
      }),
    // Reads go through the coordinator, so a held permit would stop them.
    watchPrStatusChecks: () =>
      coordinator.execute({
        origin: "lifecycle",
        operation: Effect.promise(async () => {
          readTimes.push(state.now)
          const duringRead = state.duringRead
          state.duringRead = null
          await duringRead?.()
          return state.pullRequest
        }),
      }),
  } as unknown as LifecycleStepsShape

  const events = pullRequestEventsLayer({
    workspaceRoot: "/tmp",
    wallClock: Clock.currentTimeMillis.pipe(
      Effect.map((now) => now + state.slept),
    ),
    listen: (url, onSignal) =>
      Effect.callback<void, PullRequestEventListenerError>((resume) => {
        const connection: Connection = {
          url,
          open: true,
          signal: onSignal,
          fail: (problem) => {
            connection.open = false
            resume(Effect.fail(new PullRequestEventListenerError({ problem })))
          },
        }
        connections.push(connection)
        Effect.runFork(
          Effect.provideService(
            (options.onConnect ?? ((c) => c.signal("attached")))(connection),
            Clock.Clock,
            clock,
          ),
        )
        return Effect.sync(() => {
          connection.open = false
        })
      }),
  })
  const runtime = ManagedRuntime.make(
    WorkItemLifecycleLive.pipe(
      Layer.provideMerge(events),
      Layer.provideMerge(
        Layer.succeed(GitHubOperationCoordinator, coordinator),
      ),
      Layer.provideMerge(Layer.succeed(LifecycleSteps, steps)),
      Layer.provideMerge(stubActiveAgentBackendLayer()),
      Layer.provideMerge(stubGitHubServiceLayer()),
      Layer.provideMerge(stubGitLabServiceLayer()),
      Layer.provideMerge(stubAzureDevOpsServiceLayer()),
      Layer.provideMerge(stubLinearServiceLayer()),
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(DatabaseTest),
      Layer.provideMerge(BunServices.layer),
      Layer.provideMerge(
        Layer.effectDiscard(TestClock.setTime(start)).pipe(
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  )
  dispose = () => runtime.dispose()
  const clock = await runtime.runPromise(Clock.Clock)
  const run = runtime.runPromise
  const [db, queue, lifecycle, sql, pullRequestEvents] = await Promise.all([
    run(DbService),
    run(QueueService),
    run(WorkItemLifecycle),
    run(SqlClient.SqlClient),
    run(PullRequestEvents),
  ])
  const config = await run(db.getConfig)
  await run(
    db.updateConfig({
      ...config,
      selectedAgentBackend: "opencode",
      defaultModel: "opencode/test",
      defaultThinkingLevel: "low",
    }),
  )
  const repository = await run(
    db.addRepository({
      forge: options.forge ?? "github",
      forgeHost: options.forgeHost ?? "github.com",
      projectPath: "acme/widgets",
      localPath: "/repos/widgets",
      isBare: true,
    }),
  )
  const issue = await run(
    db.storeIssue({
      repositoryId: repository.id,
      issueNumber: 42,
      title: "Feature",
      body: "Body",
      url: "https://github.com/acme/widgets/issues/42",
      state: "OPEN",
      githubCreatedAt: new Date(start),
      issueAuthor: null,
      parent: null,
      parentPosition: null,
      hasChildren: false,
      blockedBy: [],
    }),
  )
  const { id } = await run(
    lifecycle.implementNow(repository.id, issue.nativeId),
  )

  /** Let database work of the background fibers finish; it takes real time. */
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  /** As the job worker does: claim whatever is due. */
  const runDueJobs = async () => {
    while ((await run(lifecycle.getWorkItem(id))).state !== "decide_pr_merge") {
      const claimed = await run(queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE))
      if (Option.isNone(claimed)) return
      const payload = claimed.value.payload as
        | { _tag: "work-item-step"; stepRunId: string }
        | ({ _tag: "work-item-wake" } & Parameters<
            typeof lifecycle.wakePostponedStep
          >[0])
      if (payload._tag === "work-item-wake") {
        await run(lifecycle.wakePostponedStep(payload))
        await run(queue.acknowledge(claimed.value.jobId))
      } else {
        await run(Effect.result(lifecycle.runStep(payload.stepRunId)))
      }
      await settle()
    }
  }
  const tick = async () => {
    state.now += second
    await run(TestClock.setTime(state.now))
    await settle()
  }
  const advance = async (millis: number) => {
    for (let passed = 0; passed < millis; passed += second) {
      await tick()
      await runDueJobs()
      const active = await run(
        sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM step_run
          WHERE status IN ('queued', 'running')`,
      )
      expect(active[0]?.count).toBeLessThanOrEqual(1)
    }
  }
  await runDueJobs()
  await settle()
  expect(readTimes).toHaveLength(1)
  return {
    state,
    oldPullRequest,
    connections,
    coordinator,
    pullRequestEvents,
    repository,
    run,
    tick,
    advance,
    workItemState: async () => (await run(lifecycle.getWorkItem(id))).state,
    pause: () => run(lifecycle.pause(id)),
    emit: (signal: PullRequestEventSignal) => {
      const connection = connections.at(-1)
      if (connection === undefined) throw new Error("no listener")
      return run(connection.signal(signal))
    },
    /** Reads while `millis` pass. */
    readsDuring: async (millis: number) => {
      const before = readTimes.length
      await advance(millis)
      return readTimes.length - before
    },
  }
}

describe("waiting for a pull request", () => {
  test("a quiet pull request needs a quarter of the reads, from one listener", async () => {
    const listening = await harness()
    const withEvents = await listening.readsDuring(30 * minute)
    expect(listening.connections.map(({ url }) => url)).toEqual([
      "https://github.com/acme/widgets/pull/101",
    ])
    await dispose?.()

    const polling = await harness({ onConnect: () => Effect.void })
    const withoutEvents = await polling.readsDuring(30 * minute)
    expect(withoutEvents).toBe(60)
    // One read after attaching, then one every two minutes.
    expect(withEvents).toBeLessThanOrEqual(16)
    expect(withEvents).toBeGreaterThanOrEqual(14)
  }, 30_000)

  test("reads again after attaching, because earlier changes are not delivered", async () => {
    const h = await harness()
    expect(await h.readsDuring(4 * second)).toBe(1)
  })

  test("duplicate events cause one prompt read, and one more for a late update", async () => {
    const h = await harness()
    await h.advance(minute)
    await h.emit("event")
    await h.emit("event")
    await h.advance(second)
    await h.emit("event")
    expect(await h.readsDuring(5 * second)).toBe(1)
    expect(await h.readsDuring(40 * second)).toBe(1)
    expect(await h.readsDuring(80 * second)).toBe(0)
  })

  test("a completed check suite does not advance while other checks run", async () => {
    const h = await harness()
    await h.advance(minute)
    for (let suite = 0; suite < 3; suite++) {
      await h.emit("event")
      await h.advance(20 * second)
      expect(await h.workItemState()).toBe("watch_pr_status_checks")
    }
    h.state.pullRequest = { _tag: "succeeded", ...h.oldPullRequest }
    await h.emit("event")
    await h.advance(20 * second)
    expect(await h.workItemState()).toBe("decide_pr_merge")
  })

  test("a burst of events never reads more often than every 15 seconds", async () => {
    const h = await harness()
    await h.advance(minute)
    let reads = 0
    for (let i = 0; i < 20; i++) {
      await h.emit("event")
      reads += await h.readsDuring(3 * second)
    }
    expect(reads).toBeGreaterThanOrEqual(4)
    expect(reads).toBeLessThanOrEqual(5)
  })

  test("an event after a burst is still read promptly", async () => {
    const h = await harness()
    await h.advance(minute)
    for (let i = 0; i < 10; i++) {
      await h.emit("event")
      await h.advance(3 * second)
    }
    await h.advance(50 * second)
    h.state.pullRequest = { _tag: "succeeded", ...h.oldPullRequest }
    await h.emit("event")
    expect(await h.readsDuring(5 * second)).toBe(1)
    expect(await h.workItemState()).toBe("decide_pr_merge")
  })

  test("a force-push that GitHub reports late is read again at the normal cadence", async () => {
    const h = await harness()
    await h.advance(minute)
    await h.emit("event")
    // GitHub still returns the old head here.
    expect(await h.readsDuring(5 * second)).toBe(1)
    h.state.pullRequest = {
      _tag: "succeeded",
      ...h.oldPullRequest,
      headSha: "head-2",
      headPushedAt: new Date(h.state.now),
    }
    expect(await h.readsDuring(31 * second)).toBe(1)
    // The new head gets its full Check-Start Deadline.
    expect(await h.workItemState()).toBe("watch_pr_status_checks")
    await h.advance(90 * second)
    expect(await h.workItemState()).toBe("decide_pr_merge")
  })

  test("finds a change that sent no event within two minutes", async () => {
    const h = await harness()
    await h.advance(minute)
    h.state.pullRequest = { _tag: "succeeded", ...h.oldPullRequest }
    await h.advance(2 * minute)
    expect(await h.workItemState()).toBe("decide_pr_merge")
  })

  test("keeps the normal cadence while GitHub works out mergeability", async () => {
    const h = await harness()
    h.state.pullRequest = {
      _tag: "pending",
      mergeabilityUnknown: true,
      ...h.oldPullRequest,
    }
    await h.advance(5 * second)
    expect(await h.readsDuring(2 * minute)).toBe(4)
  })
})

describe("an interrupted event stream", () => {
  test("polls while detached and reads promptly after it attaches again", async () => {
    const h = await harness()
    await h.advance(minute)
    await h.emit("detached")
    expect(await h.readsDuring(2 * minute)).toBeGreaterThanOrEqual(3)
    await h.advance(5 * second)
    await h.emit("attached")
    expect(await h.readsDuring(5 * second)).toBe(1)
    expect(h.connections).toHaveLength(1)
  })

  test("an event just after a short interruption is still read promptly", async () => {
    const h = await harness()
    await h.advance(minute)
    await h.emit("detached")
    await h.advance(3 * second)
    await h.emit("attached")
    await h.advance(4 * second)
    await h.advance(15 * second)
    await h.emit("event")
    expect(await h.readsDuring(5 * second)).toBe(1)
  })

  test("a stream that keeps breaking never exceeds the normal cadence", async () => {
    const h = await harness()
    await h.advance(minute)
    let reads = 0
    for (let i = 0; i < 30; i++) {
      await h.emit("detached")
      reads += await h.readsDuring(2 * second)
      await h.emit("attached")
      reads += await h.readsDuring(2 * second)
    }
    expect(reads).toBeLessThanOrEqual(5)
  })

  test("a reconnect after a stream kept breaking is still read promptly", async () => {
    const h = await harness()
    await h.advance(minute)
    for (let i = 0; i < 5; i++) {
      await h.emit("detached")
      await h.advance(2 * second)
      await h.emit("attached")
      await h.advance(2 * second)
    }
    await h.advance(65 * second)
    await h.emit("detached")
    await h.advance(second)
    await h.emit("attached")
    expect(await h.readsDuring(5 * second)).toBe(1)
  })

  test("a break during a read does not bring the next one forward", async () => {
    const h = await harness()
    await h.advance(minute)
    h.state.duringRead = async () => {
      await h.emit("detached")
      for (let i = 0; i < 4; i++) await h.tick()
    }
    while (h.state.duringRead !== null) await h.advance(second)
    expect(await h.readsDuring(20 * second)).toBe(0)
    expect(await h.readsDuring(15 * second)).toBe(1)
  })

  test("an event during a read is read again promptly", async () => {
    const h = await harness()
    await h.advance(minute)
    h.state.duringRead = async () => {
      await h.emit("event")
      for (let i = 0; i < 4; i++) await h.tick()
    }
    while (h.state.duringRead !== null) await h.advance(second)
    expect(await h.readsDuring(5 * second)).toBe(1)
  })

  test("starts a new listener after the computer was asleep", async () => {
    const h = await harness()
    await h.advance(minute + 5 * second)
    h.state.slept += 60 * minute
    expect(await h.readsDuring(35 * second)).toBeGreaterThanOrEqual(1)
    expect(h.connections.map(({ open }) => open)).toEqual([false, true])
  })
})

describe("unavailable events", () => {
  test.each(["preview_disabled", "cli_unsupported"] as const)(
    "%s keeps polling and does not start gh again for hours",
    async (problem) => {
      const h = await harness({
        onConnect: (connection) => Effect.sync(() => connection.fail(problem)),
      })
      expect(await h.readsDuring(30 * minute)).toBe(60)
      expect(h.connections).toHaveLength(1)
    },
    30_000,
  )

  test.each([
    ["subscription_limit", 2],
    ["authentication", 2],
    ["stopped", 5],
  ] as const)(
    "%s retries slowly while polling continues",
    async (problem, starts) => {
      const h = await harness({
        onConnect: (connection) => Effect.sync(() => connection.fail(problem)),
      })
      expect(await h.readsDuring(20 * minute)).toBe(40)
      expect(h.connections).toHaveLength(starts)
    },
    30_000,
  )

  test("waits for a GitHub throttle to end before it starts", async () => {
    const h = await harness()
    await h.advance(5 * second)
    h.coordinator.reportThrottle(
      new GitHubThrottledError({
        retryAt: h.state.now + 10 * minute,
        usedFallback: false,
      }),
    )
    h.connections[0]?.fail("stopped")
    // Events must not bring a read forward that GitHub asked to postpone.
    expect(await h.readsDuring(9 * minute)).toBe(0)
    expect(h.connections).toHaveLength(1)
    await h.advance(2 * minute)
    expect(h.connections).toHaveLength(2)
  }, 30_000)

  test.each([
    { forgeHost: "github.example.com" },
    { forge: "gitlab" as const, forgeHost: "gitlab.com" },
  ])("does not listen to $forgeHost", async (repository) => {
    const h = await harness(repository)
    expect(await h.readsDuring(2 * minute)).toBe(4)
    expect(h.connections).toHaveLength(0)
  })
})

describe("releasing listeners", () => {
  test("when the Work Item stops waiting", async () => {
    const h = await harness()
    await h.advance(5 * second)
    expect(h.connections[0]?.open).toBe(true)
    await h.pause()
    await h.advance(31 * second)
    expect(h.connections[0]?.open).toBe(false)
  })

  test("on shutdown", async () => {
    const h = await harness()
    await dispose?.()
    dispose = undefined
    expect(h.connections[0]?.open).toBe(false)
  })

  test("listens to at most ten pull requests", async () => {
    const h = await harness()
    for (let number = 1; number <= 12; number++) {
      await h.run(
        h.pullRequestEvents.beforeRead({
          workItemId: `wi-${number}`,
          repositoryId: h.repository.id,
          pullRequestNumber: number,
        }),
      )
    }
    await h.advance(second)
    expect(h.connections).toHaveLength(10)
    expect(await h.run(h.pullRequestEvents.isListening("wi-12"))).toBe(false)
  })
})
