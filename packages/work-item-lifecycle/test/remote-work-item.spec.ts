import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import {
  AGENT_BACKEND_IDS,
  AgentBackend,
  getBuiltInAgentBackend,
} from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { disabledKeymaxxerLayer } from "@ready-for-agent/keymaxxer-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  AGENT_WORK,
  LOCAL_WORK,
  type LifecycleStepContext,
  LifecycleStepFailedError,
  LifecycleSteps,
  LifecycleStepsLive,
  RemoteCheckout,
  RemoteExecutionUnavailableError,
  STEP_RUN_REASON,
  SharedCapacityGate,
  SharedCapacityGateLive,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  isCapacityWaitReason,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "../src/index.js"
import { describe, expect, it, setDefaultTimeout } from "bun:test"

setDefaultTimeout(30_000)

const startingCommitOid = "a".repeat(40)
const notConnected = "The remote checkout is not connected."

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      ...args,
    ],
    { cwd },
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

type Script = {
  /** Holds local Work Items in their first step, by Issue number. */
  readonly holdLocal: Deferred.Deferred<void>
  readonly started: number[]
  readonly launches: string[]
  readonly terminated: string[]
  launchFailure: string | null
  /** Default branches read and checked for a bootstrap task. */
  checks: number
  /** A live prerequisite that is missing. */
  notReady: string | null
  /** The MicroVM ended, instead of only being disconnected. */
  lost: boolean
  /** Skips the agent turn, to test only its capacity. */
  remoteImplement: boolean
}

/** Production steps and gate over a scripted MicroVM and local workload. */
const makeLayer = (script: Script) => {
  const steps = Layer.effect(
    LifecycleSteps,
    Effect.gen(function* () {
      const live = yield* LifecycleSteps
      const gate = yield* SharedCapacityGate
      return LifecycleSteps.of({
        ...live,
        createWorktree: (context) =>
          context.remote
            ? live.createWorktree(context)
            : gate.withCapacity(
                LOCAL_WORK,
                Effect.sync(() =>
                  script.started.push(context.issueNumber ?? 0),
                ).pipe(
                  Effect.andThen(Deferred.await(script.holdLocal)),
                  Effect.as({
                    worktreePath: "/tmp/worktrees/local",
                    startingCommitOid: "abc123",
                  }),
                ),
              ),
        implement: (context) =>
          script.remoteImplement
            ? gate.withCapacity(AGENT_WORK, Effect.succeed("ses_remote"))
            : live.implement(context),
      })
    }),
  ).pipe(
    Layer.provide(LifecycleStepsLive),
    Layer.provide(
      Layer.succeed(RemoteCheckout, {
        requireBootstrap: (miseConfig) =>
          Effect.suspend(() => {
            script.checks += 1
            return miseConfig?.includes("[tasks.bootstrap]")
              ? Effect.void
              : Effect.fail(
                  new RemoteExecutionUnavailableError({
                    message: "Declare a bootstrap task.",
                  }),
                )
          }),
        requireReady: () =>
          Effect.suspend(() =>
            script.notReady === null
              ? Effect.void
              : Effect.fail(
                  new RemoteExecutionUnavailableError({
                    message: script.notReady,
                  }),
                ),
          ),
        launch: ({ workItemId, branch }) =>
          Effect.suspend(() => {
            script.launches.push(branch)
            return script.launchFailure === null
              ? Effect.succeed({ directory: `${workItemId}:~/repo` })
              : Effect.fail(
                  new LifecycleStepFailedError({
                    message: script.launchFailure,
                  }),
                )
          }),
        hold: (_directory, effect) => effect,
        // Connected for the launch, then lost.
        run: ({ command }) =>
          command.startsWith("git config user.name")
            ? Effect.succeed({
                exitCode: 0,
                stdout: `${startingCommitOid}\n`,
                stderr: "",
              })
            : Effect.fail(
                new LifecycleStepFailedError({
                  message: notConnected,
                  ...(script.lost ? { remoteCheckoutLost: true as const } : {}),
                }),
              ),
        terminate: (workItemId) =>
          Effect.sync(() => {
            script.terminated.push(workItemId)
          }),
      }),
    ),
    Layer.provide(Layer.mock(AgentBackend, {})),
    Layer.provide(disabledKeymaxxerLayer),
    Layer.provide(BunServices.layer),
    Layer.provideMerge(SharedCapacityGateLive),
  )
  const grok = getBuiltInAgentBackend(AGENT_BACKEND_IDS.grok)
  const opencode = getBuiltInAgentBackend(AGENT_BACKEND_IDS.opencode)
  if (!grok || !opencode) throw new Error("Missing built-in Agent Backend")
  return WorkItemLifecycleLive.pipe(
    Layer.provideMerge(steps),
    Layer.provideMerge(
      stubActiveAgentBackendLayer({
        registrations: [opencode, grok],
        models: [{ id: "build-model", thinkingLevels: ["low"] }],
      }),
    ),
    Layer.provideMerge(stubGitHubServiceLayer()),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(DatabaseTest),
    Layer.provideMerge(TestClock.layer()),
  )
}

const scenario = async <A, E>(
  test: (
    script: Script,
    fixture: Effect.Success<ReturnType<typeof seed>>,
  ) => Effect.Effect<A, E, Layer.Layer.Success<ReturnType<typeof makeLayer>>>,
  miseConfig: string | null = '[tasks.bootstrap]\nrun = "touch ran-on-host"\n',
) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-work-item-"))
  const script: Script = {
    holdLocal: Deferred.makeUnsafe<void>(),
    started: [],
    launches: [],
    terminated: [],
    launchFailure: null,
    checks: 0,
    notReady: null,
    lost: false,
    remoteImplement: false,
  }
  try {
    const source = join(root, "source")
    await mkdir(source)
    git(source, "init", "-b", "trunk")
    await writeFile(join(source, "README.md"), "# widgets\n")
    if (miseConfig !== null)
      await writeFile(join(source, "mise.toml"), miseConfig)
    git(source, "add", ".")
    git(source, "commit", "--no-verify", "-m", "initial")
    git(root, "clone", "--bare", source, "widgets.git")
    git(join(root, "widgets.git"), "config", "user.name", "Operator")
    git(join(root, "widgets.git"), "config", "user.email", "op@example.com")
    await Effect.runPromise(
      seed(join(root, "widgets.git")).pipe(
        Effect.flatMap((fixture) => test(script, fixture)),
        Effect.provide(makeLayer(script)),
      ),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const remoteExecution = {
  profile: "runtime",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 28_800,
} as const

const seed = (localPath: string) =>
  Effect.gen(function* () {
    const db = yield* DbService
    const configure = (
      overrides: Partial<Parameters<typeof db.updateConfig>[0]> = {},
    ) =>
      db.updateConfig({
        selectedAgentBackend: "opencode",
        defaultModel: "build-model",
        defaultThinkingLevel: "low",
        reviewModel: null,
        reviewThinkingLevel: null,
        maxConcurrentAgentTurns: 1,
        maxConcurrentWorkItems: 1,
        remoteExecution,
        ...overrides,
      })
    yield* configure()
    const repository = yield* db.addRepository({
      forge: "github",
      forgeHost: "github.com",
      projectPath: "acme/widgets",
      localPath,
      isBare: true,
    })
    const storeIssue = (
      issueNumber: number,
      blocked = false,
      repositoryId = repository.id,
    ) =>
      db.storeIssue({
        repositoryId,
        issueNumber,
        title: "Issue",
        body: "body",
        url: `https://github.com/acme/widgets/issues/${issueNumber}`,
        state: "OPEN",
        githubCreatedAt: new Date("2026-01-15T12:00:00.000Z"),
        issueAuthor: null,
        parent: null,
        parentPosition: null,
        hasChildren: false,
        blockedBy: blocked
          ? [
              {
                issueNumber: 99,
                issueUrl: "https://github.com/acme/widgets/issues/99",
              },
            ]
          : [],
      })
    return { configure, repository, storeIssue }
  })

const settle = TestClock.adjust("100 millis")

const latest = (workItemId: string) =>
  Effect.gen(function* () {
    const lifecycle = yield* WorkItemLifecycle
    return (yield* lifecycle.getWorkItem(workItemId)).stepRuns.at(-1)!
  })

/** Run the queued Step Run to completion; hangs if it waits for capacity. */
const runNext = (workItemId: string) =>
  Effect.gen(function* () {
    const lifecycle = yield* WorkItemLifecycle
    const item = yield* lifecycle.getWorkItem(workItemId)
    const queued = item.stepRuns.find(({ status }) => status === "queued")!
    yield* lifecycle.runStep(queued.id).pipe(Effect.timeout("5 seconds"))
    return yield* lifecycle.getWorkItem(workItemId)
  })

describe("Implement Remotely with local capacity full", () => {
  it("bootstraps, retries and cleans up without touching local waiters", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const sql = yield* SqlClient.SqlClient
        const fibers = []
        const waiters = []
        for (const issueNumber of [1, 2, 3]) {
          const { nativeId } = yield* storeIssue(issueNumber)
          const item = yield* lifecycle.implementNow(repository.id, nativeId)
          fibers.push(
            yield* lifecycle
              .runStep(item.stepRuns[0]!.id)
              .pipe(Effect.forkDetach),
          )
          yield* settle
          if (issueNumber > 1) waiters.push(item.id)
        }
        const waiting = yield* Effect.forEach(waiters, latest)
        for (const stepRun of waiting) {
          expect(stepRun).toMatchObject({
            status: "queued",
            reasonCode: STEP_RUN_REASON.waitingForLocalCapacity,
          })
        }

        const { nativeId } = yield* storeIssue(4)
        const created = yield* lifecycle.implementRemotely(
          repository.id,
          nativeId,
        )
        expect(created).toMatchObject({
          agentBackend: "opencode",
          executionProfile: null,
          mergeMode: "ordinary",
          autoMergeOverride: null,
          pauseBeforeStep: null,
        })
        expect(script.launches).toEqual([])

        // A failed bootstrap leaves the same Work Item to retry remotely.
        script.launchFailure = "mise bootstrap failed on the MicroVM."
        expect(yield* runNext(created.id)).toMatchObject({
          state: "create_worktree",
          worktreePath: null,
          stepRuns: [{ status: "failed", reasonMessage: script.launchFailure }],
        })
        script.launchFailure = null
        yield* lifecycle.retry(created.id)
        expect(yield* runNext(created.id)).toMatchObject({
          state: "install_dependencies",
          worktreePath: `${created.id}:~/repo`,
        })
        expect(script.launches).toHaveLength(2)
        expect(new Set(script.launches).size).toBe(1)
        expect(script.launches[0]).toStartWith("rfa/acme-widgets/4/")

        expect((yield* runNext(created.id)).state).toBe("implement")
        for (const attempt of ["start", "retry"]) {
          if (attempt === "retry") yield* lifecycle.retry(created.id)
          yield* runNext(created.id)
          const blocked = yield* latest(created.id)
          expect(blocked.status).toBe("failed")
          expect(blocked.reasonMessage).toContain(notConnected)
        }
        // Recovery from a lost MicroVM takes no local capacity either.
        script.lost = true
        yield* lifecycle.retry(created.id)
        yield* runNext(created.id)
        expect((yield* latest(created.id)).reasonCode).toBe(
          STEP_RUN_REASON.remoteCheckoutLost,
        )
        expect(script.launches).toHaveLength(2)
        yield* lifecycle.retry(created.id)
        expect((yield* runNext(created.id)).state).toBe("install_dependencies")
        expect((yield* runNext(created.id)).state).toBe("implement")
        expect(script.launches).toHaveLength(3)
        const placement = yield* sql.unsafe(
          "SELECT remote FROM work_item WHERE id = ?",
          [created.id],
        )
        expect(placement).toEqual([{ remote: 1 }])

        // Two hours of MicroVM time, without any agent session.
        yield* sql.unsafe(
          `INSERT INTO remote_checkout_attempt
             (id, work_item_id, settings, vcpu_second_usd, gb_second_usd, vm_id,
              state, started_at, terminated_at, created_at, updated_at)
           VALUES ('rfa-reset', ?, ?, 0.000027996, 0.000003707, 'mvm',
              'TERMINATED', 0, 7200000, 0, 0)`,
          [
            created.id,
            JSON.stringify({
              profile: "runtime",
              region: "ap-southeast-2",
              architecture: "ARM_64",
              memoryMiB: 4096,
              lifetimeSeconds: 28_800,
            }),
          ],
        )
        yield* sql.unsafe(
          `INSERT INTO remote_checkout_interval (id, attempt_id, state, started_at, ended_at)
           VALUES ('rci-1', 'rfa-reset', 'running', 0, 3600000),
                  ('rci-2', 'rfa-reset', 'suspended', 3600000, 7200000)`,
        )
        const firstHours = { fromMs: 1_800_000, toMs: 7_200_000 }
        const usageBeforeReset = yield* lifecycle.remoteStatistics(firstHours)
        expect(usageBeforeReset).toMatchObject({
          runningMs: 1_800_000,
          suspendedMs: 3_600_000,
        })
        expect(usageBeforeReset.estimatedCostUsd).toBeCloseTo(0.127476, 10)

        const terminations = script.terminated.length
        yield* lifecycle.reset(created.id)
        expect(
          yield* sql.unsafe("SELECT id FROM work_item WHERE id = ?", [
            created.id,
          ]),
        ).toEqual([])
        expect(yield* lifecycle.remoteStatistics(firstHours)).toEqual(
          usageBeforeReset,
        )
        expect(new Set(script.terminated.slice(terminations))).toEqual(
          new Set([created.id]),
        )

        // The wait of each local item is the one it had before.
        const after = yield* Effect.forEach(waiters, latest)
        expect(after.map(({ id, status }) => ({ id, status }))).toEqual(
          waiting.map(({ id }) => ({ id, status: "queued" })),
        )
        expect(script.started).toEqual([1])
        yield* Deferred.succeed(script.holdLocal, undefined)
        yield* Effect.forEach(fibers, Fiber.join)
        expect(script.started).toEqual([1, 2, 3])
      }),
    ))

  it("still counts a remote Agent Turn against model concurrency", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const gate = yield* SharedCapacityGate
        script.remoteImplement = true
        const { nativeId } = yield* storeIssue(1)
        const { id } = yield* lifecycle.implementRemotely(
          repository.id,
          nativeId,
        )
        yield* runNext(id)
        yield* runNext(id)

        const release = Deferred.makeUnsafe<void>()
        const holding = yield* gate
          .withCapacity(AGENT_WORK, Deferred.await(release))
          .pipe(Effect.forkDetach)
        yield* settle
        const turn = yield* runNext(id).pipe(Effect.forkDetach)
        yield* settle
        const waiting = yield* latest(id)
        expect(isCapacityWaitReason(waiting.reasonCode)).toBe(true)
        expect(waiting.reasonCode).toBe(STEP_RUN_REASON.waitingForAgentTurn)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        expect((yield* Fiber.join(turn)).state).toBe("assess_changes")
      }),
    ))
})

describe("Lifecycle Steps of a remote Work Item", () => {
  /** Remote-aware steps, and members that take no Work Item checkout. */
  const handled = new Set([
    "requireRemoteCheckout",
    "requireRemoteConnection",
    "describeRemoteRecovery",
    "createWorktree",
    "installDependencies",
    "localCleanup",
    "removeWorktree",
    "validateSpec",
    "implementFingerprint",
    "unchangedSinceImplementReply",
    "closeIssue",
    // Work on the pull request from the Harness host.
    "watchPrStatusChecks",
    "resolvePrMergeConflict",
    "investigatePrStatusChecks",
    "markPrReadyForReview",
    "decidePrMerge",
    "mergePr",
  ])

  it("fail closed without a connected checkout", () =>
    scenario((_script, { repository }) =>
      Effect.gen(function* () {
        const context: LifecycleStepContext = {
          workItemId: "wi-remote",
          repositoryId: repository.id,
          origin: "issue",
          issueNumber: 1,
          issueTitle: "Issue",
          agentBackend: "opencode",
          remote: true,
          model: "build-model",
          thinkingLevel: null,
          reviewModel: "build-model",
          reviewThinkingLevel: null,
          worktreePath: "wi-remote:~/repo",
          startingCommitOid: null,
          completionSummary: null,
          publicationTitle: null,
          publicationBody: null,
          sessionId: null,
        }
        const guarded = Object.entries(yield* LifecycleSteps).filter(
          ([name]) => !handled.has(name),
        )
        expect(guarded.length).toBeGreaterThan(0)
        for (const [name, step] of guarded) {
          const run = step as (
            context: LifecycleStepContext,
          ) => Effect.Effect<unknown, unknown>
          const error = yield* run(context).pipe(Effect.flip)
          expect({ name, message: String(error) }).toEqual({
            name,
            message: expect.stringContaining(notConnected),
          })
        }
      }),
    ))
})

describe("Publishing a remote Work Item", () => {
  it("needs the operator's Git identity before launching", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        for (const key of ["user.name", "user.email"])
          git(repository.localPath, "config", key, "")
        const { nativeId } = yield* storeIssue(1)
        const { id } = yield* lifecycle.implementRemotely(
          repository.id,
          nativeId,
        )
        yield* runNext(id)
        expect((yield* latest(id)).reasonMessage).toContain("user.email")
        expect(script.launches).toEqual([])
      }),
    ))
})

describe("Implement Remotely eligibility", () => {
  const rejects = (
    prepare: (
      fixture: Effect.Success<ReturnType<typeof seed>>,
      nativeId: string,
    ) => Effect.Effect<
      unknown,
      unknown,
      Layer.Layer.Success<ReturnType<typeof makeLayer>>
    >,
    expected: { _tag: string; message?: string },
    options: { blocked?: boolean; miseConfig?: string | null } = {},
  ) =>
    scenario((script, fixture) => {
      return Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const sql = yield* SqlClient.SqlClient
        const { nativeId } = yield* fixture.storeIssue(1, options.blocked)
        yield* prepare(fixture, nativeId)
        const count = sql.unsafe("SELECT count(*) AS items FROM work_item")
        const before = yield* count
        const error = yield* lifecycle
          .implementRemotely(fixture.repository.id, nativeId)
          .pipe(Effect.flip)
        expect(error._tag).toBe(expected._tag)
        if (expected.message) expect(error.message).toContain(expected.message)
        expect(yield* count).toEqual(before)
        expect(script.launches).toEqual([])
      })
    }, options.miseConfig)

  const unavailable = "RemoteExecutionUnavailableError"

  it("requires remote execution settings", () =>
    rejects(({ configure }) => configure({ remoteExecution: null }), {
      _tag: unavailable,
      message: "Harness Settings",
    }))

  it("requires GitHub as the Issue Tracker", () =>
    rejects(
      () =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe("UPDATE repository SET issue_tracker = 'linear'")
          yield* sql.unsafe("UPDATE issue SET issue_tracker = 'linear'")
        }),
      {
        _tag: unavailable,
        message: "GitHub as the Repository's Issue Tracker",
      },
    ))

  it("requires OpenCode as the Effective Agent Backend", () =>
    rejects(({ configure }) => configure({ selectedAgentBackend: "grok" }), {
      _tag: unavailable,
      message: "OpenCode",
    }))

  it("requires a root mise.toml on the default branch", () =>
    rejects(
      () => Effect.void,
      { _tag: unavailable, message: "bootstrap" },
      { miseConfig: null },
    ))

  it("requires a bootstrap task", () =>
    rejects(
      () => Effect.void,
      { _tag: unavailable, message: "bootstrap" },
      { miseConfig: '[tools]\nbun = "1"\n' },
    ))

  it("rejects a blocked Issue", () =>
    rejects(
      () => Effect.void,
      { _tag: "IssueBlockedError" },
      { blocked: true },
    ))

  it("rejects an Issue with an unfinished Work Item", () =>
    rejects(
      ({ repository }, nativeId) =>
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          yield* lifecycle.implementNow(repository.id, nativeId)
        }),
      { _tag: "UnfinishedWorkItemExistsError" },
    ))

  it("rejects an unconfigured build model", () =>
    rejects(({ configure }) => configure({ defaultModel: null }), {
      _tag: "BuildModelNotConfiguredError",
    }))

  it("launches a MicroVM while the CI Gate is Closed", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const sql = yield* SqlClient.SqlClient
        const now = Date.now()
        yield* sql.unsafe(
          `INSERT INTO ci_gate_definition_observation (
             id, repository_id, definition_identity, failure_latched,
             last_raw_status, last_raw_conclusion, created_at, updated_at
           ) VALUES ('cgo-remote', ?, '161335', 1, 'completed', 'failure', ?, ?)`,
          [repository.id, now, now],
        )
        const { nativeId } = yield* storeIssue(1)
        const created = yield* lifecycle.implementRemotely(
          repository.id,
          nativeId,
        )
        expect((yield* runNext(created.id)).state).toBe("install_dependencies")
        expect(script.launches).toHaveLength(1)
      }),
    ))
})

describe("Implement Remotely eligibility checks", () => {
  const start = (repositoryId: string, nativeId: string) =>
    Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      return yield* lifecycle.implementRemotely(repositoryId, nativeId)
    })

  it("run once for concurrent and later starts, without origin", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const issues = yield* Effect.forEach([1, 2, 3], (n) => storeIssue(n))
        const [first, second, third] = issues.map(({ nativeId }) => nativeId)
        yield* Effect.all(
          [start(repository.id, first!), start(repository.id, second!)],
          { concurrency: "unbounded" },
        )
        expect(script.checks).toBe(1)

        git(repository.localPath, "remote", "remove", "origin")
        yield* TestClock.adjust("7 days")
        expect((yield* start(repository.id, third!)).remote).toBe(true)
        expect(script.checks).toBe(1)
        expect(existsSync(join(repository.localPath, "ran-on-host"))).toBe(
          false,
        )
      }),
    ))

  it("still check live prerequisites on every start", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const { nativeId } = yield* storeIssue(1)
        const other = yield* storeIssue(2)
        yield* start(repository.id, nativeId)
        script.notReady = "Missing Keymaxxer secret."
        const error = yield* start(repository.id, other.nativeId).pipe(
          Effect.flip,
        )
        expect(error.message).toBe("Missing Keymaxxer secret.")
        script.notReady = null
        yield* start(repository.id, other.nativeId)
        expect(script.checks).toBe(1)
      }),
    ))

  it("run again for another Repository and after configuration changes", () =>
    scenario((script, { configure, repository, storeIssue }) =>
      Effect.gen(function* () {
        const db = yield* DbService
        const sql = yield* SqlClient.SqlClient
        let number = 0
        const checksAfterStart = (repositoryId = repository.id) =>
          Effect.gen(function* () {
            number += 1
            const { nativeId } = yield* storeIssue(number, false, repositoryId)
            yield* start(repositoryId, nativeId)
            return script.checks
          })
        expect(yield* checksAfterStart()).toBe(1)

        const moved = `${repository.localPath}-moved`
        git(repository.localPath, "clone", "--bare", ".", moved)
        const other = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/other",
          localPath: moved,
          isBare: true,
        })
        expect(yield* checksAfterStart(other.id)).toBe(2)
        expect(yield* checksAfterStart()).toBe(2)

        yield* configure({ maxConcurrentAgentTurns: 2 })
        expect(yield* checksAfterStart()).toBe(2)
        yield* configure({
          remoteExecution: { ...remoteExecution, memoryMiB: 2048 },
        })
        expect(yield* checksAfterStart()).toBe(3)
        // Going back is a change too.
        yield* configure()
        expect(yield* checksAfterStart()).toBe(4)

        yield* sql.unsafe(
          "UPDATE repository SET project_path = 'acme/renamed' WHERE id = ?",
          [repository.id],
        )
        expect(yield* checksAfterStart()).toBe(5)
        expect(yield* checksAfterStart()).toBe(5)
      }),
    ))

  it("explain a missing bootstrap task and run again once it is added", () =>
    scenario(
      (script, { repository, storeIssue }) =>
        Effect.gen(function* () {
          const { nativeId } = yield* storeIssue(1)
          const failed = start(repository.id, nativeId).pipe(Effect.flip)
          expect((yield* failed).message).toBe("Declare a bootstrap task.")
          expect((yield* failed).message).toBe("Declare a bootstrap task.")
          expect(script.checks).toBe(2)

          const source = join(repository.localPath, "..", "source")
          yield* Effect.promise(() =>
            writeFile(join(source, "mise.toml"), "[tasks.bootstrap]\n"),
          )
          git(source, "add", ".")
          git(source, "commit", "--no-verify", "-m", "bootstrap")
          yield* start(repository.id, nativeId)
          expect(script.checks).toBe(3)
        }),
      null,
    ))

  it("run again after origin could not be read", () =>
    scenario((script, { repository, storeIssue }) =>
      Effect.gen(function* () {
        const { nativeId } = yield* storeIssue(1)
        const source = join(repository.localPath, "..", "source")
        git(repository.localPath, "remote", "set-url", "origin", "/missing")
        const error = yield* start(repository.id, nativeId).pipe(Effect.flip)
        expect(error.message).toContain("Could not read")
        git(repository.localPath, "remote", "set-url", "origin", source)
        yield* start(repository.id, nativeId)
        expect(script.checks).toBe(1)
      }),
    ))
})
