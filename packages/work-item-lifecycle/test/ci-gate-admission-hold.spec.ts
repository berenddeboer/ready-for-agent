import { Deferred, Effect, Fiber, Layer, Option } from "effect"
import { SqlClient } from "effect/sql"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { QueueService } from "@ready-for-agent/queue-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleSteps,
  type LifecycleStepsShape,
  WORK_ITEM_LIFECYCLE_QUEUE,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "../src/index.js"
import { describe, expect, it, setDefaultTimeout } from "bun:test"

setDefaultTimeout(30_000)

const successfulSteps: LifecycleStepsShape = {
  createWorktree: () =>
    Effect.succeed({
      worktreePath: "/tmp/worktrees/acme-widgets-42",
      startingCommitOid: "abc123",
    }),
  installDependencies: () => Effect.void,
  implement: () => Effect.succeed("ses_test_implement_session"),
  assessChanges: () => Effect.succeed({ _tag: "changes" }),
  preCommit: () => Effect.void,
  review: () => Effect.succeed({ _tag: "clean" as const }),
  commit: () =>
    Effect.succeed({
      _tag: "committed" as const,
      completion: "native" as const,
      publicationTitle: "feat: test",
      publicationBody: "Why\n\nCloses #1",
    }),
  createPr: () =>
    Effect.succeed({
      pullRequestNumber: 101,
      completion: "native" as const,
      publicationTitle: "feat: test",
      publicationBody: "Why\n\nCloses #1",
    }),
  watchPrStatusChecks: () =>
    Effect.succeed({
      _tag: "succeeded",
      createdAt: new Date(0),
      headSha: "settled-head",
      headPushedAt: new Date(0),
      isDraft: false,
    }),
  resolvePrMergeConflict: () => Effect.succeed({ _tag: "processed" }),
  investigatePrStatusChecks: () =>
    Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
  markPrReadyForReview: () => Effect.succeed({ completion: "native" as const }),
  decidePrMerge: () => Effect.succeed({ _tag: "clanker_merge" }),
  mergePr: () => Effect.succeed({ _tag: "merged" }),
  closeIssue: () => Effect.void,
  localCleanup: () => Effect.void,
  removeWorktree: () => Effect.void,
}

const sampleRepository = {
  forge: "github" as const,
  forgeHost: "github.com",
  projectPath: "acme/widgets",
  localPath: "/repos/acme/widgets.git",
  isBare: true,
}

const sampleIssueFields = {
  title: "Implement feature",
  body: "Issue body",
  url: "https://github.com/acme/widgets/issues/42",
  state: "OPEN" as const,
  githubCreatedAt: new Date("2026-01-15T12:00:00.000Z"),
  issueAuthor: null,
  parent: null,
  parentPosition: null,
  hasChildren: false,
  blockedBy: [],
}

const implementWithProfile = {
  agentBackendId: "opencode",
  buildModel: "build-model",
  buildThinkingLevel: "high",
  reviewSameAsBuild: true,
  reviewModel: null,
  reviewThinkingLevel: null,
} as const

const makeTestLayer = (steps: LifecycleStepsShape = successfulSteps) =>
  WorkItemLifecycleLive.pipe(
    Layer.provideMerge(
      stubActiveAgentBackendLayer({
        models: [
          { id: "build-model", thinkingLevels: ["high"] },
          {
            id: "opencode/deepseek-v4-flash-free",
            thinkingLevels: ["low", "high"],
          },
        ],
      }),
    ),
    Layer.provideMerge(stubGitHubServiceLayer()),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(Layer.succeed(LifecycleSteps, LifecycleSteps.of(steps))),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(DatabaseTest),
  )

type TestRequirements = Layer.Layer.Success<ReturnType<typeof makeTestLayer>>

const runWithSteps = <A, E>(
  steps: LifecycleStepsShape,
  test: Effect.Effect<A, E, TestRequirements>,
): Promise<A> => Effect.runPromise(Effect.provide(test, makeTestLayer(steps)))

const seedHarnessBuildModel = Effect.gen(function* () {
  const db = yield* DbService
  const config = yield* db.getConfig
  if (config.defaultModel !== null && config.defaultThinkingLevel !== null) {
    return
  }
  yield* db.updateConfig({
    selectedAgentBackend: "opencode",
    defaultModel: config.defaultModel ?? "opencode/deepseek-v4-flash-free",
    defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
    reviewModel: config.reviewModel,
    reviewThinkingLevel: config.reviewThinkingLevel,
    maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
    maxConcurrentWorkItems: config.maxConcurrentWorkItems,
  })
})

const seedActionableIssue = Effect.gen(function* () {
  const db = yield* DbService
  yield* seedHarnessBuildModel
  const repository = yield* db.addRepository(sampleRepository)
  const issue = yield* db.storeIssue({
    repositoryId: repository.id,
    issueNumber: 42,
    ...sampleIssueFields,
  })
  return { repository, issue }
})

const closeCiGate = (repositoryId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const now = Date.now()
    yield* sql.unsafe(
      `INSERT INTO ci_gate_definition_observation (
         id, repository_id, definition_identity, failure_latched,
         last_raw_status, last_raw_conclusion, created_at, updated_at
       ) VALUES (?, ?, '161335', 1, 'completed', 'failure', ?, ?)
       ON CONFLICT(repository_id, definition_identity) DO UPDATE SET
         failure_latched = 1,
         last_raw_status = 'completed',
         last_raw_conclusion = 'failure',
         updated_at = excluded.updated_at`,
      [`cgo-${repositoryId.slice(-8)}`, repositoryId, now, now],
    )
  })

const makeQueuedJobsAvailable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
})

const claimAndRunPending = Effect.gen(function* () {
  const lifecycle = yield* WorkItemLifecycle
  const queue = yield* QueueService
  yield* makeQueuedJobsAvailable
  const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
  expect(Option.isSome(claimed)).toBe(true)
  if (Option.isNone(claimed)) {
    return yield* Effect.die("expected a queued lifecycle job")
  }
  return yield* lifecycle.runStep(
    (claimed.value.payload as { stepRunId: string }).stepRunId,
  )
})

const expectAdmitted = (workItem: {
  readonly state: string
  readonly waitingForCiRepair: boolean
  readonly waitingForBlockers: boolean
  readonly paused: boolean
  readonly stepRuns: readonly {
    readonly step: string
    readonly status: string
  }[]
}) => {
  expect(workItem.state).toBe("create_worktree")
  expect(workItem.waitingForCiRepair).toBe(false)
  expect(workItem.waitingForBlockers).toBe(false)
  expect(workItem.paused).toBe(false)
  expect(workItem.stepRuns).toMatchObject([
    { step: "create_worktree", status: "queued" },
  ])
}

describe("admission while the Repository CI Gate is Closed", () => {
  it("starts Implement Now", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const queue = yield* QueueService
        const { repository, issue } = yield* seedActionableIssue
        yield* closeCiGate(repository.id)

        const created = yield* lifecycle.implementNow(
          repository.id,
          issue.nativeId,
        )
        expectAdmitted(created)
        expect(created.executionProfile).toBeNull()
        expect(created.mergeMode).toBe("ordinary")
        expect(created.autoMergeOverride).toBeNull()
        expect(created.pauseBeforeStep).toBeNull()
        expect(
          Option.isSome(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
        ).toBe(true)
      }),
    ))

  it("admits Implement CI Repair for the active incident without a CI hold", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const sql = yield* SqlClient.SqlClient
        const { repository, issue } = yield* seedActionableIssue
        yield* closeCiGate(repository.id)
        const now = Date.now()
        yield* sql.unsafe(
          `INSERT INTO ci_failure_incident (
             id, repository_id, status, opened_at, summary, created_at, updated_at
           ) VALUES (?, ?, 'open', ?, 'CI Gate closed: CI failed.', ?, ?)`,
          [`cfi-${repository.id.slice(-16)}`, repository.id, now, now, now],
        )

        const created = yield* lifecycle.implementCiRepair(
          repository.id,
          issue.nativeId,
        )
        expect(created.waitingForCiRepair).toBe(false)
        expect(created.stepRuns.length).toBeGreaterThan(0)
      }),
    ))

  it("starts Implement With and keeps the execution profile and Merge Policy pin", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const { repository, issue } = yield* seedActionableIssue
        yield* closeCiGate(repository.id)

        const created = yield* lifecycle.implementWith(
          repository.id,
          issue.nativeId,
          implementWithProfile,
          { mergePolicy: "always" },
        )
        expect(created).toHaveLength(1)
        const workItem = created[0]
        if (workItem === undefined) {
          return yield* Effect.die("expected Implement With Work Item")
        }
        expectAdmitted(workItem)
        expect(workItem.executionProfile).toEqual({
          agentBackend: "opencode",
          build: { model: "build-model", thinkingLevel: "high" },
          review: { kind: "same_as_build" },
        })
        expect(workItem.mergeMode).toBe("always")
        expect(workItem.pauseBeforeStep).toBeNull()
      }),
    ))

  it("starts parent Implement All children without authorizing CI Repair", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const db = yield* DbService
        yield* seedHarnessBuildModel
        const repository = yield* db.addRepository({
          ...sampleRepository,
          localPath: "/repos/acme/widgets-parent.git",
          projectPath: "acme/widgets-parent",
        })
        yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 100,
          ...sampleIssueFields,
          title: "Parent feature",
          url: "https://github.com/acme/widgets/issues/100",
          hasChildren: true,
        })
        yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 101,
          ...sampleIssueFields,
          title: "Child work",
          url: "https://github.com/acme/widgets/issues/101",
          parent: {
            issueNumber: 100,
            issueUrl: "https://github.com/acme/widgets/issues/100",
          },
          parentPosition: 0,
        })
        yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 102,
          ...sampleIssueFields,
          title: "Blocked child",
          url: "https://github.com/acme/widgets/issues/102",
          parent: {
            issueNumber: 100,
            issueUrl: "https://github.com/acme/widgets/issues/100",
          },
          parentPosition: 1,
          blockedBy: [
            {
              issueNumber: 1,
              issueUrl: "https://github.com/acme/widgets/issues/1",
            },
          ],
        })
        yield* closeCiGate(repository.id)

        const covered = yield* lifecycle.implementAllWithAutoMerge(
          repository.id,
          "100",
        )
        expect(covered).toHaveLength(2)
        const actionable = covered.find((item) => item.issueNumber === 101)
        const blocked = covered.find((item) => item.issueNumber === 102)
        if (actionable === undefined || blocked === undefined) {
          return yield* Effect.die("expected both children")
        }
        expectAdmitted(actionable)
        expect(actionable.mergeMode).toBe("always")
        expect(actionable.executionProfile).toBeNull()
        expect(blocked.waitingForBlockers).toBe(true)
        expect(blocked.waitingForCiRepair).toBe(false)
        expect(blocked.stepRuns).toHaveLength(0)
        expect(blocked.mergeMode).toBe("always")
      }),
    ))

  it("keeps a blocked Queue Work Item waiting for blockers until they clear", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const db = yield* DbService
        yield* seedHarnessBuildModel
        const repository = yield* db.addRepository({
          ...sampleRepository,
          localPath: "/repos/acme/widgets-blocked.git",
          projectPath: "acme/widgets-blocked",
        })
        const issue = yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 77,
          ...sampleIssueFields,
          title: "Blocked leaf",
          url: "https://github.com/acme/widgets/issues/77",
          blockedBy: [
            {
              issueNumber: 12,
              issueUrl: "https://github.com/acme/widgets/issues/12",
            },
          ],
        })
        yield* closeCiGate(repository.id)

        const held = yield* lifecycle.queue(repository.id, issue.nativeId)
        expect(held.waitingForBlockers).toBe(true)
        expect(held.waitingForCiRepair).toBe(false)
        expect(held.stepRuns).toHaveLength(0)

        yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: issue.issueNumber,
          ...sampleIssueFields,
          title: issue.title,
          url: issue.url,
          blockedBy: [],
        })
        expect(yield* lifecycle.releaseWaitingForBlockers(repository.id)).toBe(
          1,
        )

        const afterBlockers = yield* lifecycle.getWorkItem(held.id)
        expect(afterBlockers.waitingForBlockers).toBe(false)
        expectAdmitted(afterBlockers)
      }),
    ))

  it("retries ordinary work", () => {
    let createCalls = 0
    const steps: LifecycleStepsShape = {
      ...successfulSteps,
      createWorktree: () => {
        createCalls += 1
        if (createCalls === 1) {
          return Effect.die("injected create worktree failure")
        }
        return Effect.succeed({
          worktreePath: "/tmp/worktrees/acme-widgets-42",
          startingCommitOid: "abc123",
        })
      },
    }
    return runWithSteps(
      steps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const { repository, issue } = yield* seedActionableIssue
        const created = yield* lifecycle.implementNow(
          repository.id,
          issue.nativeId,
        )
        const failed = yield* claimAndRunPending
        expect(failed._tag).toBe("processed")
        if (failed._tag === "processed") {
          expect(failed.workItem.stepRuns[0]?.status).toBe("failed")
        }

        yield* closeCiGate(repository.id)
        const retried = yield* lifecycle.retry(created.id)
        expect(retried.waitingForCiRepair).toBe(false)
        const result = yield* claimAndRunPending
        expect(result).toMatchObject({
          _tag: "processed",
          workItem: { state: "install_dependencies" },
        })
        expect(createCalls).toBe(2)
      }),
    )
  })

  it("starts ordinary work again after Pause", () => {
    const started = Effect.runSync(Deferred.make<void>())
    const steps: LifecycleStepsShape = {
      ...successfulSteps,
      createWorktree: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.as({
            worktreePath: "/tmp/worktrees/acme-widgets-42",
            startingCommitOid: "abc123",
          }),
        ),
    }
    return runWithSteps(
      steps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const { repository, issue } = yield* seedActionableIssue
        const created = yield* lifecycle.implementNow(
          repository.id,
          issue.nativeId,
        )
        const fiber = yield* Effect.forkChild(
          lifecycle.runStep(created.stepRuns[0]!.id),
        )
        yield* Deferred.await(started)
        yield* lifecycle.pause(created.id)
        yield* Fiber.join(fiber)

        yield* closeCiGate(repository.id)
        const resumed = yield* lifecycle.start(created.id)
        expect(resumed.paused).toBe(false)
        expect(resumed.waitingForCiRepair).toBe(false)
        expect(resumed.stepRuns.some((run) => run.status === "queued")).toBe(
          true,
        )
      }),
    )
  })

  it("lets Implement Locally finish and pause, then continue remotely", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const { repository, issue } = yield* seedActionableIssue
        yield* closeCiGate(repository.id)

        const created = yield* lifecycle.implementLocally(
          repository.id,
          issue.nativeId,
        )
        expect(created.waitingForCiRepair).toBe(false)
        expect(created.pauseBeforeStep).toBe("commit")
        expect(created.stepRuns).toHaveLength(1)

        for (const expectedNext of [
          "install_dependencies",
          "implement",
          "assess_changes",
          "pre_commit",
          "review",
          "commit",
        ] as const) {
          const result = yield* claimAndRunPending
          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe(expectedNext)
            expect(result.workItem.waitingForCiRepair).toBe(false)
            if (expectedNext === "commit") {
              expect(result.workItem.paused).toBe(true)
            }
          }
        }

        const started = yield* lifecycle.start(created.id)
        expect(started.state).toBe("commit")
        expect(started.paused).toBe(false)
        expect(started.waitingForCiRepair).toBe(false)
        expect(
          started.stepRuns.some(
            (run) => run.step === "commit" && run.status === "queued",
          ),
        ).toBe(true)
      }),
    ))

  it("abandons a Needs Human Work Item while the gate is Closed", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const sql = yield* SqlClient.SqlClient
        const { repository, issue } = yield* seedActionableIssue
        const created = yield* lifecycle.implementNow(
          repository.id,
          issue.nativeId,
        )
        yield* sql.unsafe(
          `UPDATE work_item
           SET state = 'needs_human',
               pull_request_number = 88,
               failure_code = 'needs_human',
               failure_message = 'Human merge required'
           WHERE id = ?`,
          [created.id],
        )
        yield* closeCiGate(repository.id)

        const abandoned = yield* lifecycle.abandon(created.id)
        expect(abandoned.state).toBe("abandoned")
        expect(abandoned.waitingForCiRepair).toBe(false)
      }),
    ))

  it("releases work an earlier version held before Merge PR, at startup", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const db = yield* DbService
        const sql = yield* SqlClient.SqlClient
        const { repository, issue } = yield* seedActionableIssue
        const implement = (issueNumber: number) =>
          db
            .storeIssue({
              repositoryId: repository.id,
              issueNumber,
              ...sampleIssueFields,
            })
            .pipe(
              Effect.flatMap(({ nativeId }) =>
                lifecycle.implementNow(repository.id, nativeId),
              ),
            )
        yield* closeCiGate(repository.id)
        const [profiled] = yield* lifecycle.implementWith(
          repository.id,
          issue.nativeId,
          implementWithProfile,
          { mergePolicy: "classify" },
        )
        if (profiled === undefined) {
          return yield* Effect.die("expected Implement With Work Item")
        }
        const paused = yield* implement(43)
        const merging = yield* implement(44)
        yield* sql.unsafe("DELETE FROM step_run")
        yield* sql.unsafe("DELETE FROM job_queue")
        yield* sql.unsafe("UPDATE work_item SET waiting_for_ci_repair = 1")
        yield* sql.unsafe("UPDATE work_item SET paused = 1 WHERE id = ?", [
          paused.id,
        ])
        yield* sql.unsafe(
          "UPDATE work_item SET state = 'merge_pr' WHERE id = ?",
          [merging.id],
        )

        yield* lifecycle.interruptRunningStepRunsFromPriorWorker
        yield* lifecycle.interruptRunningStepRunsFromPriorWorker

        const released = yield* lifecycle.getWorkItem(profiled.id)
        expectAdmitted(released)
        expect(released.executionProfile).toEqual(profiled.executionProfile)
        expect(released.autoMergeOverride).toBe(true)
        expect(yield* lifecycle.getWorkItem(paused.id)).toMatchObject({
          paused: true,
          waitingForCiRepair: false,
          stepRuns: [],
        })
        expect(yield* lifecycle.getWorkItem(merging.id)).toMatchObject({
          state: "merge_pr",
          waitingForCiRepair: true,
          stepRuns: [],
        })
      }),
    ))

  it("does not hold ordinary Implement Now when the cached gate is Open", () =>
    runWithSteps(
      successfulSteps,
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const { repository, issue } = yield* seedActionableIssue
        const created = yield* lifecycle.implementNow(
          repository.id,
          issue.nativeId,
        )
        expect(created.waitingForCiRepair).toBe(false)
        expect(created.stepRuns).toHaveLength(1)
      }),
    ))
})
