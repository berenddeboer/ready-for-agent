import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import {
  type ActiveAgentBackend,
  AgentBackend,
  AgentBackendConfigError,
  AgentBackendExitError,
  type PendingImplementStop,
  getBuiltInAgentBackend,
  missingSessionTelemetry,
} from "@ready-for-agent/agent-backend"
import { DatabaseTest, makeFileDatabaseTest } from "@ready-for-agent/db/test"
import {
  DbService,
  DbServiceLive,
  RepositoryHasRunningStepError,
} from "@ready-for-agent/db-service"
import {
  type GitHubService,
  GitHubThrottledError,
} from "@ready-for-agent/github-service"
import { disabledKeymaxxerLayer } from "@ready-for-agent/keymaxxer-service"
import type { LinearService } from "@ready-for-agent/linear-service"
import {
  EnqueueError,
  type JobId,
  QueueService,
} from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  AUTO_MERGE_DISABLED_FOR_REPOSITORY,
  ActiveStepRunExistsError,
  BuildModelNotConfiguredError,
  CHECK_START_DEADLINE_MS,
  COMMIT_REPAIR_MESSAGE,
  CheckoutExecution,
  CloseIssueEligibilityError,
  CommitOpenCodeError,
  CreatePrOpenCodeError,
  CurrentStepRun,
  ImplementAllWithAutoMergeNotEligibleError,
  InterruptNotEligibleError,
  IssueBlockedError,
  IssueNotBlockedError,
  IssueNotFoundError,
  IssueNotOpenError,
  type LifecycleStepContext,
  LifecycleStepFailedError,
  LifecycleSteps,
  LifecycleStepsLive,
  type LifecycleStepsShape,
  MISSING_SUCCESSFUL_CHECKS_REASON,
  MISSING_SUCCESSFUL_CHECKS_REASON_EXPECTED,
  MISSING_SUCCESSFUL_CHECKS_REASON_NO_CHECKS,
  NonTransactionalQueueError,
  NotAParentIssueError,
  ParentIssueError,
  PrStatusChecksUnresolvedError,
  PreCommitHookFailedError,
  REVIEW_FIX_LIMIT_REASON,
  ResetCleanupError,
  RetryNotEligibleError,
  STEP_RUN_REASON,
  SharedAgentTurnAdmissionLive,
  UnfinishedWorkItemExistsError,
  UnsupportedIssueHierarchyError,
  WORK_ITEM_LIFECYCLE_QUEUE,
  WorkItemHasRunningStepError,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  WorkItemNotFoundError,
  WorkItemTerminalError,
  WorkItemWaitingForBlockersError,
  filterWorkItemsByListKind,
  formatIssueClosedPrClosedUnmergedMessage,
  formatIssueClosedPrMergedMessage,
  formatIssueClosedPrStatusIndeterminateMessage,
  formatIssueClosedWhilePrOpenMessage,
  implement,
  investigatePrStatusChecks,
  isTerminalWorkItemState,
  localCheckoutExecution,
  makeWorkItemLifecycleLive,
  review,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "../src/index.js"
import {
  digest,
  implementFingerprint,
  implementInstructions,
  unchangedSinceImplementReply,
} from "../src/lib/implement-recovery.js"
import { withOpenCodeHandoffReplay } from "./open-code-handoff-replay.js"
import { describe, expect, it, setDefaultTimeout } from "bun:test"

// File-backed bun:sqlite under nx parallel CI load can be slow (restart tests
// open a temp DB twice via makeRestartTestLayer). Keep above the 5s default.
setDefaultTimeout(30_000)

describe("WorkItemLifecycle", () => {
  const settledTiming = {
    createdAt: new Date(0),
    headSha: "settled-head",
    headPushedAt: new Date(0),
    isDraft: false,
  } as const

  const watchResult = <
    T extends
      | "succeeded"
      | "pending"
      | "expected"
      | "no_checks"
      | "failed"
      | "closed"
      | "handoff_needed",
  >(
    tag: T,
  ) =>
    ({
      _tag: tag,
      ...settledTiming,
    }) as const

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
    watchPrStatusChecks: () => Effect.succeed(watchResult("succeeded")),
    resolvePrMergeConflict: () => Effect.succeed({ _tag: "processed" }),
    investigatePrStatusChecks: () =>
      Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
    markPrReadyForReview: () =>
      Effect.succeed({ completion: "native" as const }),
    decidePrMerge: () => Effect.succeed({ _tag: "clanker_merge" }),
    mergePr: () => Effect.succeed({ _tag: "merged" }),
    closeIssue: () => Effect.void,
    localCleanup: () => Effect.void,
    removeWorktree: () => Effect.void,
  }

  const SuccessfulStepsLive = Layer.succeed(
    LifecycleSteps,
    LifecycleSteps.of(successfulSteps),
  )

  const TestLayer = WorkItemLifecycleLive.pipe(
    Layer.provideMerge(stubActiveAgentBackendLayer()),
    Layer.provideMerge(stubGitHubServiceLayer()),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(SuccessfulStepsLive),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(DatabaseTest),
  )

  type TestRequirements = Layer.Layer.Success<typeof TestLayer>

  const runTest = <A, E>(
    test: Effect.Effect<A, E, TestRequirements>,
  ): Promise<A> => Effect.runPromise(Effect.provide(test, TestLayer))

  const makeTestLayer = (
    steps:
      | LifecycleStepsShape
      | Layer.Layer<
          LifecycleSteps,
          never,
          DbService | SqlClient.SqlClient | ActiveAgentBackend | GitHubService
        >,
    github: Parameters<typeof stubGitHubServiceLayer>[0] = {},
    gitlab: Parameters<typeof stubGitLabServiceLayer>[0] = {},
    azureDevOps: Parameters<typeof stubAzureDevOpsServiceLayer>[0] = {},
  ) =>
    WorkItemLifecycleLive.pipe(
      Layer.provideMerge(
        Layer.isLayer(steps)
          ? steps
          : Layer.succeed(LifecycleSteps, LifecycleSteps.of(steps)),
      ),
      Layer.provideMerge(stubActiveAgentBackendLayer()),
      Layer.provideMerge(stubGitHubServiceLayer(github)),
      Layer.provideMerge(stubGitLabServiceLayer(gitlab)),
      Layer.provideMerge(stubAzureDevOpsServiceLayer(azureDevOps)),
      Layer.provideMerge(stubLinearServiceLayer()),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(DatabaseTest),
    )

  const makeRestartTestLayer = (
    steps:
      | LifecycleStepsShape
      | Layer.Layer<
          LifecycleSteps,
          never,
          | DbService
          | SqlClient.SqlClient
          | ActiveAgentBackend
          | GitHubService
          | LinearService
        >,
    filename: string,
    backend: Parameters<typeof stubActiveAgentBackendLayer>[0] = {},
  ) =>
    WorkItemLifecycleLive.pipe(
      Layer.provideMerge(stubActiveAgentBackendLayer(backend)),
      Layer.provideMerge(stubGitHubServiceLayer()),
      Layer.provideMerge(stubGitLabServiceLayer()),
      Layer.provideMerge(stubAzureDevOpsServiceLayer()),
      Layer.provideMerge(stubLinearServiceLayer()),
      Layer.provideMerge(
        Layer.isLayer(steps)
          ? steps
          : Layer.succeed(LifecycleSteps, LifecycleSteps.of(steps)),
      ),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(makeFileDatabaseTest(filename)),
      Layer.provideMerge(TestClock.layer()),
    )

  const runWithSteps = <A, E>(
    steps: LifecycleStepsShape,
    test: Effect.Effect<A, E, TestRequirements>,
  ): Promise<A> => Effect.runPromise(Effect.provide(test, makeTestLayer(steps)))

  const runWithTestClock = <A, E>(
    test: Effect.Effect<A, E, TestRequirements | TestClock.TestClock>,
  ): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.provide(
          test,
          TestLayer.pipe(Layer.provideMerge(TestClock.layer())),
        ),
      ),
    )

  const sampleRepository = {
    forge: "github",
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

  /** Drop Create PR draft provenance so already-ready stubs use Last PR Change. */
  const forgetCreatePrDraftProvenance = (workItemId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe(
        `UPDATE work_item
         SET check_start_last_observed_is_draft = NULL
         WHERE id = ?`,
        [workItemId],
      )
    })

  describe("implementNow", () => {
    it("creates a Work Item at Create Worktree for an actionable Issue on a paused Repository", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          expect(repository.paused).toBe(true)

          const workItem = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          expect(workItem.id).toMatch(/^wi-[0-9A-HJKMNP-TV-Z]{26}$/)
          expect(workItem.repositoryId).toBe(repository.id)
          expect(workItem.issueNumber).toBe(42)
          expect(workItem.issueTitle).toBe(sampleIssueFields.title)
          expect(workItem.state).toBe("create_worktree")
          expect(workItem.paused).toBe(false)
          expect(workItem.pauseBeforeStep).toBeNull()
          expect(workItem.autoMergeOverride).toBeNull()
          expect(workItem.worktreePath).toBeNull()
          expect(workItem.sessionId).toBeNull()
          expect(workItem.failureCode).toBeNull()
          expect(workItem.failureMessage).toBeNull()
          expect(workItem.stepRuns).toHaveLength(1)

          const stepRun = workItem.stepRuns[0]!
          expect(stepRun.id).toMatch(/^srun-[0-9A-HJKMNP-TV-Z]{26}$/)
          expect(stepRun.workItemId).toBe(workItem.id)
          expect(stepRun.step).toBe("create_worktree")
          expect(stepRun.status).toBe("queued")
          expect(stepRun.queueJobId).toMatch(/^qjob-[0-9A-HJKMNP-TV-Z]{26}$/)
          expect(stepRun.startedAt).toBeNull()
          expect(stepRun.finishedAt).toBeNull()

          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isSome(claimed)) {
            expect(claimed.value.jobId).toBe(stepRun.queueJobId)
            expect(claimed.value.payload).toEqual({
              _tag: "work-item-step",
              stepRunId: stepRun.id,
            })
          }

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          const reloaded = yield* lifecycle.getWorkItem(workItem.id)
          expect(reloaded.issueTitle).toBe(sampleIssueFields.title)
        }),
      ))

    it("rejects when no build model can be resolved", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)
          const issue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
          })

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )

          expect(error).toBeInstanceOf(BuildModelNotConfiguredError)
          if (error instanceof BuildModelNotConfiguredError) {
            expect(error.message).toContain("No build model set")
            expect(error.message).toContain("Agent Backend")
            expect(error.message).toContain("Settings")
          }
        }),
      ))

    it("allows repository build override when harness defaults are unset", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)
          const issue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
          })
          yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: repository.paused,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "max",
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: repository.mergePolicy,
            includeAllIssueAuthors: repository.includeAllIssueAuthors,
            waitForReadyForReviewChecks: repository.waitForReadyForReviewChecks,
          })

          const workItem = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          expect(workItem.state).toBe("create_worktree")
        }),
      ))

    it("rejects a missing Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "999"),
          )

          expect(error).toBeInstanceOf(IssueNotFoundError)
          if (error instanceof IssueNotFoundError) {
            expect(error.repositoryId).toBe(repository.id)
            expect(error.issueNumber).toBe(999)
            expect(error.nativeId).toBe("999")
          }
        }),
      ))

    it("rejects a missing Linear native identity without substituting issue number 0", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)
          const nativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, nativeId),
          )

          expect(error).toBeInstanceOf(IssueNotFoundError)
          if (error instanceof IssueNotFoundError) {
            expect(error.repositoryId).toBe(repository.id)
            expect(error.issueNumber).toBe(0)
            expect(error.nativeId).toBe(nativeId)
          }
        }),
      ))

    it("rejects a closed Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 7,
            ...sampleIssueFields,
            state: "CLOSED",
            url: "https://github.com/acme/widgets/issues/7",
          })

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "7"),
          )

          expect(error).toBeInstanceOf(IssueNotOpenError)
        }),
      ))

    it("rejects a Parent Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 1,
            ...sampleIssueFields,
            title: "Parent",
            url: "https://github.com/acme/widgets/issues/1",
            hasChildren: true,
          })

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "1"),
          )

          expect(error).toBeInstanceOf(ParentIssueError)
        }),
      ))

    it("rejects a blocked Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const repository = yield* db.addRepository(sampleRepository)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 3,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/3",
            blockedBy: [
              {
                issueNumber: 2,
                issueUrl: "https://github.com/acme/widgets/issues/2",
              },
            ],
          })

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "3"),
          )

          expect(error).toBeInstanceOf(IssueBlockedError)
          if (error instanceof IssueBlockedError) {
            expect(error.blockerCount).toBe(1)
          }
        }),
      ))

    it("rejects a second unfinished Work Item for the same Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const first = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )

          expect(error).toBeInstanceOf(UnfinishedWorkItemExistsError)
          if (error instanceof UnfinishedWorkItemExistsError) {
            expect(error.workItemId).toBe(first.id)
          }
        }),
      ))

    it("permits at most one unfinished Work Item under concurrent implementNow", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const results = yield* Effect.all(
            [
              lifecycle
                .implementNow(repository.id, issue.nativeId)
                .pipe(Effect.result),
              lifecycle
                .implementNow(repository.id, issue.nativeId)
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          )

          const successes = results.filter((result) => Result.isSuccess(result))
          const failures = results.filter((result) => Result.isFailure(result))

          expect(successes).toHaveLength(1)
          expect(failures).toHaveLength(1)
          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(listed).toHaveLength(1)
          expect(listed[0]!.stepRuns).toHaveLength(1)

          if (Result.isSuccess(successes[0]!)) {
            expect(listed[0]!.id).toBe(successes[0].success.id)
          }
          if (Result.isFailure(failures[0]!)) {
            expect(failures[0].failure).toBeInstanceOf(
              UnfinishedWorkItemExistsError,
            )
            if (failures[0].failure instanceof UnfinishedWorkItemExistsError) {
              expect(failures[0].failure.workItemId).toBe(listed[0]!.id)
            }
          }
        }),
      ))

    it("rolls back when enqueue fails mid-transaction", () => {
      let enqueueCalls = 0
      const failingEnqueueQueue = stubQueueService({
        enqueue: () => {
          enqueueCalls += 1
          return Effect.fail(
            new EnqueueError({
              queue: WORK_ITEM_LIFECYCLE_QUEUE,
              message: "injected enqueue failure",
            }),
          )
        },
      })

      const layer = WorkItemLifecycleLive.pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(SuccessfulStepsLive),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(
          Layer.succeed(QueueService, QueueService.of(failingEnqueueQueue)),
        ),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository(sampleRepository)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
          })

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "42"),
          )
          expect(error).toBeInstanceOf(EnqueueError)
          expect(enqueueCalls).toBe(1)

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "42",
          )
          expect(listed).toEqual([])
        }).pipe(Effect.provide(layer)),
      )
    })
  })

  describe("implementLocally", () => {
    const claimAndRunPending = Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const queue = yield* QueueService
      const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
      expect(Option.isSome(claimed)).toBe(true)
      if (Option.isNone(claimed)) {
        return yield* Effect.die("expected a queued lifecycle job")
      }
      const payload = claimed.value.payload as { stepRunId: string }
      return yield* lifecycle.runStep(payload.stepRunId)
    })

    it("creates a Work Item that pauses before Commit", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const workItem = yield* lifecycle.implementLocally(
            repository.id,
            issue.nativeId,
          )

          expect(workItem.state).toBe("create_worktree")
          expect(workItem.paused).toBe(false)
          expect(workItem.pauseBeforeStep).toBe("commit")
          expect(workItem.autoMergeOverride).toBeNull()
          expect(workItem.stepRuns).toHaveLength(1)
          expect(workItem.stepRuns[0]!.status).toBe("queued")
        }),
      ))

    it("runs local steps through Review then pauses at Commit without enqueueing", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementLocally(
            repository.id,
            issue.nativeId,
          )

          // create_worktree → install → implement → assess_changes → pre_commit → review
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
              if (expectedNext === "commit") {
                expect(result.workItem.paused).toBe(true)
                expect(result.workItem.pauseBeforeStep).toBe("commit")
                expect(
                  result.workItem.stepRuns.every(
                    (run) => run.status !== "queued",
                  ),
                ).toBe(true)
              } else {
                expect(result.workItem.paused).toBe(false)
              }
            }
          }

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const started = yield* lifecycle.start(created.id)
          expect(started.paused).toBe(false)
          expect(started.state).toBe("commit")
          expect(started.stepRuns.at(-1)).toMatchObject({
            step: "commit",
            status: "queued",
          })
        }),
      ))

    it("runs a GitLab Issue through Assess Changes, Pre-Commit, and Review before pausing at Commit", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            localPath: "/repos/project/oauth_client.git",
            isBare: true,
          })
          const issue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 3601642,
            ...sampleIssueFields,
            url: "https://git.drupalcode.org/project/oauth_client/-/issues/3601642",
          })

          const created = yield* lifecycle.implementLocally(
            repository.id,
            issue.nativeId,
          )
          expect(created.pauseBeforeStep).toBe("commit")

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
              if (expectedNext === "commit") {
                expect(result.workItem.paused).toBe(true)
                expect(result.workItem.pauseBeforeStep).toBe("commit")
                expect(result.workItem.stepRuns.map((run) => run.step)).toEqual(
                  [
                    "create_worktree",
                    "install_dependencies",
                    "implement",
                    "assess_changes",
                    "pre_commit",
                    "review",
                  ],
                )
              }
            }
          }

          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }),
      ))
  })

  describe("implementAllWithAutoMerge and Merge Mode Always", () => {
    const seedParentWithOneActionableChild = Effect.gen(function* () {
      const db = yield* DbService
      yield* seedHarnessBuildModel
      const repository = yield* db.addRepository({
        ...sampleRepository,
        localPath: "/repos/acme/widgets-parent.git",
        projectPath: "acme/widgets-parent",
      })
      const parent = yield* db.storeIssue({
        repositoryId: repository.id,
        issueNumber: 100,
        ...sampleIssueFields,
        title: "Parent feature",
        url: "https://github.com/acme/widgets/issues/100",
        hasChildren: true,
      })
      const child = yield* db.storeIssue({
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
        hasChildren: false,
      })
      return { repository, parent, child }
    })

    it("creates one child Work Item with Merge Mode Always and no Parent Work Item", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, parent, child } =
            yield* seedParentWithOneActionableChild

          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )

          expect(covered).toHaveLength(1)
          expect(covered[0]!.issueNumber).toBe(child.issueNumber)
          expect(covered[0]!.mergeMode).toBe("always")
          expect(covered[0]!.state).toBe("create_worktree")
          expect(covered[0]!.holdsWorkerSlot).toBe(true)
          expect(covered[0]!.stepRuns).toHaveLength(1)

          const parentItems = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            parent.nativeId,
          )
          expect(parentItems).toHaveLength(0)
        }),
      ))

    it("defaults new ordinary Work Items to Merge Mode ordinary", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const workItem = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(workItem.mergeMode).toBe("ordinary")
        }),
      ))

    it("rejects missing, non-parent, no-open, and unsupported hierarchy cases", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository } = yield* seedParentWithOneActionableChild

          const missing = yield* Effect.flip(
            lifecycle.implementAllWithAutoMerge(repository.id, "999"),
          )
          expect(missing).toBeInstanceOf(IssueNotFoundError)

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 50,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/50",
            hasChildren: false,
          })
          const notParent = yield* Effect.flip(
            lifecycle.implementAllWithAutoMerge(repository.id, "50"),
          )
          expect(notParent).toBeInstanceOf(NotAParentIssueError)

          // Unsupported hierarchy (grandchild).
          const grandRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-grand.git",
            projectPath: "acme/widgets-grand",
          })
          yield* db.storeIssue({
            repositoryId: grandRepo.id,
            issueNumber: 300,
            ...sampleIssueFields,
            title: "Grand parent",
            url: "https://github.com/acme/widgets/issues/300",
            hasChildren: true,
          })
          yield* db.storeIssue({
            repositoryId: grandRepo.id,
            issueNumber: 301,
            ...sampleIssueFields,
            title: "Mid child with children",
            url: "https://github.com/acme/widgets/issues/301",
            parent: {
              issueNumber: 300,
              issueUrl: "https://github.com/acme/widgets/issues/300",
            },
            hasChildren: true,
          })
          const unsupported = yield* Effect.flip(
            lifecycle.implementAllWithAutoMerge(grandRepo.id, "300"),
          )
          expect(unsupported).toBeInstanceOf(UnsupportedIssueHierarchyError)

          // Parent with only closed children.
          const closedOnlyRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-closed-parent.git",
            projectPath: "acme/widgets-closed-parent",
          })
          yield* db.storeIssue({
            repositoryId: closedOnlyRepo.id,
            issueNumber: 400,
            ...sampleIssueFields,
            title: "Closed-only parent",
            url: "https://github.com/acme/widgets/issues/400",
            hasChildren: true,
          })
          yield* db.storeIssue({
            repositoryId: closedOnlyRepo.id,
            issueNumber: 401,
            ...sampleIssueFields,
            title: "Closed child",
            url: "https://github.com/acme/widgets/issues/401",
            state: "CLOSED",
            parent: {
              issueNumber: 400,
              issueUrl: "https://github.com/acme/widgets/issues/400",
            },
          })
          const noOpen = yield* Effect.flip(
            lifecycle.implementAllWithAutoMerge(closedOnlyRepo.id, "400"),
          )
          expect(noOpen).toBeInstanceOf(
            ImplementAllWithAutoMergeNotEligibleError,
          )
        }),
      ))

    it("enrolls actionable, blocked, and skips closed children atomically", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-mixed-parent.git",
            projectPath: "acme/widgets-mixed-parent",
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 500,
            ...sampleIssueFields,
            title: "Mixed parent",
            url: "https://github.com/acme/widgets/issues/500",
            hasChildren: true,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 501,
            ...sampleIssueFields,
            title: "Actionable child",
            url: "https://github.com/acme/widgets/issues/501",
            parent: {
              issueNumber: 500,
              issueUrl: "https://github.com/acme/widgets/issues/500",
            },
            parentPosition: 0,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 502,
            ...sampleIssueFields,
            title: "Blocked child",
            url: "https://github.com/acme/widgets/issues/502",
            parent: {
              issueNumber: 500,
              issueUrl: "https://github.com/acme/widgets/issues/500",
            },
            parentPosition: 1,
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 503,
            ...sampleIssueFields,
            title: "Closed child",
            url: "https://github.com/acme/widgets/issues/503",
            state: "CLOSED",
            parent: {
              issueNumber: 500,
              issueUrl: "https://github.com/acme/widgets/issues/500",
            },
            parentPosition: 2,
          })

          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            "500",
          )

          expect(covered).toHaveLength(2)
          const byIssue = new Map(
            covered.map((item) => [item.issueNumber, item]),
          )

          const actionable = byIssue.get(501)!
          expect(actionable.mergeMode).toBe("always")
          expect(actionable.waitingForBlockers).toBe(false)
          expect(actionable.holdsWorkerSlot).toBe(true)
          expect(actionable.stepRuns).toHaveLength(1)
          expect(actionable.state).toBe("create_worktree")

          const blocked = byIssue.get(502)!
          expect(blocked.mergeMode).toBe("always")
          expect(blocked.waitingForBlockers).toBe(true)
          expect(blocked.holdsWorkerSlot).toBe(false)
          expect(blocked.stepRuns).toHaveLength(0)
          expect(blocked.waitingSince).toBeNull()

          const closedItems = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "503",
          )
          expect(closedItems).toHaveLength(0)

          const parentItems = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "500",
          )
          expect(parentItems).toHaveLength(0)
        }),
      ))

    it("places excess unblocked children in Waiting for Worker Slot without rejecting", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const config = yield* db.getConfig
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 1,
          })
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-slot-parent.git",
            projectPath: "acme/widgets-slot-parent",
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 600,
            ...sampleIssueFields,
            title: "Slot parent",
            url: "https://github.com/acme/widgets/issues/600",
            hasChildren: true,
          })
          for (const number of [601, 602] as const) {
            yield* db.storeIssue({
              repositoryId: repository.id,
              issueNumber: number,
              ...sampleIssueFields,
              title: `Child ${number}`,
              url: `https://github.com/acme/widgets/issues/${number}`,
              parent: {
                issueNumber: 600,
                issueUrl: "https://github.com/acme/widgets/issues/600",
              },
              parentPosition: number - 601,
            })
          }

          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            "600",
          )
          expect(covered).toHaveLength(2)
          const admitted = covered.filter((item) => item.holdsWorkerSlot)
          const waiting = covered.filter((item) => !item.holdsWorkerSlot)
          expect(admitted).toHaveLength(1)
          expect(waiting).toHaveLength(1)
          expect(admitted[0]!.stepRuns).toHaveLength(1)
          expect(waiting[0]!.stepRuns).toHaveLength(0)
          expect(waiting[0]!.waitingSince).not.toBeNull()
          expect(waiting[0]!.waitingForBlockers).toBe(false)
          expect(covered.every((item) => item.mergeMode === "always")).toBe(
            true,
          )
        }),
      ))

    it("rolls back every child enrollment when a later enqueue fails", () => {
      let enqueueCalls = 0
      const failingEnqueueQueue = stubQueueService({
        enqueue: () => {
          enqueueCalls += 1
          if (enqueueCalls >= 2) {
            return Effect.fail(
              new EnqueueError({
                queue: WORK_ITEM_LIFECYCLE_QUEUE,
                message: "injected enqueue failure on second child",
              }),
            )
          }
          return Effect.succeed("qjob-01ARZ3NDEKTSV4RRFFQ69G5FAV" as JobId)
        },
      })

      const layer = WorkItemLifecycleLive.pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(SuccessfulStepsLive),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(
          Layer.succeed(QueueService, QueueService.of(failingEnqueueQueue)),
        ),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-rollback-parent.git",
            projectPath: "acme/widgets-rollback-parent",
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 700,
            ...sampleIssueFields,
            title: "Rollback parent",
            url: "https://github.com/acme/widgets/issues/700",
            hasChildren: true,
          })
          for (const number of [701, 702] as const) {
            yield* db.storeIssue({
              repositoryId: repository.id,
              issueNumber: number,
              ...sampleIssueFields,
              title: `Child ${number}`,
              url: `https://github.com/acme/widgets/issues/${number}`,
              parent: {
                issueNumber: 700,
                issueUrl: "https://github.com/acme/widgets/issues/700",
              },
              parentPosition: number - 701,
            })
          }

          const error = yield* Effect.flip(
            lifecycle.implementAllWithAutoMerge(repository.id, "700"),
          )
          expect(error).toBeInstanceOf(EnqueueError)
          expect(enqueueCalls).toBe(2)

          const repoItems = yield* lifecycle.listWorkItemsForRepository(
            repository.id,
          )
          expect(repoItems).toEqual([])
        }).pipe(Effect.provide(layer)),
      )
    })

    it("adopts unfinished children and enrolls later-added open children without duplication", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, parent, child } =
            yield* seedParentWithOneActionableChild

          // Ordinary unfinished Work Item created outside the parent command.
          const ordinary = yield* lifecycle.implementNow(
            repository.id,
            child.nativeId,
          )
          expect(ordinary.mergeMode).toBe("ordinary")
          const stepRunCount = ordinary.stepRuns.length
          const ordinaryState = ordinary.state
          const holdsSlot = ordinary.holdsWorkerSlot

          const first = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )
          expect(first).toHaveLength(1)
          expect(first[0]!.id).toBe(ordinary.id)
          expect(first[0]!.mergeMode).toBe("always")
          expect(first[0]!.state).toBe(ordinaryState)
          expect(first[0]!.holdsWorkerSlot).toBe(holdsSlot)
          expect(first[0]!.stepRuns).toHaveLength(stepRunCount)

          // Child added after the first accepted snapshot is not yet enrolled.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 102,
            ...sampleIssueFields,
            title: "Later sibling",
            url: "https://github.com/acme/widgets/issues/102",
            parent: {
              issueNumber: 100,
              issueUrl: "https://github.com/acme/widgets/issues/100",
            },
            parentPosition: 1,
          })

          const second = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )
          expect(second).toHaveLength(2)
          const byIssue = new Map(
            second.map((item) => [item.issueNumber, item]),
          )
          const adopted = byIssue.get(child.issueNumber)!
          expect(adopted.id).toBe(ordinary.id)
          expect(adopted.mergeMode).toBe("always")
          expect(adopted.state).toBe(ordinaryState)
          expect(adopted.stepRuns).toHaveLength(stepRunCount)

          const later = byIssue.get(102)!
          expect(later.mergeMode).toBe("always")
          expect(later.id).not.toBe(ordinary.id)

          // No duplicate unfinished Work Item for the original child.
          const originalList = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            child.nativeId,
          )
          expect(originalList).toHaveLength(1)
        }),
      ))

    it("preserves identity, progress, Session, worktree, and PR when adopting", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, parent, child } =
            yield* seedParentWithOneActionableChild

          const ordinary = yield* lifecycle.implementNow(
            repository.id,
            child.nativeId,
          )
          yield* sql.unsafe(
            `UPDATE work_item
             SET state = 'implement',
                 session_id = 'ses_adopt_preserve',
                 worktree_path = '/tmp/worktrees/adopt-preserve',
                 pull_request_number = 77,
                 starting_commit_oid = 'deadbeef'
             WHERE id = ?`,
            [ordinary.id],
          )

          const before = yield* lifecycle.getWorkItem(ordinary.id)
          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )

          expect(covered).toHaveLength(1)
          const adopted = covered[0]!
          expect(adopted.id).toBe(before.id)
          expect(adopted.mergeMode).toBe("always")
          expect(adopted.state).toBe("implement")
          expect(adopted.sessionId).toBe("ses_adopt_preserve")
          expect(adopted.worktreePath).toBe("/tmp/worktrees/adopt-preserve")
          expect(adopted.pullRequestNumber).toBe(77)
          expect(adopted.startingCommitOid).toBe("deadbeef")
          expect(adopted.holdsWorkerSlot).toBe(before.holdsWorkerSlot)
          expect(adopted.stepRuns.map((run) => run.id)).toEqual(
            before.stepRuns.map((run) => run.id),
          )
        }),
      ))

    it("leaves merge-related Needs Human stopped when setting Merge Mode Always", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, parent, child } =
            yield* seedParentWithOneActionableChild

          const ordinary = yield* lifecycle.implementNow(
            repository.id,
            child.nativeId,
          )
          // Simulate a merge-related Needs Human handoff with ordinary mode.
          yield* sql.unsafe(
            `UPDATE work_item
             SET state = 'needs_human',
                 merge_mode = 'ordinary',
                 pull_request_number = 88,
                 failure_code = 'needs_human',
                 failure_message = 'Human merge required',
                 holds_worker_slot = 0,
                 waiting_since = NULL
             WHERE id = ?`,
            [ordinary.id],
          )
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'succeeded',
                 step = 'decide_pr_merge',
                 finished_at = ?
             WHERE work_item_id = ?`,
            [Date.now(), ordinary.id],
          )

          const before = yield* lifecycle.getWorkItem(ordinary.id)
          expect(before.state).toBe("needs_human")
          expect(before.mergeMode).toBe("ordinary")

          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )

          expect(covered).toHaveLength(1)
          const adopted = covered[0]!
          expect(adopted.id).toBe(ordinary.id)
          expect(adopted.mergeMode).toBe("always")
          expect(adopted.state).toBe("needs_human")
          expect(adopted.failureCode).toBe("needs_human")
          expect(adopted.failureMessage).toBe("Human merge required")
          expect(adopted.pullRequestNumber).toBe(88)
          expect(adopted.holdsWorkerSlot).toBe(false)
          // No Merge PR (or other) Step Run enqueued by the adopt path.
          expect(adopted.stepRuns.every((run) => run.status !== "queued")).toBe(
            true,
          )
          expect(adopted.stepRuns.some((run) => run.step === "merge_pr")).toBe(
            false,
          )
        }),
      ))

    it("rolls back Merge Mode changes when a later create enqueue fails", () => {
      let enqueueCalls = 0
      const failingEnqueueQueue = stubQueueService({
        enqueue: () => {
          enqueueCalls += 1
          return Effect.fail(
            new EnqueueError({
              queue: WORK_ITEM_LIFECYCLE_QUEUE,
              message: "injected enqueue failure on new child",
            }),
          )
        },
      })

      const layer = WorkItemLifecycleLive.pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(SuccessfulStepsLive),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(
          Layer.succeed(QueueService, QueueService.of(failingEnqueueQueue)),
        ),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-mixed-rollback.git",
            projectPath: "acme/widgets-mixed-rollback",
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 800,
            ...sampleIssueFields,
            title: "Mixed rollback parent",
            url: "https://github.com/acme/widgets/issues/800",
            hasChildren: true,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 801,
            ...sampleIssueFields,
            title: "Existing child",
            url: "https://github.com/acme/widgets/issues/801",
            parent: {
              issueNumber: 800,
              issueUrl: "https://github.com/acme/widgets/issues/800",
            },
            parentPosition: 0,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 802,
            ...sampleIssueFields,
            title: "New child",
            url: "https://github.com/acme/widgets/issues/802",
            parent: {
              issueNumber: 800,
              issueUrl: "https://github.com/acme/widgets/issues/800",
            },
            parentPosition: 1,
          })

          // Existing ordinary unfinished Work Item (adopt target).
          // implementNow enqueues; use direct insert to avoid the failing queue.
          const sql = yield* SqlClient.SqlClient
          const existingId = "wi-01ARZ3NDEKTSV4RRFFQ69G5FAV"
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, agent_backend,
               issue_title, state, state_ready_at, paused,
               waiting_since, waiting_for_blockers, merge_mode, holds_worker_slot,
               pause_before_step, worktree_path, session_id, failure_code,
               failure_message, created_at, updated_at
             ) VALUES (?, ?, ?, 'opencode', ?, 'create_worktree', ?, 0, NULL, 0, 'ordinary', 0, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
            [existingId, repository.id, 801, "Existing child", now, now, now],
          )

          const error = yield* Effect.flip(
            lifecycle.implementAllWithAutoMerge(repository.id, "800"),
          )
          expect(error).toBeInstanceOf(EnqueueError)
          expect(enqueueCalls).toBe(1)

          const existing = yield* lifecycle.getWorkItem(existingId)
          expect(existing.mergeMode).toBe("ordinary")
          expect(existing.state).toBe("create_worktree")

          const newChildItems = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "802",
          )
          expect(newChildItems).toEqual([])
        }).pipe(Effect.provide(layer)),
      )
    })

    it("maps concurrent parent and child Implement Now to all-or-nothing without duplicates", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-concurrent-parent.git",
            projectPath: "acme/widgets-concurrent-parent",
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 900,
            ...sampleIssueFields,
            title: "Concurrent parent",
            url: "https://github.com/acme/widgets/issues/900",
            hasChildren: true,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 901,
            ...sampleIssueFields,
            title: "Child A",
            url: "https://github.com/acme/widgets/issues/901",
            parent: {
              issueNumber: 900,
              issueUrl: "https://github.com/acme/widgets/issues/900",
            },
            parentPosition: 0,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 902,
            ...sampleIssueFields,
            title: "Child B",
            url: "https://github.com/acme/widgets/issues/902",
            parent: {
              issueNumber: 900,
              issueUrl: "https://github.com/acme/widgets/issues/900",
            },
            parentPosition: 1,
          })

          // Child-level Implement Now wins first for A.
          const childA = yield* lifecycle.implementNow(repository.id, "901")
          expect(childA.mergeMode).toBe("ordinary")

          // Parent command adopts A and creates B.
          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            "900",
          )
          expect(covered).toHaveLength(2)
          const byIssue = new Map(
            covered.map((item) => [item.issueNumber, item]),
          )
          expect(byIssue.get(901)!.id).toBe(childA.id)
          expect(byIssue.get(901)!.mergeMode).toBe("always")
          expect(byIssue.get(902)!.mergeMode).toBe("always")

          // Second Implement Now on A is rejected (one unfinished invariant).
          const conflict = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "901"),
          )
          expect(conflict).toBeInstanceOf(UnfinishedWorkItemExistsError)

          const listA = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "901",
          )
          expect(listA).toHaveLength(1)
          const listB = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "902",
          )
          expect(listB).toHaveLength(1)

          // Idempotent re-run: no new Work Items or Step Runs.
          const stepRunsBBefore = listB[0]!.stepRuns.length
          const again = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            "900",
          )
          expect(again).toHaveLength(2)
          expect(new Set(again.map((item) => item.id))).toEqual(
            new Set(covered.map((item) => item.id)),
          )
          const listBAfter = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            "902",
          )
          expect(listBAfter[0]!.stepRuns).toHaveLength(stepRunsBBefore)
        }),
      ))

    it("creates a new Work Item after terminal history without erasing it", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, parent, child } =
            yield* seedParentWithOneActionableChild

          const first = yield* lifecycle.implementNow(
            repository.id,
            child.nativeId,
          )
          yield* lifecycle.abandon(first.id)
          expect(first.mergeMode).toBe("ordinary")

          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )
          expect(covered).toHaveLength(1)
          expect(covered[0]!.id).not.toBe(first.id)
          expect(covered[0]!.mergeMode).toBe("always")

          const history = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            child.nativeId,
          )
          expect(history).toHaveLength(2)
          expect(history[0]!.id).toBe(first.id)
          expect(history[0]!.state).toBe("abandoned")
          expect(history[1]!.id).toBe(covered[0]!.id)
        }),
      ))

    it("persists Merge Mode Always across a harness restart", async () => {
      const dir = await mkdtemp(join(tmpdir(), "rfa-merge-mode-"))
      const dbPath = join(dir, "restart.db")
      try {
        const createLayer = makeRestartTestLayer(successfulSteps, dbPath)
        const workItemId = await Effect.runPromise(
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            const { repository, parent } =
              yield* seedParentWithOneActionableChild
            const covered = yield* lifecycle.implementAllWithAutoMerge(
              repository.id,
              parent.nativeId,
            )
            return covered[0]!.id
          }).pipe(Effect.provide(createLayer)),
        )

        const reloaded = await Effect.runPromise(
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            return yield* lifecycle.getWorkItem(workItemId)
          }).pipe(
            Effect.provide(makeRestartTestLayer(successfulSteps, dbPath)),
          ),
        )
        expect(reloaded.mergeMode).toBe("always")
        expect(reloaded.id).toBe(workItemId)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    for (const mergePolicy of ["off", "classify", "always"] as const) {
      it(`skips Decide PR Merge for Always when Repository Merge Policy is ${mergePolicy}`, () => {
        let decideCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          decidePrMerge: () => {
            decideCalls += 1
            return Effect.succeed({ _tag: "clanker_merge" })
          },
        }

        return runWithSteps(
          steps,
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            const db = yield* DbService
            const queue = yield* QueueService
            const { repository, parent } =
              yield* seedParentWithOneActionableChild
            yield* db.updateRepositorySettings({
              repositoryId: repository.id,
              paused: true,
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy,
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            })

            const covered = yield* lifecycle.implementAllWithAutoMerge(
              repository.id,
              parent.nativeId,
            )
            const workItemId = covered[0]!.id

            const claimAndRunPending = Effect.gen(function* () {
              const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
              expect(Option.isSome(claimed)).toBe(true)
              if (Option.isNone(claimed)) {
                return yield* Effect.die("expected a queued lifecycle job")
              }
              return yield* lifecycle.runStep(
                (claimed.value.payload as { stepRunId: string }).stepRunId,
              )
            })
            const makeQueuedJobsAvailable = Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
            })

            // create…create_pr (8 steps)
            for (let index = 0; index < 8; index += 1) {
              yield* makeQueuedJobsAvailable
              const result = yield* claimAndRunPending
              expect(result._tag).toBe("processed")
            }
            yield* forgetCreatePrDraftProvenance(workItemId)

            // Watch settles past Check-Start Deadline → Merge PR (not Decide).
            yield* makeQueuedJobsAvailable
            const afterWatch = yield* claimAndRunPending
            expect(afterWatch._tag).toBe("processed")
            if (afterWatch._tag === "processed") {
              expect(afterWatch.workItem.state).toBe("merge_pr")
            }

            yield* makeQueuedJobsAvailable
            const afterMerge = yield* claimAndRunPending
            expect(afterMerge._tag).toBe("processed")
            if (afterMerge._tag === "processed") {
              expect(afterMerge.workItem.state).toBe("local_cleanup")
            }

            expect(decideCalls).toBe(0)
            const final = yield* lifecycle.getWorkItem(workItemId)
            expect(
              final.stepRuns.some((run) => run.step === "decide_pr_merge"),
            ).toBe(false)
            expect(final.stepRuns.some((run) => run.step === "merge_pr")).toBe(
              true,
            )
          }),
        )
      })
    }

    it("keeps No-Change Outcome Close Issue path for Always Work Items", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        assessChanges: () =>
          Effect.succeed({
            _tag: "no_change" as const,
            completionSummary: "Findings only.",
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, parent } = yield* seedParentWithOneActionableChild
          const covered = yield* lifecycle.implementAllWithAutoMerge(
            repository.id,
            parent.nativeId,
          )
          const workItemId = covered[0]!.id

          const claimAndRunPending = Effect.gen(function* () {
            yield* SqlClient.SqlClient.pipe(
              Effect.flatMap((sql) =>
                sql.unsafe(`UPDATE job_queue SET available_at = 0`),
              ),
            )
            const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
            expect(Option.isSome(claimed)).toBe(true)
            if (Option.isNone(claimed)) {
              return yield* Effect.die("expected a queued lifecycle job")
            }
            return yield* lifecycle.runStep(
              (claimed.value.payload as { stepRunId: string }).stepRunId,
            )
          })

          // create_worktree, install, implement, assess → close_issue
          for (let index = 0; index < 4; index += 1) {
            const result = yield* claimAndRunPending
            expect(result._tag).toBe("processed")
          }
          const afterAssess = yield* lifecycle.getWorkItem(workItemId)
          expect(afterAssess.state).toBe("close_issue")
          expect(afterAssess.mergeMode).toBe("always")
          expect(
            afterAssess.stepRuns.some((run) => run.step === "merge_pr"),
          ).toBe(false)
          expect(
            afterAssess.stepRuns.some((run) => run.step === "decide_pr_merge"),
          ).toBe(false)
        }),
      )
    })
  })

  describe("getWorkItem and listWorkItemsForIssue", () => {
    it("retrieves a Work Item with its initial Step Run", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const retrieved = yield* lifecycle.getWorkItem(created.id)

          expect(retrieved.id).toBe(created.id)
          expect(retrieved.stepRuns).toHaveLength(1)
          expect(retrieved.stepRuns[0]!.id).toBe(created.stepRuns[0]!.id)
        }),
      ))

    it("lists Work Items for an Issue in creation order", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const first = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* lifecycle.abandon(first.id)
          yield* Effect.sleep("2 millis")

          const second = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )

          expect(listed.map((item) => item.id)).toEqual([first.id, second.id])
          expect(listed[0]!.state).toBe("abandoned")
          expect(listed[1]!.state).toBe("create_worktree")
          expect(listed[1]!.stepRuns).toHaveLength(1)
        }),
      ))

    it("rejects getWorkItem for an unknown id", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const error = yield* Effect.flip(
            lifecycle.getWorkItem("wi-01ARZ3NDEKTSV4RRFFQ69G5FAV"),
          )
          expect(error).toBeInstanceOf(WorkItemNotFoundError)
        }),
      ))

    it("lists Complete, Failed, and Abandoned attempts in creation order", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const claimAndRun = Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
            const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
            expect(Option.isSome(job)).toBe(true)
            if (Option.isNone(job)) {
              return yield* Effect.die("expected job")
            }
            return yield* lifecycle.runStep(
              (job.value.payload as { stepRunId: string }).stepRunId,
            )
          })

          const complete = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          for (let i = 0; i < 8; i++) {
            yield* claimAndRun
          }
          yield* forgetCreatePrDraftProvenance(complete.id)
          for (let i = 0; i < 4; i++) {
            yield* claimAndRun
          }
          expect((yield* lifecycle.getWorkItem(complete.id)).state).toBe(
            "complete",
          )

          const failed = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* db.deleteIssue(repository.id, issue.issueNumber)
          const failJob = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          if (Option.isNone(failJob)) {
            return yield* Effect.die("expected job")
          }
          yield* lifecycle.runStep(
            (failJob.value.payload as { stepRunId: string }).stepRunId,
          )
          expect((yield* lifecycle.getWorkItem(failed.id)).state).toBe("failed")

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
          })

          const abandonedQueued = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* lifecycle.abandon(abandonedQueued.id)

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(listed.map((item) => item.state)).toEqual([
            "complete",
            "failed",
            "abandoned",
          ])
          expect(listed.map((item) => item.id)).toEqual([
            complete.id,
            failed.id,
            abandonedQueued.id,
          ])
        }),
      ))

    it("allows Implement Now after terminal Complete and Failed attempts", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const first = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          for (let i = 0; i < 8; i++) {
            const sql = yield* SqlClient.SqlClient
            yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
            const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
            expect(Option.isSome(job)).toBe(true)
            if (Option.isNone(job)) {
              return yield* Effect.die("expected job")
            }
            yield* lifecycle.runStep(
              (job.value.payload as { stepRunId: string }).stepRunId,
            )
          }
          yield* forgetCreatePrDraftProvenance(first.id)
          for (let i = 0; i < 4; i++) {
            const sql = yield* SqlClient.SqlClient
            yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
            const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
            expect(Option.isSome(job)).toBe(true)
            if (Option.isNone(job)) {
              return yield* Effect.die("expected job")
            }
            yield* lifecycle.runStep(
              (job.value.payload as { stepRunId: string }).stepRunId,
            )
          }
          expect((yield* lifecycle.getWorkItem(first.id)).state).toBe(
            "complete",
          )

          const second = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(second.id).not.toBe(first.id)
          expect(second.state).toBe("create_worktree")

          const unfinishedBlocks = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )
          expect(unfinishedBlocks).toBeInstanceOf(UnfinishedWorkItemExistsError)
        }),
      ))

    it("derives queue wait, execution duration, and state residence from timestamps", () =>
      runWithTestClock(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          yield* TestClock.setTime(1_000)
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* TestClock.setTime(4_000)
          const queuedOnly = yield* lifecycle.getWorkItem(created.id)
          expect(queuedOnly.stepRuns[0]!.queueWaitMs).toBe(3_000)
          expect(queuedOnly.stepRuns[0]!.executionDurationMs).toBeNull()
          expect(queuedOnly.stateResidenceMs).toBe(3_000)

          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(job)).toBe(true)
          if (Option.isNone(job)) {
            return yield* Effect.die("expected job")
          }

          yield* TestClock.setTime(6_000)
          const afterSuccess = yield* lifecycle.runStep(
            (job.value.payload as { stepRunId: string }).stepRunId,
          )
          expect(afterSuccess._tag).toBe("processed")
          if (afterSuccess._tag !== "processed") {
            return
          }

          const createRun = afterSuccess.workItem.stepRuns[0]!
          expect(createRun.status).toBe("succeeded")
          expect(createRun.queueWaitMs).toBe(5_000)
          expect(createRun.executionDurationMs).toBe(0)

          const installQueued = afterSuccess.workItem.stepRuns[1]!
          expect(installQueued.status).toBe("queued")
          expect(installQueued.queueWaitMs).toBe(0)
          expect(afterSuccess.workItem.stateResidenceMs).toBe(0)

          yield* TestClock.setTime(9_000)
          const afterAbandon = yield* lifecycle.abandon(created.id)
          const cancelled = afterAbandon.stepRuns.find(
            (run) => run.status === "cancelled",
          )!
          expect(cancelled.queueWaitMs).toBe(3_000)
          expect(cancelled.executionDurationMs).toBeNull()
          expect(afterAbandon.stateResidenceMs).toBe(0)
        }),
      ))

    it("derives timings across retries, interruption, and currently running work", async () => {
      const failingSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "first attempt" }),
          ),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const queue = yield* QueueService
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue

              yield* TestClock.setTime(10_000)
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              yield* TestClock.setTime(12_000)
              const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
              if (Option.isNone(job)) {
                return yield* Effect.die("expected job")
              }
              yield* lifecycle.runStep(
                (job.value.payload as { stepRunId: string }).stepRunId,
              )

              const afterFail = yield* lifecycle.getWorkItem(created.id)
              expect(afterFail.stepRuns[0]!.status).toBe("failed")
              expect(afterFail.stepRuns[0]!.queueWaitMs).toBe(2_000)
              expect(afterFail.stepRuns[0]!.executionDurationMs).toBe(0)

              yield* TestClock.setTime(15_000)
              const retried = yield* lifecycle.retry(created.id)
              expect(retried.stepRuns).toHaveLength(2)
              expect(retried.stepRuns[1]!.status).toBe("queued")
              expect(retried.stepRuns[1]!.queueWaitMs).toBe(0)

              yield* TestClock.setTime(18_000)
              const afterQueueWait = yield* lifecycle.getWorkItem(created.id)
              expect(afterQueueWait.stepRuns[1]!.queueWaitMs).toBe(3_000)

              yield* sql.unsafe(
                `UPDATE step_run
                 SET status = 'interrupted',
                     started_at = ?,
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = 'worker lost',
                     updated_at = ?
                 WHERE id = ?`,
                [
                  16_000,
                  17_000,
                  STEP_RUN_REASON.interrupted,
                  17_000,
                  afterQueueWait.stepRuns[1]!.id,
                ],
              )
              if (afterQueueWait.stepRuns[1]!.queueJobId) {
                yield* queue
                  .acknowledge(afterQueueWait.stepRuns[1]!.queueJobId)
                  .pipe(Effect.catch(() => Effect.void))
              }

              const interrupted = yield* lifecycle.getWorkItem(created.id)
              expect(interrupted.stepRuns[1]!.queueWaitMs).toBe(1_000)
              expect(interrupted.stepRuns[1]!.executionDurationMs).toBe(1_000)

              yield* TestClock.setTime(20_000)
              const third = yield* lifecycle.retry(created.id)
              yield* sql.unsafe(
                `UPDATE step_run
                 SET status = 'running', started_at = ?, updated_at = ?
                 WHERE id = ?`,
                [21_000, 21_000, third.stepRuns[2]!.id],
              )
              yield* TestClock.setTime(24_000)
              const running = yield* lifecycle.getWorkItem(created.id)
              expect(running.stepRuns[2]!.queueWaitMs).toBe(1_000)
              expect(running.stepRuns[2]!.executionDurationMs).toBe(3_000)
              expect(running.stateResidenceMs).toBe(14_000)
            }),
            makeTestLayer(failingSteps).pipe(
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        ),
      )
    })
  })

  describe("queue requirements", () => {
    it("rejects construction when QueueService is not transactional", async () => {
      const nonTransactionalQueue = stubQueueService({
        queueInTransaction: false,
      })

      const NonTransactionalQueueLive = Layer.succeed(
        QueueService,
        QueueService.of(nonTransactionalQueue),
      )

      const layer = WorkItemLifecycleLive.pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(SuccessfulStepsLive),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(NonTransactionalQueueLive),
        Layer.provideMerge(DatabaseTest),
      )

      const result = await Effect.runPromiseExit(
        Effect.gen(function* () {
          yield* WorkItemLifecycle
        }).pipe(Effect.provide(layer)),
      )

      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") {
        const failure = Cause.findErrorOption(result.cause)
        expect(Option.isSome(failure)).toBe(true)
        if (Option.isSome(failure)) {
          expect(failure.value).toBeInstanceOf(NonTransactionalQueueError)
        }
      }
    })
  })

  describe("runStep", () => {
    const claimAndRunPending = Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const queue = yield* QueueService
      const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
      expect(Option.isSome(claimed)).toBe(true)
      if (Option.isNone(claimed)) {
        return yield* Effect.die("expected a queued lifecycle job")
      }
      const payload = claimed.value.payload as { stepRunId: string }
      const result = yield* lifecycle.runStep(payload.stepRunId)
      return result
    })

    const makeQueuedJobsAvailable = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
    })

    /** Run steps through Create PR, then clear draft provenance for already-ready snapshots. */
    const driveThroughCreatePrAlreadyReady = (workItemId: string) =>
      Effect.gen(function* () {
        for (let index = 0; index < 8; index += 1) {
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
        }
        yield* forgetCreatePrDraftProvenance(workItemId)
      })

    const setRepositoryMergePolicy = (
      repository: {
        readonly id: string
        readonly paused: boolean
        readonly defaultModel: string | null
        readonly defaultThinkingLevel: string | null
        readonly reviewModel: string | null
        readonly reviewThinkingLevel: string | null
        readonly includeAllIssueAuthors: boolean
        readonly waitForReadyForReviewChecks: boolean
      },
      mergePolicy: "off" | "classify" | "always",
      options?: { readonly waitForReadyForReviewChecks?: boolean },
    ) =>
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.updateRepositorySettings({
          repositoryId: repository.id,
          paused: repository.paused,
          defaultModel: repository.defaultModel,
          defaultThinkingLevel: repository.defaultThinkingLevel,
          reviewModel: repository.reviewModel,
          reviewThinkingLevel: repository.reviewThinkingLevel,
          mergePolicy,
          includeAllIssueAuthors: repository.includeAllIssueAuthors,
          waitForReadyForReviewChecks:
            options?.waitForReadyForReviewChecks ??
            repository.waitForReadyForReviewChecks,
        })
      })

    const enableRepositoryAutoMerge = (
      repository: Parameters<typeof setRepositoryMergePolicy>[0],
      options?: { readonly waitForReadyForReviewChecks?: boolean },
    ) => setRepositoryMergePolicy(repository, "classify", options)

    const setWorkItemAutoMergeOverride = (
      workItemId: string,
      value: boolean | null,
    ) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          `UPDATE work_item SET auto_merge_override = ? WHERE id = ?`,
          [value === null ? null : value ? 1 : 0, workItemId],
        )
      })

    const setWorkItemMergeModeAlways = (workItemId: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          `UPDATE work_item SET merge_mode = 'always' WHERE id = ?`,
          [workItemId],
        )
      })

    it("drives the complete happy path to Complete with typed outputs", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(created.state).toBe("create_worktree")
          expect(created.stepRuns).toHaveLength(1)

          const afterCreate = yield* claimAndRunPending
          expect(afterCreate._tag).toBe("processed")
          if (afterCreate._tag === "processed") {
            expect(afterCreate.workItem.state).toBe("install_dependencies")
            expect(afterCreate.workItem.worktreePath).toBe(
              "/tmp/worktrees/acme-widgets-42",
            )
            expect(afterCreate.workItem.startingCommitOid).toBe("abc123")
            expect(afterCreate.workItem.sessionId).toBeNull()
            expect(
              afterCreate.workItem.stepRuns.map((run) => run.status),
            ).toEqual(["succeeded", "queued"])
            expect(afterCreate.workItem.stepRuns[0]!.step).toBe(
              "create_worktree",
            )
            expect(afterCreate.workItem.stepRuns[1]!.step).toBe(
              "install_dependencies",
            )
          }

          const afterInstall = yield* claimAndRunPending
          expect(afterInstall._tag).toBe("processed")
          if (afterInstall._tag === "processed") {
            expect(afterInstall.workItem.state).toBe("implement")
            expect(afterInstall.workItem.worktreePath).toBe(
              "/tmp/worktrees/acme-widgets-42",
            )
          }

          const afterImplement = yield* claimAndRunPending
          expect(afterImplement._tag).toBe("processed")
          if (afterImplement._tag === "processed") {
            expect(afterImplement.workItem.state).toBe("assess_changes")
            expect(afterImplement.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
            expect(afterImplement.workItem.startingCommitOid).toBe("abc123")
          }

          const afterAssess = yield* claimAndRunPending
          expect(afterAssess._tag).toBe("processed")
          if (afterAssess._tag === "processed") {
            expect(afterAssess.workItem.state).toBe("pre_commit")
            expect(afterAssess.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
            expect(afterAssess.workItem.startingCommitOid).toBe("abc123")
          }

          const afterPreCommit = yield* claimAndRunPending
          expect(afterPreCommit._tag).toBe("processed")
          if (afterPreCommit._tag === "processed") {
            expect(afterPreCommit.workItem.state).toBe("review")
            expect(afterPreCommit.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
          }

          const afterReview = yield* claimAndRunPending
          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("commit")
            expect(afterReview.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
          }

          const afterCommit = yield* claimAndRunPending
          expect(afterCommit._tag).toBe("processed")
          if (afterCommit._tag === "processed") {
            expect(afterCommit.workItem.state).toBe("create_pr")
            expect(afterCommit.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
          }

          const afterCreatePr = yield* claimAndRunPending
          expect(afterCreatePr._tag).toBe("processed")
          if (afterCreatePr._tag === "processed") {
            expect(afterCreatePr.workItem.state).toBe("watch_pr_status_checks")
            expect(afterCreatePr.workItem.pullRequestNumber).toBe(101)
            const db = yield* DbService
            expect(yield* db.listWorkItemPullRequests(repository.id)).toEqual([
              {
                issueNumber: issue.issueNumber,
                pullRequestNumber: 101,
              },
            ])
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          // Already-ready settled PR past its Check-Start Deadline advances to Decide.
          const afterChecks = yield* claimAndRunPending
          expect(afterChecks._tag).toBe("processed")
          if (afterChecks._tag === "processed") {
            expect(afterChecks.workItem.state).toBe("decide_pr_merge")
          }

          const afterDecide = yield* claimAndRunPending
          expect(afterDecide._tag).toBe("processed")
          if (afterDecide._tag === "processed") {
            expect(afterDecide.workItem.state).toBe("merge_pr")
          }

          const afterMerge = yield* claimAndRunPending
          expect(afterMerge._tag).toBe("processed")
          if (afterMerge._tag === "processed") {
            expect(afterMerge.workItem.state).toBe("local_cleanup")
            expect(afterMerge.workItem.worktreePath).toBe(
              "/tmp/worktrees/acme-widgets-42",
            )
          }

          const afterCleanup = yield* claimAndRunPending
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.state).toBe("complete")
            expect(afterCleanup.workItem.worktreePath).toBeNull()
            expect(afterCleanup.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
            expect(afterCleanup.workItem.pullRequestNumber).toBe(101)
            expect(afterCleanup.workItem.failureCode).toBeNull()
            expect(
              afterCleanup.workItem.stepRuns.map((run) => [
                run.step,
                run.status,
              ]),
            ).toEqual([
              ["create_worktree", "succeeded"],
              ["install_dependencies", "succeeded"],
              ["implement", "succeeded"],
              ["assess_changes", "succeeded"],
              ["pre_commit", "succeeded"],
              ["review", "succeeded"],
              ["commit", "succeeded"],
              ["create_pr", "succeeded"],
              ["watch_pr_status_checks", "succeeded"],
              ["decide_pr_merge", "succeeded"],
              ["merge_pr", "succeeded"],
              ["local_cleanup", "succeeded"],
            ])
          }

          const queue = yield* QueueService
          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("complete")
          expect(final.stepRuns).toHaveLength(12)
        }),
      ))

    it("allows three merge revalidations, replays Decide, preserves checks, and hands off the fourth", () => {
      let decideCalls = 0
      let mergeCalls = 0
      let conflictReturned = false
      let resolveCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => {
          if (mergeCalls === 1 && !conflictReturned) {
            conflictReturned = true
            return Effect.succeed({
              _tag: "conflict",
              retiredCheckIds: [],
              ...settledTiming,
            })
          }
          return Effect.succeed(watchResult("succeeded"))
        },
        resolvePrMergeConflict: () => {
          resolveCalls += 1
          return Effect.succeed({ _tag: "processed" })
        },
        decidePrMerge: () => {
          decideCalls += 1
          return Effect.succeed({ _tag: "clanker_merge" })
        },
        mergePr: () => {
          mergeCalls += 1
          return Effect.succeed({
            _tag: "revalidation",
            reason: "head_changed",
            message: "Pull request head changed while merging",
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* sql.unsafe(
            `INSERT INTO pr_status_check
               (id, work_item_id, external_id, name, outcome, handled_at, observed_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'green', ?, ?, ?, ?)`,
            [
              "psc-preserved",
              created.id,
              "actions-job:123",
              "test",
              1,
              1,
              1,
              1,
            ],
          )

          // create…create_pr (8) + watch→decide + decide→merge = 10 runs to merge_pr.
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 2; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          for (let attempt = 1; attempt <= 4; attempt += 1) {
            yield* makeQueuedJobsAvailable
            const mergeResult = yield* claimAndRunPending
            expect(mergeResult._tag).toBe("processed")
            if (mergeResult._tag !== "processed") continue
            expect(mergeResult.workItem.state).toBe(
              attempt <= 3 ? "watch_pr_status_checks" : "needs_human",
            )
            if (attempt <= 3) {
              for (let replayStep = 0; replayStep < 6; replayStep += 1) {
                if (
                  (yield* lifecycle.getWorkItem(created.id)).state ===
                  "merge_pr"
                ) {
                  break
                }
                yield* makeQueuedJobsAvailable
                yield* claimAndRunPending
              }
              expect((yield* lifecycle.getWorkItem(created.id)).state).toBe(
                "merge_pr",
              )
            }
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          expect(final.failureMessage).toContain("four changed merge attempts")
          expect(decideCalls).toBe(4)
          expect(resolveCalls).toBe(1)
          expect(
            final.stepRuns.filter(
              (run) =>
                run.step === "merge_pr" &&
                run.reasonCode === STEP_RUN_REASON.mergeRevalidation,
            ),
          ).toHaveLength(4)
          const checks = (yield* sql.unsafe(
            `SELECT handled_at FROM pr_status_check
             WHERE work_item_id = ? AND external_id = ?`,
            [created.id, "actions-job:123"],
          )) as readonly { readonly handled_at: number | null }[]
          expect(checks).toEqual([{ handled_at: 1 }])
        }),
      )
    })

    it("enters merge-related Needs Human on an unchanged rejected merge", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        mergePr: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: "merge_rejected",
            message: "GitHub rejected the unchanged mergeable pull request",
          }),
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 3; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          expect(final.failureMessage).toContain("unchanged mergeable")
          expect(final.stepRuns.at(-1)).toMatchObject({
            step: "merge_pr",
            status: "succeeded",
          })
        }),
      )
    })

    it("keeps operational merge failures retryable", () => {
      let mergeCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        mergePr: () => {
          mergeCalls += 1
          return mergeCalls === 1
            ? Effect.fail(
                new LifecycleStepFailedError({ message: "GitHub unavailable" }),
              )
            : Effect.succeed({ _tag: "merged" })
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 3; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const failed = yield* lifecycle.getWorkItem(created.id)
          expect(failed.state).toBe("merge_pr")
          expect(failed.stepRuns.at(-1)?.status).toBe("failed")

          yield* lifecycle.retry(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
          const retried = yield* lifecycle.getWorkItem(created.id)
          expect(retried.state).toBe("local_cleanup")
          expect(
            retried.stepRuns.filter((run) => run.step === "merge_pr").at(-1)
              ?.status,
          ).toBe("succeeded")
        }),
      )
    })

    it("retains the worktree path when local cleanup fails and clears it after Retry", () => {
      let cleanupAttempts = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        localCleanup: () => {
          cleanupAttempts += 1
          return cleanupAttempts === 1
            ? Effect.fail(
                new LifecycleStepFailedError({ message: "worktree is locked" }),
              )
            : Effect.void
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 3; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const failedCleanup = yield* claimAndRunPending
          expect(failedCleanup._tag).toBe("processed")
          if (failedCleanup._tag === "processed") {
            expect(failedCleanup.workItem.state).toBe("local_cleanup")
            expect(failedCleanup.workItem.worktreePath).toBe(
              "/tmp/worktrees/acme-widgets-42",
            )
            expect(failedCleanup.workItem.stepRuns.at(-1)?.status).toBe(
              "failed",
            )
          }

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("local_cleanup")
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            state: "CLOSED",
          })
          const completed = yield* claimAndRunPending
          expect(completed._tag).toBe("processed")
          if (completed._tag === "processed") {
            expect(completed.workItem.state).toBe("complete")
            expect(completed.workItem.worktreePath).toBeNull()
          }
          expect(cleanupAttempts).toBe(2)
        }),
      )
    })

    it("keeps no_checks pending until the 90s Check-Start Deadline and caps the final poll delay", () => {
      const anchorInstant = 1_008_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "no_checks" as const,
            createdAt: new Date(anchorInstant),
            headSha: "fresh-head",
            headPushedAt: new Date(anchorInstant),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              // First Watch poll lands at 1_008_000 after eight 1s steps + 1s.
              yield* TestClock.setTime(anchorInstant)
              const earlyEmpty = yield* claimAndRunPending
              expect(earlyEmpty._tag).toBe("processed")
              if (earlyEmpty._tag === "processed") {
                expect(earlyEmpty.workItem.state).toBe("watch_pr_status_checks")
              }

              const firstDelay = (yield* sql.unsafe(
                `SELECT available_at, created_at FROM job_queue`,
              )) as readonly {
                readonly available_at: number
                readonly created_at: number
              }[]
              expect(firstDelay).toHaveLength(1)
              expect(
                firstDelay[0]!.available_at - firstDelay[0]!.created_at,
              ).toBe(30_000)

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_anchor_head_sha
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_anchor_head_sha: string | null
              }[]
              expect(anchors[0]?.check_start_anchor_head_sha).toBe("fresh-head")
              expect(anchors[0]?.check_start_anchor_at).toBe(anchorInstant)

              // Advance to 89_999 ms after the anchor — still before the deadline.
              yield* TestClock.setTime(anchorInstant + 89_999)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const atBoundary = yield* claimAndRunPending
              expect(atBoundary._tag).toBe("processed")
              if (atBoundary._tag === "processed") {
                expect(atBoundary.workItem.state).toBe("watch_pr_status_checks")
              }
              const finalDelay = (yield* sql.unsafe(
                `SELECT available_at, created_at FROM job_queue`,
              )) as readonly {
                readonly available_at: number
                readonly created_at: number
              }[]
              expect(finalDelay).toHaveLength(1)
              expect(
                finalDelay[0]!.available_at - finalDelay[0]!.created_at,
              ).toBe(1)

              // At exactly 90_000 ms after the anchor, settled ready may Decide.
              yield* TestClock.setTime(anchorInstant + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterDeadline = yield* claimAndRunPending
              expect(afterDeadline._tag).toBe("processed")
              if (afterDeadline._tag === "processed") {
                expect(afterDeadline.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    describe("autonomous merge status-check gate", () => {
      const noChecksWatch: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => Effect.succeed(watchResult("no_checks")),
        mergePr: () =>
          Effect.die("Merge PR must not run without successful checks"),
      }

      const expectedWatch: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => Effect.succeed(watchResult("expected")),
        mergePr: () => Effect.die("Merge PR must not run for EXPECTED checks"),
      }

      const runWatchToDeadline = (
        steps: LifecycleStepsShape,
        setup: (input: {
          readonly repository: Parameters<typeof enableRepositoryAutoMerge>[0]
          readonly createdId: string
        }) => Effect.Effect<void, unknown, TestRequirements>,
      ) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                yield* setup({ repository, createdId: created.id })
                yield* driveThroughCreatePrAlreadyReady(created.id)
                yield* TestClock.setTime(1_000_000 + CHECK_START_DEADLINE_MS)
                yield* makeQueuedJobsAvailable
                return {
                  lifecycle,
                  created,
                  afterWatch: yield* claimAndRunPending,
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )

      it("waits before the deadline then hands off no_checks under Repository Auto-merge", () => {
        const anchorInstant = 1_008_000
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "no_checks" as const,
              createdAt: new Date(anchorInstant),
              headSha: "fresh-head",
              headPushedAt: new Date(anchorInstant),
              isDraft: false,
            }),
          mergePr: () =>
            Effect.die("Merge PR must not run without successful checks"),
        }
        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* enableRepositoryAutoMerge(repository)
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                yield* driveThroughCreatePrAlreadyReady(created.id)

                yield* TestClock.setTime(anchorInstant)
                yield* makeQueuedJobsAvailable
                const early = yield* claimAndRunPending
                expect(early._tag).toBe("processed")
                if (early._tag === "processed") {
                  expect(early.workItem.state).toBe("watch_pr_status_checks")
                }

                yield* TestClock.setTime(
                  anchorInstant + CHECK_START_DEADLINE_MS,
                )
                yield* makeQueuedJobsAvailable
                const afterDeadline = yield* claimAndRunPending
                expect(afterDeadline._tag).toBe("processed")
                if (afterDeadline._tag === "processed") {
                  expect(afterDeadline.workItem.state).toBe("needs_human")
                  expect(afterDeadline.workItem.failureCode).toBe("needs_human")
                  expect(afterDeadline.workItem.failureMessage).toBe(
                    MISSING_SUCCESSFUL_CHECKS_REASON_NO_CHECKS,
                  )
                  expect(afterDeadline.workItem.stepRuns.at(-1)).toMatchObject({
                    step: "watch_pr_status_checks",
                    status: "succeeded",
                    reasonCode: STEP_RUN_REASON.missingSuccessfulChecks,
                  })
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("hands off GitHub EXPECTED under Repository Auto-merge at the deadline", async () => {
        const { afterWatch } = await runWatchToDeadline(
          expectedWatch,
          ({ repository }) => enableRepositoryAutoMerge(repository),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("needs_human")
          expect(afterWatch.workItem.failureMessage).toBe(
            MISSING_SUCCESSFUL_CHECKS_REASON_EXPECTED,
          )
          expect(afterWatch.workItem.stepRuns.at(-1)?.reasonCode).toBe(
            STEP_RUN_REASON.missingSuccessfulChecks,
          )
        }
      })

      it("preserves human-merge Decide routing when Auto-merge is disabled", async () => {
        const { afterWatch } = await runWatchToDeadline(
          noChecksWatch,
          () => Effect.void,
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("decide_pr_merge")
        }
      })

      it("honors a false Work Item Auto-merge override over Repository Auto-merge", async () => {
        const { afterWatch } = await runWatchToDeadline(
          noChecksWatch,
          ({ repository, createdId }) =>
            Effect.gen(function* () {
              yield* enableRepositoryAutoMerge(repository)
              yield* setWorkItemAutoMergeOverride(createdId, false)
            }),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("decide_pr_merge")
        }
      })

      it("honors a true Work Item Auto-merge override when Repository Auto-merge is off", async () => {
        const { afterWatch } = await runWatchToDeadline(
          noChecksWatch,
          ({ createdId }) => setWorkItemAutoMergeOverride(createdId, true),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("needs_human")
          expect(afterWatch.workItem.failureMessage).toBe(
            MISSING_SUCCESSFUL_CHECKS_REASON_NO_CHECKS,
          )
        }
      })

      it("advances Merge Mode always to Merge PR after the deadline with no_checks", async () => {
        let mergeCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("no_checks")),
          mergePr: () => {
            mergeCalls += 1
            return Effect.succeed({ _tag: "merged" as const })
          },
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ createdId }) => setWorkItemMergeModeAlways(createdId),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("merge_pr")
          expect(afterWatch.workItem.failureCode).toBeNull()
        }
        expect(mergeCalls).toBe(0)
      })

      it("advances an unpinned Work Item to Merge PR when live Repository Merge Policy is always", async () => {
        let mergeCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("no_checks")),
          decidePrMerge: () =>
            Effect.die("Decide PR Merge must not run for live always"),
          mergePr: () => {
            mergeCalls += 1
            return Effect.succeed({ _tag: "merged" as const })
          },
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ repository }) => setRepositoryMergePolicy(repository, "always"),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("merge_pr")
          expect(afterWatch.workItem.failureCode).toBeNull()
          expect(afterWatch.workItem.autoMergeOverride).toBeNull()
        }
        expect(mergeCalls).toBe(0)
      })

      it("flipping live classify to always changes the next Watch tick for unpinned work", () => {
        const anchorInstant = 1_008_000
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "no_checks" as const,
              createdAt: new Date(anchorInstant),
              headSha: "fresh-head",
              headPushedAt: new Date(anchorInstant),
              isDraft: false,
            }),
          decidePrMerge: () =>
            Effect.die("Decide PR Merge must not run after flip to always"),
          mergePr: () => Effect.die("Merge PR must not run in this tick"),
        }
        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* setRepositoryMergePolicy(repository, "classify")
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                expect(created.autoMergeOverride).toBeNull()
                yield* driveThroughCreatePrAlreadyReady(created.id)

                yield* TestClock.setTime(anchorInstant)
                yield* makeQueuedJobsAvailable
                const early = yield* claimAndRunPending
                expect(early._tag).toBe("processed")
                if (early._tag === "processed") {
                  expect(early.workItem.state).toBe("watch_pr_status_checks")
                }

                yield* setRepositoryMergePolicy(repository, "always")
                yield* TestClock.setTime(
                  anchorInstant + CHECK_START_DEADLINE_MS,
                )
                yield* makeQueuedJobsAvailable
                const afterDeadline = yield* claimAndRunPending
                expect(afterDeadline._tag).toBe("processed")
                if (afterDeadline._tag === "processed") {
                  expect(afterDeadline.workItem.state).toBe("merge_pr")
                  expect(afterDeadline.workItem.failureCode).toBeNull()
                  expect(afterDeadline.workItem.autoMergeOverride).toBeNull()
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("flipping live always to off requires a human for unpinned work", () => {
        const anchorInstant = 1_008_000
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "no_checks" as const,
              createdAt: new Date(anchorInstant),
              headSha: "fresh-head",
              headPushedAt: new Date(anchorInstant),
              isDraft: false,
            }),
          mergePr: () => Effect.die("Merge PR must not run after flip to off"),
        }
        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* setRepositoryMergePolicy(repository, "always")
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                expect(created.autoMergeOverride).toBeNull()
                yield* driveThroughCreatePrAlreadyReady(created.id)

                yield* setRepositoryMergePolicy(repository, "off")
                yield* TestClock.setTime(
                  anchorInstant + CHECK_START_DEADLINE_MS,
                )
                yield* makeQueuedJobsAvailable
                const afterDeadline = yield* claimAndRunPending
                expect(afterDeadline._tag).toBe("processed")
                if (afterDeadline._tag === "processed") {
                  expect(afterDeadline.workItem.state).toBe("decide_pr_merge")
                  expect(afterDeadline.workItem.autoMergeOverride).toBeNull()
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("pin off requires a human even when the live Repository Merge Policy is always", async () => {
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("no_checks")),
          mergePr: () =>
            Effect.die("Merge PR must not run for a pinned off Work Item"),
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ repository, createdId }) =>
            Effect.gen(function* () {
              yield* setWorkItemAutoMergeOverride(createdId, false)
              yield* setRepositoryMergePolicy(repository, "always")
            }),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("decide_pr_merge")
          expect(afterWatch.workItem.mergeMode).toBe("ordinary")
          expect(afterWatch.workItem.autoMergeOverride).toBe(false)
        }
      })

      it("pin classify runs Decide PR Merge even when the live Repository Merge Policy is always", async () => {
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("succeeded")),
          mergePr: () =>
            Effect.die("Merge PR must not run for a pinned classify Work Item"),
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ repository, createdId }) =>
            Effect.gen(function* () {
              yield* setWorkItemAutoMergeOverride(createdId, true)
              yield* setRepositoryMergePolicy(repository, "always")
            }),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("decide_pr_merge")
          expect(afterWatch.workItem.mergeMode).toBe("ordinary")
          expect(afterWatch.workItem.autoMergeOverride).toBe(true)
        }
      })

      it("pin always skips Decide even when the live Repository Merge Policy is classify", async () => {
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("no_checks")),
          decidePrMerge: () =>
            Effect.die("Decide PR Merge must not run for a pinned Always"),
          mergePr: () => Effect.succeed({ _tag: "merged" as const }),
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ repository, createdId }) =>
            Effect.gen(function* () {
              yield* setWorkItemMergeModeAlways(createdId)
              yield* setRepositoryMergePolicy(repository, "classify")
            }),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("merge_pr")
          expect(afterWatch.workItem.mergeMode).toBe("always")
        }
      })

      it("flipping live always to off does not revoke a Merge Mode Always pin", async () => {
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("no_checks")),
          decidePrMerge: () =>
            Effect.die("Decide PR Merge must not run for a pinned Always"),
          mergePr: () => Effect.succeed({ _tag: "merged" as const }),
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ repository, createdId }) =>
            Effect.gen(function* () {
              yield* setWorkItemMergeModeAlways(createdId)
              yield* setRepositoryMergePolicy(repository, "off")
            }),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("merge_pr")
          expect(afterWatch.workItem.mergeMode).toBe("always")
        }
      })

      it("waits before the deadline then merges Always with no_checks", () => {
        const anchorInstant = 1_008_000
        let mergeCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "no_checks" as const,
              createdAt: new Date(anchorInstant),
              headSha: "fresh-head",
              headPushedAt: new Date(anchorInstant),
              isDraft: false,
            }),
          mergePr: () => {
            mergeCalls += 1
            return Effect.succeed({ _tag: "merged" as const })
          },
        }
        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                yield* setWorkItemMergeModeAlways(created.id)
                yield* driveThroughCreatePrAlreadyReady(created.id)

                yield* TestClock.setTime(anchorInstant)
                yield* makeQueuedJobsAvailable
                const early = yield* claimAndRunPending
                expect(early._tag).toBe("processed")
                if (early._tag === "processed") {
                  expect(early.workItem.state).toBe("watch_pr_status_checks")
                }

                yield* TestClock.setTime(
                  anchorInstant + CHECK_START_DEADLINE_MS,
                )
                yield* makeQueuedJobsAvailable
                const afterDeadline = yield* claimAndRunPending
                expect(afterDeadline._tag).toBe("processed")
                if (afterDeadline._tag === "processed") {
                  expect(afterDeadline.workItem.state).toBe("merge_pr")
                  expect(afterDeadline.workItem.failureCode).toBeNull()
                }
                expect(mergeCalls).toBe(0)
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("hands off GitHub EXPECTED under Merge Mode always at the deadline", async () => {
        const { afterWatch } = await runWatchToDeadline(
          expectedWatch,
          ({ createdId }) => setWorkItemMergeModeAlways(createdId),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("needs_human")
          expect(afterWatch.workItem.failureMessage).toBe(
            MISSING_SUCCESSFUL_CHECKS_REASON_EXPECTED,
          )
          expect(afterWatch.workItem.stepRuns.at(-1)?.reasonCode).toBe(
            STEP_RUN_REASON.missingSuccessfulChecks,
          )
        }
      })

      it("keeps Always pending after the deadline until executions finish", async () => {
        const pendingWatch: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("pending")),
          mergePr: () => Effect.die("Merge PR must not run for pending checks"),
        }
        const { afterWatch } = await runWatchToDeadline(
          pendingWatch,
          ({ createdId }) => setWorkItemMergeModeAlways(createdId),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("watch_pr_status_checks")
        }
      })

      it("does not authorize Always merge when checks failed after the deadline", async () => {
        const failedWatch: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("failed")),
          mergePr: () => Effect.die("Merge PR must not run for failed checks"),
        }
        const { afterWatch } = await runWatchToDeadline(
          failedWatch,
          ({ createdId }) => setWorkItemMergeModeAlways(createdId),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).not.toBe("merge_pr")
          expect(afterWatch.workItem.state).not.toBe("decide_pr_merge")
        }
      })

      it("sends Always merge conflicts to Resolve PR Merge Conflict", async () => {
        const conflictWatch: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "conflict" as const,
              retiredCheckIds: [],
              ...settledTiming,
            }),
          mergePr: () =>
            Effect.die("Merge PR must not run for a conflicting PR"),
        }
        const { afterWatch } = await runWatchToDeadline(
          conflictWatch,
          ({ createdId }) => setWorkItemMergeModeAlways(createdId),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("resolve_pr_merge_conflict")
        }
      })

      it("does not shortcut waitForReadyForReviewChecks:false Always no_checks before the deadline", () => {
        let prIsDraft = true
        let mergeCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "no_checks" as const,
              createdAt: new Date(0),
              headSha: "shortcut-no-checks",
              headPushedAt: new Date(0),
              isDraft: prIsDraft,
            }),
          markPrReadyForReview: () => {
            prIsDraft = false
            return Effect.succeed({ completion: "native" as const })
          },
          mergePr: () => {
            mergeCalls += 1
            return Effect.succeed({ _tag: "merged" as const })
          },
        }

        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* enableRepositoryAutoMerge(repository, {
                  waitForReadyForReviewChecks: false,
                })
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                yield* setWorkItemMergeModeAlways(created.id)

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* claimAndRunPending
                }
                yield* TestClock.adjust(1_000)
                const afterDraftWatch = yield* claimAndRunPending
                expect(afterDraftWatch._tag).toBe("processed")
                if (afterDraftWatch._tag === "processed") {
                  expect(afterDraftWatch.workItem.state).toBe(
                    "mark_pr_ready_for_review",
                  )
                }

                const afterMarkReady = yield* claimAndRunPending
                expect(afterMarkReady._tag).toBe("processed")
                if (afterMarkReady._tag === "processed") {
                  expect(afterMarkReady.workItem.state).toBe(
                    "watch_pr_status_checks",
                  )
                }
                expect(mergeCalls).toBe(0)

                yield* TestClock.setTime(1_000_000 + CHECK_START_DEADLINE_MS)
                yield* makeQueuedJobsAvailable
                const afterDeadline = yield* claimAndRunPending
                expect(afterDeadline._tag).toBe("processed")
                if (afterDeadline._tag === "processed") {
                  expect(afterDeadline.workItem.state).toBe("merge_pr")
                }
                expect(mergeCalls).toBe(0)
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("advances Merge Mode always to Merge PR when checks succeeded", async () => {
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("succeeded")),
        }
        const { afterWatch } = await runWatchToDeadline(
          steps,
          ({ createdId }) => setWorkItemMergeModeAlways(createdId),
        )
        expect(afterWatch._tag).toBe("processed")
        if (afterWatch._tag === "processed") {
          expect(afterWatch.workItem.state).toBe("merge_pr")
        }
      })

      it("does not shortcut waitForReadyForReviewChecks:false no_checks to Decide or Merge", () => {
        let prIsDraft = true
        let mergeCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: "no_checks" as const,
              createdAt: new Date(0),
              headSha: "shortcut-no-checks",
              headPushedAt: new Date(0),
              isDraft: prIsDraft,
            }),
          markPrReadyForReview: () => {
            prIsDraft = false
            return Effect.succeed({ completion: "native" as const })
          },
          mergePr: () => {
            mergeCalls += 1
            return Effect.die("Merge PR must not run without successful checks")
          },
        }

        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* enableRepositoryAutoMerge(repository, {
                  waitForReadyForReviewChecks: false,
                })
                yield* lifecycle.implementNow(repository.id, issue.nativeId)

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* claimAndRunPending
                }
                yield* TestClock.adjust(1_000)
                const afterDraftWatch = yield* claimAndRunPending
                expect(afterDraftWatch._tag).toBe("processed")
                if (afterDraftWatch._tag === "processed") {
                  expect(afterDraftWatch.workItem.state).toBe(
                    "mark_pr_ready_for_review",
                  )
                }

                const afterMarkReady = yield* claimAndRunPending
                expect(afterMarkReady._tag).toBe("processed")
                if (afterMarkReady._tag === "processed") {
                  expect(afterMarkReady.workItem.state).toBe("needs_human")
                  expect(afterMarkReady.workItem.failureMessage).toBe(
                    MISSING_SUCCESSFUL_CHECKS_REASON_NO_CHECKS,
                  )
                  expect(afterMarkReady.workItem.stepRuns.at(-1)).toMatchObject(
                    {
                      step: "mark_pr_ready_for_review",
                      status: "succeeded",
                      reasonCode: STEP_RUN_REASON.missingSuccessfulChecks,
                    },
                  )
                }
                expect(mergeCalls).toBe(0)
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("does not attribute a reobserved closed pull request to how Mark PR Ready for Review itself completed", () => {
        let prIsDraft = true
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: prIsDraft ? ("no_checks" as const) : ("closed" as const),
              createdAt: new Date(0),
              headSha: "closed-after-mark-ready",
              headPushedAt: new Date(0),
              isDraft: prIsDraft,
            }),
          // Native mark-ready needed the shared Repair Fallback's Agent Turn
          // this time; the reobserved "closed" branch below must still carry
          // its own ontology-declared reason rather than "agent_fallback".
          markPrReadyForReview: () => {
            prIsDraft = false
            return Effect.succeed({ completion: "agent_fallback" as const })
          },
        }

        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* enableRepositoryAutoMerge(repository, {
                  waitForReadyForReviewChecks: false,
                })
                yield* lifecycle.implementNow(repository.id, issue.nativeId)

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* claimAndRunPending
                }
                yield* TestClock.adjust(1_000)
                const afterDraftWatch = yield* claimAndRunPending
                expect(afterDraftWatch._tag).toBe("processed")
                if (afterDraftWatch._tag === "processed") {
                  expect(afterDraftWatch.workItem.state).toBe(
                    "mark_pr_ready_for_review",
                  )
                }

                const afterMarkReady = yield* claimAndRunPending
                expect(afterMarkReady._tag).toBe("processed")
                if (afterMarkReady._tag === "processed") {
                  expect(afterMarkReady.workItem.state).toBe("needs_human")
                  expect(afterMarkReady.workItem.failureMessage).toBe(
                    "The pull request was closed before its status checks succeeded",
                  )
                  const markReadyStepRun =
                    afterMarkReady.workItem.stepRuns.at(-1)
                  expect(markReadyStepRun).toMatchObject({
                    step: "mark_pr_ready_for_review",
                    status: "succeeded",
                  })
                  // Reobserving a closed pull request is not "how the native
                  // mark-ready mutation completed" — it must not be stamped
                  // native/agent_fallback (ontology: HandlerFailedReason).
                  expect(markReadyStepRun?.reasonCode).not.toBe(
                    STEP_RUN_REASON.native,
                  )
                  expect(markReadyStepRun?.reasonCode).not.toBe(
                    STEP_RUN_REASON.agentFallback,
                  )
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("retries the missing-check handoff back to Watch and resumes after successful checks", () => {
        let watchTag: "no_checks" | "succeeded" = "no_checks"
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult(watchTag)),
          mergePr: () => Effect.die("Merge PR must not run on the first Watch"),
        }

        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* enableRepositoryAutoMerge(repository)
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                yield* driveThroughCreatePrAlreadyReady(created.id)
                yield* TestClock.setTime(1_000_000 + CHECK_START_DEADLINE_MS)
                yield* makeQueuedJobsAvailable
                const handedOff = yield* claimAndRunPending
                expect(handedOff._tag).toBe("processed")
                if (handedOff._tag === "processed") {
                  expect(handedOff.workItem.state).toBe("needs_human")
                }

                const retried = yield* lifecycle.retry(created.id)
                expect(retried.state).toBe("watch_pr_status_checks")
                expect(retried.failureCode).toBeNull()
                expect(retried.failureMessage).toBeNull()
                expect(retried.sessionId).toBe("ses_test_implement_session")
                expect(retried.worktreePath).toBe(
                  "/tmp/worktrees/acme-widgets-42",
                )
                expect(retried.pullRequestNumber).toBe(101)
                expect(retried.stepRuns.at(-1)).toMatchObject({
                  step: "watch_pr_status_checks",
                  status: "queued",
                })

                watchTag = "succeeded"
                yield* makeQueuedJobsAvailable
                const afterRetryWatch = yield* claimAndRunPending
                expect(afterRetryWatch._tag).toBe("processed")
                if (afterRetryWatch._tag === "processed") {
                  expect(afterRetryWatch.workItem.state).toBe("decide_pr_merge")
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      })

      it("revalidates an absent check rollup at Merge PR into the missing-check handoff", () => {
        let mergeCalls = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () => Effect.succeed(watchResult("succeeded")),
          mergePr: () => {
            mergeCalls += 1
            return Effect.succeed({
              _tag: "needs_human" as const,
              reason: "missing_successful_checks" as const,
              message:
                "No successful status checks were reported for acme/widgets:branch",
            })
          },
        }

        return runWithSteps(
          steps,
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            const { repository, issue } = yield* seedActionableIssue
            yield* enableRepositoryAutoMerge(repository)
            const created = yield* lifecycle.implementNow(
              repository.id,
              issue.nativeId,
            )
            yield* driveThroughCreatePrAlreadyReady(created.id)
            yield* makeQueuedJobsAvailable
            const afterWatch = yield* claimAndRunPending
            expect(afterWatch._tag).toBe("processed")
            if (afterWatch._tag === "processed") {
              expect(afterWatch.workItem.state).toBe("decide_pr_merge")
            }
            yield* makeQueuedJobsAvailable
            const afterDecide = yield* claimAndRunPending
            expect(afterDecide._tag).toBe("processed")
            if (afterDecide._tag === "processed") {
              expect(afterDecide.workItem.state).toBe("merge_pr")
            }
            yield* makeQueuedJobsAvailable
            const afterMerge = yield* claimAndRunPending
            expect(afterMerge._tag).toBe("processed")
            if (afterMerge._tag === "processed") {
              expect(afterMerge.workItem.state).toBe("needs_human")
              expect(afterMerge.workItem.failureMessage).toBe(
                MISSING_SUCCESSFUL_CHECKS_REASON,
              )
              expect(afterMerge.workItem.stepRuns.at(-1)).toMatchObject({
                step: "merge_pr",
                status: "succeeded",
                reasonCode: STEP_RUN_REASON.missingSuccessfulChecks,
              })
            }
            expect(mergeCalls).toBe(1)
          }),
        )
      })
    })

    it("uses first observation of an undated head as the durable Check-Start Anchor fallback", async () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "no_checks" as const,
            createdAt: new Date(0),
            headSha: "undated-head",
            headPushedAt: null,
            isDraft: false,
          }),
      }

      const root = await mkdtemp(join(tmpdir(), "rfa-check-start-restart-"))
      const dbPath = join(root, "restart.db")
      try {
        const established = await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(2_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const sql = yield* SqlClient.SqlClient
                const { repository, issue } = yield* seedActionableIssue
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* makeQueuedJobsAvailable
                  yield* claimAndRunPending
                }
                yield* forgetCreatePrDraftProvenance(created.id)

                yield* TestClock.adjust(1_000)
                yield* makeQueuedJobsAvailable
                const first = yield* claimAndRunPending
                expect(first._tag).toBe("processed")
                if (first._tag === "processed") {
                  expect(first.workItem.state).toBe("watch_pr_status_checks")
                }

                const persisted = (yield* sql.unsafe(
                  `SELECT check_start_anchor_at, check_start_observed_head_sha,
                          check_start_observed_head_at
                   FROM work_item WHERE id = ?`,
                  [created.id],
                )) as readonly {
                  readonly check_start_anchor_at: number | null
                  readonly check_start_observed_head_sha: string | null
                  readonly check_start_observed_head_at: number | null
                }[]
                expect(persisted[0]?.check_start_observed_head_sha).toBe(
                  "undated-head",
                )
                // Last PR Change is later of creation (epoch) and first observation.
                expect(persisted[0]?.check_start_anchor_at).toBe(
                  persisted[0]?.check_start_observed_head_at,
                )
                return {
                  workItemId: created.id,
                  anchorAt: persisted[0]!.check_start_anchor_at!,
                }
              }),
              makeRestartTestLayer(steps, dbPath),
            ),
          ),
        )

        // Fresh services against the same file DB — no in-memory timing retained.
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const queue = yield* QueueService
                const sql = yield* SqlClient.SqlClient

                const persisted = (yield* sql.unsafe(
                  `SELECT check_start_anchor_at, check_start_observed_head_sha,
                          check_start_observed_head_at
                   FROM work_item WHERE id = ?`,
                  [established.workItemId],
                )) as readonly {
                  readonly check_start_anchor_at: number | null
                  readonly check_start_observed_head_sha: string | null
                  readonly check_start_observed_head_at: number | null
                }[]
                expect(persisted[0]?.check_start_anchor_at).toBe(
                  established.anchorAt,
                )
                expect(persisted[0]?.check_start_observed_head_sha).toBe(
                  "undated-head",
                )

                yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
                const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
                expect(Option.isSome(claimed)).toBe(true)
                if (Option.isNone(claimed)) {
                  return yield* Effect.die("expected queued watch")
                }
                yield* TestClock.setTime(
                  established.anchorAt + CHECK_START_DEADLINE_MS - 1,
                )
                const stillWaiting = yield* lifecycle.runStep(
                  (claimed.value.payload as { stepRunId: string }).stepRunId,
                )
                expect(stillWaiting._tag).toBe("processed")
                if (stillWaiting._tag === "processed") {
                  expect(stillWaiting.workItem.state).toBe(
                    "watch_pr_status_checks",
                  )
                }

                yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
                const claimed2 = yield* queue.rawClaim(
                  WORK_ITEM_LIFECYCLE_QUEUE,
                )
                expect(Option.isSome(claimed2)).toBe(true)
                if (Option.isNone(claimed2)) {
                  return yield* Effect.die("expected queued watch")
                }
                yield* TestClock.setTime(
                  established.anchorAt + CHECK_START_DEADLINE_MS,
                )
                const advanced = yield* lifecycle.runStep(
                  (claimed2.value.payload as { stepRunId: string }).stepRunId,
                )
                expect(advanced._tag).toBe("processed")
                if (advanced._tag === "processed") {
                  expect(advanced.workItem.state).toBe("decide_pr_merge")
                }
              }),
              makeRestartTestLayer(steps, dbPath),
            ),
          ),
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })

    it("preserves a conservative persisted anchor when Last PR Change is older", () => {
      const conservativeAnchor = 5_000_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "no_checks" as const,
            createdAt: new Date(1_000_000),
            headSha: "old-head",
            headPushedAt: new Date(1_000_000),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(conservativeAnchor)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              // Simulate migration backfill: unfinished Work Item already has a
              // conservative anchor with no bound head SHA.
              yield* sql.unsafe(
                `UPDATE work_item
                 SET check_start_anchor_at = ?,
                     check_start_anchor_head_sha = NULL,
                     check_start_observed_head_sha = NULL,
                     check_start_observed_head_at = NULL
                 WHERE id = ?`,
                [conservativeAnchor, created.id],
              )

              yield* TestClock.setTime(conservativeAnchor + 1_000)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const first = yield* claimAndRunPending
              expect(first._tag).toBe("processed")
              if (first._tag === "processed") {
                expect(first.workItem.state).toBe("watch_pr_status_checks")
              }

              const persisted = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_anchor_head_sha
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_anchor_head_sha: string | null
              }[]
              expect(persisted[0]?.check_start_anchor_at).toBe(
                conservativeAnchor,
              )
              expect(persisted[0]?.check_start_anchor_head_sha).toBe("old-head")

              yield* TestClock.setTime(
                conservativeAnchor + CHECK_START_DEADLINE_MS - 1,
              )
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const stillWaiting = yield* claimAndRunPending
              expect(stillWaiting._tag).toBe("processed")
              if (stillWaiting._tag === "processed") {
                expect(stillWaiting.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              yield* TestClock.setTime(
                conservativeAnchor + CHECK_START_DEADLINE_MS,
              )
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const advanced = yield* claimAndRunPending
              expect(advanced._tag).toBe("processed")
              if (advanced._tag === "processed") {
                expect(advanced.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("takes the later of PR creation and current-head push as Last PR Change", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(1_000_000),
            headSha: "head-a",
            headPushedAt: new Date(1_050_000),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_050_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              yield* TestClock.adjust(1_000)
              const early = yield* claimAndRunPending
              expect(early._tag).toBe("processed")
              if (early._tag === "processed") {
                expect(early.workItem.state).toBe("watch_pr_status_checks")
              }

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly { readonly check_start_anchor_at: number | null }[]
              expect(anchors[0]?.check_start_anchor_at).toBe(1_050_000)

              yield* TestClock.setTime(1_050_000 + 89_999)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const stillWaiting = yield* claimAndRunPending
              expect(stillWaiting._tag).toBe("processed")
              if (stillWaiting._tag === "processed") {
                expect(stillWaiting.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              yield* TestClock.setTime(1_050_000 + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const ready = yield* claimAndRunPending
              expect(ready._tag).toBe("processed")
              if (ready._tag === "processed") {
                expect(ready.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("honors a GitHub push time slightly ahead of the harness clock", () => {
      const harnessNow = 1_000_000
      const githubPushAt = harnessNow + 5_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "no_checks" as const,
            createdAt: new Date(harnessNow - 60_000),
            headSha: "skew-head",
            headPushedAt: new Date(githubPushAt),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(harnessNow)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              yield* TestClock.setTime(harnessNow + 8_000)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const first = yield* claimAndRunPending
              expect(first._tag).toBe("processed")
              if (first._tag === "processed") {
                expect(first.workItem.state).toBe("watch_pr_status_checks")
              }

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly { readonly check_start_anchor_at: number | null }[]
              expect(anchors[0]?.check_start_anchor_at).toBe(githubPushAt)

              // Still before githubPushAt + 90s even though harness has advanced past push.
              yield* TestClock.setTime(githubPushAt + 89_999)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const stillWaiting = yield* claimAndRunPending
              expect(stillWaiting._tag).toBe("processed")
              if (stillWaiting._tag === "processed") {
                expect(stillWaiting.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              yield* TestClock.setTime(githubPushAt + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const ready = yield* claimAndRunPending
              expect(ready._tag).toBe("processed")
              if (ready._tag === "processed") {
                expect(ready.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("does not restart the deadline when a pushed head later omits push time", () => {
      const snapshots = [
        {
          _tag: "no_checks" as const,
          createdAt: new Date(1_000_000),
          headSha: "head-a",
          headPushedAt: new Date(1_050_000),
          isDraft: false,
        },
        {
          _tag: "no_checks" as const,
          createdAt: new Date(1_000_000),
          headSha: "head-a",
          headPushedAt: null,
          isDraft: false,
        },
      ]
      let index = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(snapshots[Math.min(index++, snapshots.length - 1)]!),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_050_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              yield* TestClock.adjust(1_000)
              const first = yield* claimAndRunPending
              expect(first._tag).toBe("processed")
              if (first._tag === "processed") {
                expect(first.workItem.state).toBe("watch_pr_status_checks")
              }

              const afterPush = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_observed_head_at
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_observed_head_at: number | null
              }[]
              expect(afterPush[0]?.check_start_anchor_at).toBe(1_050_000)
              expect(afterPush[0]?.check_start_observed_head_at).toBeNull()

              // Later observation still has the same head but no push time.
              yield* TestClock.setTime(1_080_000)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const second = yield* claimAndRunPending
              expect(second._tag).toBe("processed")
              if (second._tag === "processed") {
                expect(second.workItem.state).toBe("watch_pr_status_checks")
              }

              const afterOmit = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_observed_head_at
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_observed_head_at: number | null
              }[]
              expect(afterOmit[0]?.check_start_anchor_at).toBe(1_050_000)
              // No new observation fallback is recorded for an already-pushed head.
              expect(afterOmit[0]?.check_start_observed_head_at).toBeNull()
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("keeps actual pending checks polling after the Check-Start Deadline", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "pending" as const,
            createdAt: new Date(0),
            headSha: "pending-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              yield* lifecycle.implementNow(repository.id, issue.nativeId)

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              yield* TestClock.adjust(1_000)
              const afterDeadline = yield* claimAndRunPending
              expect(afterDeadline._tag).toBe("processed")
              if (afterDeadline._tag === "processed") {
                expect(afterDeadline.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }
              const delayed = (yield* sql.unsafe(
                `SELECT available_at, created_at FROM job_queue`,
              )) as readonly {
                readonly available_at: number
                readonly created_at: number
              }[]
              expect(delayed).toHaveLength(1)
              expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(
                30_000,
              )
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("stops blocking on Expected checks at the Check-Start Deadline", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "expected" as const,
            createdAt: new Date(0),
            headSha: "expected-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              yield* TestClock.adjust(1_000)
              const afterDeadline = yield* claimAndRunPending
              expect(afterDeadline._tag).toBe("processed")
              if (afterDeadline._tag === "processed") {
                expect(afterDeadline.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("advances a green draft to Mark PR Ready without waiting for the Check-Start Deadline", () => {
      const anchorInstant = 1_008_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(anchorInstant),
            headSha: "draft-head",
            headPushedAt: new Date(anchorInstant),
            isDraft: true,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              yield* lifecycle.implementNow(repository.id, issue.nativeId)

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              // Still well before the 90s deadline for this head.
              yield* TestClock.setTime(anchorInstant + 1_000)
              const afterWatch = yield* claimAndRunPending
              expect(afterWatch._tag).toBe("processed")
              if (afterWatch._tag === "processed") {
                expect(afterWatch.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it.each(["no_checks", "expected"] as const)(
      "keeps a draft with %s polling until the Check-Start Deadline then marks ready",
      (tag) => {
        const anchorInstant = 1_008_000
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed({
              _tag: tag,
              createdAt: new Date(anchorInstant),
              headSha: "draft-no-ci-head",
              headPushedAt: new Date(anchorInstant),
              isDraft: true,
            }),
          markPrReadyForReview: () =>
            Effect.die(
              "Mark PR Ready must not run before the Check-Start Deadline",
            ),
        }

        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const sql = yield* SqlClient.SqlClient
                const { repository, issue } = yield* seedActionableIssue
                yield* lifecycle.implementNow(repository.id, issue.nativeId)

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* claimAndRunPending
                }

                yield* TestClock.setTime(anchorInstant + 1_000)
                const beforeDeadline = yield* claimAndRunPending
                expect(beforeDeadline._tag).toBe("processed")
                if (beforeDeadline._tag === "processed") {
                  expect(beforeDeadline.workItem.state).toBe(
                    "watch_pr_status_checks",
                  )
                }

                const delayed = (yield* sql.unsafe(
                  `SELECT available_at, created_at FROM job_queue`,
                )) as readonly {
                  readonly available_at: number
                  readonly created_at: number
                }[]
                expect(delayed).toHaveLength(1)
                expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(
                  30_000,
                )

                yield* TestClock.setTime(
                  anchorInstant + CHECK_START_DEADLINE_MS,
                )
                yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
                const afterDeadline = yield* claimAndRunPending
                expect(afterDeadline._tag).toBe("processed")
                if (afterDeadline._tag === "processed") {
                  expect(afterDeadline.workItem.state).toBe(
                    "mark_pr_ready_for_review",
                  )
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      },
    )

    it("returns Mark PR Ready to Watch with a fresh ready-phase anchor and only then Decides after 90s", () => {
      let prIsDraft = true
      let markReadyCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(0),
            headSha: "ready-phase-head",
            headPushedAt: new Date(0),
            isDraft: prIsDraft,
          }),
        markPrReadyForReview: () => {
          markReadyCalls += 1
          prIsDraft = false
          return Effect.succeed({ completion: "native" as const })
        },
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* TestClock.adjust(1_000)
              const afterDraftWatch = yield* claimAndRunPending
              expect(afterDraftWatch._tag).toBe("processed")
              if (afterDraftWatch._tag === "processed") {
                expect(afterDraftWatch.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }

              const markReadyAt = 2_000_000
              yield* TestClock.setTime(markReadyAt)
              const afterMarkReady = yield* claimAndRunPending
              expect(afterMarkReady._tag).toBe("processed")
              if (afterMarkReady._tag === "processed") {
                expect(afterMarkReady.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }
              expect(markReadyCalls).toBe(1)

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(anchors[0]?.check_start_anchor_at).toBe(markReadyAt)
              expect(anchors[0]?.check_start_last_observed_is_draft).toBe(0)

              // Ready phase cannot Decide before the fresh 90s window.
              yield* TestClock.setTime(markReadyAt + 89_999)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const stillWatching = yield* claimAndRunPending
              expect(stillWatching._tag).toBe("processed")
              if (stillWatching._tag === "processed") {
                expect(stillWatching.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              yield* TestClock.setTime(markReadyAt + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterReadyWindow = yield* claimAndRunPending
              expect(afterReadyWindow._tag).toBe("processed")
              if (afterReadyWindow._tag === "processed") {
                expect(afterReadyWindow.workItem.state).toBe("decide_pr_merge")
              }
              expect(markReadyCalls).toBe(1)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("with waitForReadyForReviewChecks disabled, Mark Ready advances directly to Decide after settled non-failing draft evidence", () => {
      let prIsDraft = true
      let markReadyCalls = 0
      let watchCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => {
          watchCalls += 1
          return Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(0),
            headSha: "shortcut-head",
            headPushedAt: new Date(0),
            isDraft: prIsDraft,
          })
        },
        markPrReadyForReview: () => {
          markReadyCalls += 1
          prIsDraft = false
          return Effect.succeed({ completion: "native" as const })
        },
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const db = yield* DbService
              const { repository, issue } = yield* seedActionableIssue
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: false,
              })
              yield* lifecycle.implementNow(repository.id, issue.nativeId)

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* TestClock.adjust(1_000)
              const afterDraftWatch = yield* claimAndRunPending
              expect(afterDraftWatch._tag).toBe("processed")
              if (afterDraftWatch._tag === "processed") {
                expect(afterDraftWatch.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }

              const markReadyAt = 2_000_000
              yield* TestClock.setTime(markReadyAt)
              const afterMarkReady = yield* claimAndRunPending
              expect(afterMarkReady._tag).toBe("processed")
              if (afterMarkReady._tag === "processed") {
                expect(afterMarkReady.workItem.state).toBe("decide_pr_merge")
              }
              expect(markReadyCalls).toBe(1)
              // Draft watch + post-mark re-observe; no ready-phase Watch loop.
              expect(watchCalls).toBe(2)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("with waitForReadyForReviewChecks disabled, a failed draft stays in Watch instead of marking ready", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "failed" as const,
            createdAt: new Date(1_008_000),
            headSha: "failed-draft-head",
            headPushedAt: new Date(1_008_000),
            isDraft: true,
          }),
        markPrReadyForReview: () =>
          Effect.die("Mark PR Ready must not run for a failed draft aggregate"),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const db = yield* DbService
              const { repository, issue } = yield* seedActionableIssue
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: false,
              })
              yield* lifecycle.implementNow(repository.id, issue.nativeId)

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* TestClock.setTime(1_009_000)
              const afterDraftWatch = yield* claimAndRunPending
              expect(afterDraftWatch._tag).toBe("processed")
              if (afterDraftWatch._tag === "processed") {
                expect(afterDraftWatch.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
                expect(afterDraftWatch.workItem.stepRuns.at(-2)?.status).toBe(
                  "succeeded",
                )
                expect(afterDraftWatch.workItem.stepRuns.at(-1)?.status).toBe(
                  "queued",
                )
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("with waitForReadyForReviewChecks disabled, external draft-to-ready advances to Decide when settled non-failing", () => {
      let phase: "draft_pending" | "ready_succeeded" = "draft_pending"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => {
          if (phase === "draft_pending") {
            return Effect.succeed({
              _tag: "pending" as const,
              createdAt: new Date(1_000_000),
              headSha: "external-shortcut-head",
              headPushedAt: new Date(1_000_000),
              isDraft: true,
            })
          }
          return Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(1_000_000),
            headSha: "external-shortcut-head",
            headPushedAt: new Date(1_000_000),
            isDraft: false,
          })
        },
        markPrReadyForReview: () =>
          Effect.die("Mark PR Ready must not run for external ready"),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const db = yield* DbService
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: false,
              })
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              // Observe draft (pending) so known draft→ready evidence exists.
              yield* TestClock.setTime(1_008_000)
              const draftPoll = yield* claimAndRunPending
              expect(draftPoll._tag).toBe("processed")
              if (draftPoll._tag === "processed") {
                expect(draftPoll.workItem.state).toBe("watch_pr_status_checks")
              }
              const before = (yield* sql.unsafe(
                `SELECT check_start_last_observed_is_draft, check_start_anchor_at
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_last_observed_is_draft: number | null
                readonly check_start_anchor_at: number | null
              }[]
              expect(before[0]?.check_start_last_observed_is_draft).toBe(1)
              const anchorBeforeReady = before[0]?.check_start_anchor_at

              phase = "ready_succeeded"
              yield* TestClock.setTime(1_050_000)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterExternalReady = yield* claimAndRunPending
              expect(afterExternalReady._tag).toBe("processed")
              if (afterExternalReady._tag === "processed") {
                expect(afterExternalReady.workItem.state).toBe(
                  "decide_pr_merge",
                )
              }

              const after = (yield* sql.unsafe(
                `SELECT check_start_last_observed_is_draft, check_start_anchor_at
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_last_observed_is_draft: number | null
                readonly check_start_anchor_at: number | null
              }[]
              expect(after[0]?.check_start_last_observed_is_draft).toBe(0)
              // No ready-phase anchor bump to observation time when shortcut applies.
              expect(after[0]?.check_start_anchor_at).toBe(anchorBeforeReady)
              expect(after[0]?.check_start_anchor_at).not.toBe(1_050_000)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("with waitForReadyForReviewChecks disabled, external ready with pending checks continues watching without a ready-phase anchor bump", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "pending" as const,
            createdAt: new Date(1_000_000),
            headSha: "external-pending-head",
            headPushedAt: new Date(1_000_000),
            isDraft: false,
          }),
        markPrReadyForReview: () =>
          Effect.die("Mark PR Ready must not run while checks are pending"),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const db = yield* DbService
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: false,
              })
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              const draftAnchorAt = 1_000_000
              yield* sql.unsafe(
                `UPDATE work_item
                 SET check_start_last_observed_is_draft = 1,
                     check_start_anchor_at = ?
                 WHERE id = ?`,
                [draftAnchorAt, created.id],
              )

              const readyObservedAt = 1_050_000
              yield* TestClock.setTime(readyObservedAt)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterExternalReady = yield* claimAndRunPending
              expect(afterExternalReady._tag).toBe("processed")
              if (afterExternalReady._tag === "processed") {
                expect(afterExternalReady.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              const after = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(after[0]?.check_start_last_observed_is_draft).toBe(0)
              // Pending under opt-out must not start a ready-phase window.
              expect(after[0]?.check_start_anchor_at).toBe(draftAnchorAt)
              expect(after[0]?.check_start_anchor_at).not.toBe(readyObservedAt)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("with waitForReadyForReviewChecks disabled, first-observed-ready still waits for the Check-Start Deadline", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(1_000_000),
            headSha: "first-ready-head",
            headPushedAt: new Date(1_000_000),
            isDraft: false,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const db = yield* DbService
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: false,
              })
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              // First observation as ready: still before the Last PR Change deadline.
              yield* TestClock.adjust(1_000)
              const stillWaiting = yield* claimAndRunPending
              expect(stillWaiting._tag).toBe("processed")
              if (stillWaiting._tag === "processed") {
                expect(stillWaiting.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              yield* TestClock.setTime(1_000_000 + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const decided = yield* claimAndRunPending
              expect(decided._tag).toBe("processed")
              if (decided._tag === "processed") {
                expect(decided.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("live waitForReadyForReviewChecks change applies on the next Mark Ready decision without rewinding Decide", () => {
      let prIsDraft = true
      let markReadyCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(0),
            headSha: "live-setting-head",
            headPushedAt: new Date(0),
            isDraft: prIsDraft,
          }),
        markPrReadyForReview: () => {
          markReadyCalls += 1
          prIsDraft = false
          return Effect.succeed({ completion: "native" as const })
        },
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const db = yield* DbService
              const { repository, issue } = yield* seedActionableIssue
              // Default true: reach Mark Ready under the safe policy.
              yield* lifecycle.implementNow(repository.id, issue.nativeId)

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* TestClock.adjust(1_000)
              const atMarkReady = yield* claimAndRunPending
              expect(atMarkReady._tag).toBe("processed")
              if (atMarkReady._tag === "processed") {
                expect(atMarkReady.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }

              // Flip live before Mark Ready runs.
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: false,
              })

              yield* TestClock.setTime(2_000_000)
              const afterMarkReady = yield* claimAndRunPending
              expect(afterMarkReady._tag).toBe("processed")
              if (afterMarkReady._tag === "processed") {
                expect(afterMarkReady.workItem.state).toBe("decide_pr_merge")
              }
              expect(markReadyCalls).toBe(1)

              // Re-enabling the wait must not rewind an already selected Decide.
              yield* db.updateRepositorySettings({
                repositoryId: repository.id,
                paused: repository.paused,
                defaultModel: repository.defaultModel,
                defaultThinkingLevel: repository.defaultThinkingLevel,
                reviewModel: repository.reviewModel,
                reviewThinkingLevel: repository.reviewThinkingLevel,
                mergePolicy: repository.mergePolicy,
                includeAllIssueAuthors: repository.includeAllIssueAuthors,
                waitForReadyForReviewChecks: true,
              })
              const stillDecide = yield* lifecycle.getWorkItem(
                afterMarkReady._tag === "processed"
                  ? afterMarkReady.workItem.id
                  : "missing",
              )
              expect(stillDecide.state).toBe("decide_pr_merge")
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("creates a durable ready-phase anchor on first external draft-to-ready observation", async () => {
      const root = await mkdtemp(join(tmpdir(), "rfa-draft-ready-restart-"))
      const dbPath = join(root, "restart.db")
      try {
        const established = await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const sql = yield* SqlClient.SqlClient
                const { repository, issue } = yield* seedActionableIssue
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* claimAndRunPending
                }

                // Pending draft records draft observation without Mark Ready.
                yield* TestClock.setTime(1_008_000)
                const draftPoll = yield* claimAndRunPending
                expect(draftPoll._tag).toBe("processed")
                if (draftPoll._tag === "processed") {
                  expect(draftPoll.workItem.state).toBe(
                    "watch_pr_status_checks",
                  )
                }

                const persisted = (yield* sql.unsafe(
                  `SELECT check_start_last_observed_is_draft
                   FROM work_item WHERE id = ?`,
                  [created.id],
                )) as readonly {
                  readonly check_start_last_observed_is_draft: number | null
                }[]
                expect(persisted[0]?.check_start_last_observed_is_draft).toBe(1)
                return { workItemId: created.id }
              }),
              makeRestartTestLayer(
                {
                  ...successfulSteps,
                  watchPrStatusChecks: () =>
                    Effect.succeed({
                      _tag: "pending" as const,
                      createdAt: new Date(1_000_000),
                      headSha: "external-ready-head",
                      headPushedAt: new Date(1_000_000),
                      isDraft: true,
                    }),
                },
                dbPath,
              ),
            ),
          ),
        )

        const readyObservedAt = 1_050_000
        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const sql = yield* SqlClient.SqlClient
                const queue = yield* QueueService

                const before = (yield* sql.unsafe(
                  `SELECT check_start_last_observed_is_draft
                   FROM work_item WHERE id = ?`,
                  [established.workItemId],
                )) as readonly {
                  readonly check_start_last_observed_is_draft: number | null
                }[]
                expect(before[0]?.check_start_last_observed_is_draft).toBe(1)

                yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
                const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
                expect(Option.isSome(claimed)).toBe(true)
                if (Option.isNone(claimed)) {
                  return yield* Effect.die("expected queued watch")
                }
                yield* TestClock.setTime(readyObservedAt)
                const afterReady = yield* lifecycle.runStep(
                  (claimed.value.payload as { stepRunId: string }).stepRunId,
                )
                expect(afterReady._tag).toBe("processed")
                if (afterReady._tag === "processed") {
                  expect(afterReady.workItem.state).toBe(
                    "watch_pr_status_checks",
                  )
                }

                const after = (yield* sql.unsafe(
                  `SELECT check_start_last_observed_is_draft, check_start_anchor_at
                   FROM work_item WHERE id = ?`,
                  [established.workItemId],
                )) as readonly {
                  readonly check_start_last_observed_is_draft: number | null
                  readonly check_start_anchor_at: number | null
                }[]
                expect(after[0]?.check_start_last_observed_is_draft).toBe(0)
                expect(after[0]?.check_start_anchor_at).toBe(readyObservedAt)

                yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
                const claimed2 = yield* queue.rawClaim(
                  WORK_ITEM_LIFECYCLE_QUEUE,
                )
                expect(Option.isSome(claimed2)).toBe(true)
                if (Option.isNone(claimed2)) {
                  return yield* Effect.die("expected queued watch")
                }
                yield* TestClock.setTime(
                  readyObservedAt + CHECK_START_DEADLINE_MS - 1,
                )
                const stillWaiting = yield* lifecycle.runStep(
                  (claimed2.value.payload as { stepRunId: string }).stepRunId,
                )
                expect(stillWaiting._tag).toBe("processed")
                if (stillWaiting._tag === "processed") {
                  expect(stillWaiting.workItem.state).toBe(
                    "watch_pr_status_checks",
                  )
                }

                yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
                const claimed3 = yield* queue.rawClaim(
                  WORK_ITEM_LIFECYCLE_QUEUE,
                )
                expect(Option.isSome(claimed3)).toBe(true)
                if (Option.isNone(claimed3)) {
                  return yield* Effect.die("expected queued watch")
                }
                yield* TestClock.setTime(
                  readyObservedAt + CHECK_START_DEADLINE_MS,
                )
                const decided = yield* lifecycle.runStep(
                  (claimed3.value.payload as { stepRunId: string }).stepRunId,
                )
                expect(decided._tag).toBe("processed")
                if (decided._tag === "processed") {
                  expect(decided.workItem.state).toBe("decide_pr_merge")
                }
              }),
              makeRestartTestLayer(
                {
                  ...successfulSteps,
                  watchPrStatusChecks: () =>
                    Effect.succeed({
                      _tag: "succeeded" as const,
                      createdAt: new Date(1_000_000),
                      headSha: "external-ready-head",
                      headPushedAt: new Date(1_000_000),
                      isDraft: false,
                    }),
                  markPrReadyForReview: () =>
                    Effect.die("Mark PR Ready must not run for external ready"),
                },
                dbPath,
              ),
            ),
          ),
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })

    it("keeps draft pending, conflict, and handoff priority ahead of Mark PR Ready", () => {
      const runDraftPriority = (
        status: {
          readonly _tag: "pending" | "conflict" | "handoff_needed"
          readonly retiredCheckIds?: readonly string[]
          readonly createdAt: Date
          readonly headSha: string
          readonly headPushedAt: Date
          readonly isDraft: true
        },
        expectedNext:
          | "watch_pr_status_checks"
          | "resolve_pr_merge_conflict"
          | "investigate_pr_status_checks",
      ) => {
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          watchPrStatusChecks: () =>
            Effect.succeed(
              status._tag === "conflict"
                ? {
                    _tag: "conflict" as const,
                    retiredCheckIds: status.retiredCheckIds ?? [],
                    createdAt: status.createdAt,
                    headSha: status.headSha,
                    headPushedAt: status.headPushedAt,
                    isDraft: true,
                  }
                : status,
            ),
        }
        return Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                yield* TestClock.setTime(1_000_000)
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                yield* lifecycle.implementNow(repository.id, issue.nativeId)

                for (let index = 0; index < 8; index += 1) {
                  yield* TestClock.adjust(1_000)
                  yield* claimAndRunPending
                }

                yield* TestClock.adjust(1_000)
                const afterWatch = yield* claimAndRunPending
                expect(afterWatch._tag).toBe("processed")
                if (afterWatch._tag === "processed") {
                  expect(afterWatch.workItem.state).toBe(expectedNext)
                }
              }),
              makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
            ),
          ),
        )
      }

      return runDraftPriority(
        {
          _tag: "pending",
          createdAt: new Date(0),
          headSha: "draft-pending",
          headPushedAt: new Date(0),
          isDraft: true,
        },
        "watch_pr_status_checks",
      )
        .then(() =>
          runDraftPriority(
            {
              _tag: "conflict",
              retiredCheckIds: [],
              createdAt: new Date(0),
              headSha: "draft-conflict",
              headPushedAt: new Date(0),
              isDraft: true,
            },
            "resolve_pr_merge_conflict",
          ),
        )
        .then(() =>
          runDraftPriority(
            {
              _tag: "handoff_needed",
              createdAt: new Date(0),
              headSha: "draft-handoff",
              headPushedAt: new Date(0),
              isDraft: true,
            },
            "investigate_pr_status_checks",
          ),
        )
    })

    it("fails retryably at the Check-Start Deadline when a draft aggregate stays failed with no unhandled execution", () => {
      const anchorInstant = 1_008_000
      const tags = ["failed", "failed", "succeeded"] as const
      let statusIndex = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => {
          const tag = tags[statusIndex++] ?? "failed"
          return Effect.succeed({
            _tag: tag,
            createdAt: new Date(anchorInstant),
            headSha: "draft-failed-head",
            headPushedAt: new Date(anchorInstant),
            isDraft: true,
          })
        },
        markPrReadyForReview: () =>
          Effect.die("Mark PR Ready must not run for a failed draft aggregate"),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const sql = yield* SqlClient.SqlClient
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              yield* TestClock.setTime(anchorInstant)
              const beforeDeadline = yield* claimAndRunPending
              expect(beforeDeadline._tag).toBe("processed")
              if (beforeDeadline._tag === "processed") {
                expect(beforeDeadline.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              yield* TestClock.setTime(anchorInstant + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const stopped = yield* claimAndRunPending
              expect(stopped._tag).toBe("processed")
              if (stopped._tag === "processed") {
                expect(stopped.workItem.state).toBe("watch_pr_status_checks")
                expect(stopped.workItem.failureCode).toBeNull()
                expect(stopped.workItem.failureMessage).toBeNull()
                expect(stopped.workItem.holdsWorkerSlot).toBe(false)
                expect(stopped.workItem.stepRuns.at(-1)?.status).toBe("failed")
                expect(stopped.workItem.stepRuns.at(-1)?.reasonCode).toBe(
                  STEP_RUN_REASON.prStatusChecksUnresolved,
                )
                expect(
                  stopped.workItem.stepRuns.at(-1)?.reasonMessage,
                ).toContain(
                  "fix or rerun the checks on the pull request, then click Retry checks",
                )
              }

              const jobs = (yield* sql.unsafe(
                `SELECT id FROM job_queue WHERE job_attempts < job_retry_limit`,
              )) as readonly { readonly id: string }[]
              expect(jobs).toHaveLength(0)

              const retried = yield* lifecycle.retry(created.id)
              expect(retried.state).toBe("watch_pr_status_checks")
              expect(retried.stepRuns.at(-1)?.status).toBe("queued")

              yield* TestClock.adjust(1_000)
              const afterRetry = yield* claimAndRunPending
              expect(afterRetry._tag).toBe("processed")
              if (afterRetry._tag === "processed") {
                expect(afterRetry.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("routes red checks on a draft to Investigate and after CHECKS_TRIGGERED stays draft until green", () => {
      let watchPhase: "handoff" | "green" = "handoff"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => {
          if (watchPhase === "handoff") {
            return Effect.succeed({
              _tag: "handoff_needed" as const,
              createdAt: new Date(1_008_000),
              headSha: "draft-fix-head",
              headPushedAt: new Date(1_008_000),
              isDraft: true,
            })
          }
          return Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(1_008_000),
            headSha: "draft-fix-head",
            headPushedAt: new Date(1_050_000),
            isDraft: true,
          })
        },
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "checks_triggered" as const,
            handledCheckIds: [],
            checkStartAnchorRecorded: false,
          }),
        markPrReadyForReview: () =>
          Effect.die("Mark PR Ready must wait until the draft is green"),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const sql = yield* SqlClient.SqlClient
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              yield* TestClock.setTime(1_009_000)
              const afterHandoff = yield* claimAndRunPending
              expect(afterHandoff._tag).toBe("processed")
              if (afterHandoff._tag === "processed") {
                expect(afterHandoff.workItem.state).toBe(
                  "investigate_pr_status_checks",
                )
              }

              const investigateAt = 1_050_000
              yield* TestClock.setTime(investigateAt)
              const afterInvestigate = yield* claimAndRunPending
              expect(afterInvestigate._tag).toBe("processed")
              if (afterInvestigate._tag === "processed") {
                expect(afterInvestigate.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              const afterTrigger = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(afterTrigger[0]?.check_start_last_observed_is_draft).toBe(
                1,
              )
              expect(afterTrigger[0]?.check_start_anchor_at).toBe(investigateAt)

              watchPhase = "green"
              yield* TestClock.setTime(investigateAt + 1_000)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterGreen = yield* claimAndRunPending
              expect(afterGreen._tag).toBe("processed")
              if (afterGreen._tag === "processed") {
                expect(afterGreen.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }

              const afterGreenDraft = (yield* sql.unsafe(
                `SELECT check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(
                afterGreenDraft[0]?.check_start_last_observed_is_draft,
              ).toBe(1)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("anchors first Watch of an externally-ready PR after Create PR draft provenance", () => {
      const readyObservedAt = 1_050_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            // Old Last PR Change would already be past the deadline.
            createdAt: new Date(0),
            headSha: "external-before-watch",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        markPrReadyForReview: () =>
          Effect.die("Mark PR Ready must not run when already ready"),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }

              const afterCreatePr = (yield* sql.unsafe(
                `SELECT check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(afterCreatePr[0]?.check_start_last_observed_is_draft).toBe(
                1,
              )

              yield* TestClock.setTime(readyObservedAt)
              const firstWatch = yield* claimAndRunPending
              expect(firstWatch._tag).toBe("processed")
              if (firstWatch._tag === "processed") {
                // Fresh ready-phase anchor blocks Decide despite old Last PR Change.
                expect(firstWatch.workItem.state).toBe("watch_pr_status_checks")
              }

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(anchors[0]?.check_start_anchor_at).toBe(readyObservedAt)
              expect(anchors[0]?.check_start_last_observed_is_draft).toBe(0)

              yield* TestClock.setTime(
                readyObservedAt + CHECK_START_DEADLINE_MS,
              )
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterDeadline = yield* claimAndRunPending
              expect(afterDeadline._tag).toBe("processed")
              if (afterDeadline._tag === "processed") {
                expect(afterDeadline.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("keeps a ready-phase anchor when Mark PR Ready is already-ready idempotent", () => {
      let markReadyCalls = 0
      let prIsDraft: boolean | null = true
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(0),
            headSha: "already-ready-head",
            headPushedAt: new Date(0),
            isDraft: prIsDraft,
          }),
        // GitHub no-op path: step succeeds; subsequent snapshots report ready.
        markPrReadyForReview: () => {
          markReadyCalls += 1
          prIsDraft = false
          return Effect.succeed({ completion: "native" as const })
        },
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* TestClock.adjust(1_000)
              const afterDraftWatch = yield* claimAndRunPending
              expect(afterDraftWatch._tag).toBe("processed")
              if (afterDraftWatch._tag === "processed") {
                expect(afterDraftWatch.workItem.state).toBe(
                  "mark_pr_ready_for_review",
                )
              }

              const markReadyAt = 2_500_000
              yield* TestClock.setTime(markReadyAt)
              const afterMark = yield* claimAndRunPending
              expect(afterMark._tag).toBe("processed")
              if (afterMark._tag === "processed") {
                expect(afterMark.workItem.state).toBe("watch_pr_status_checks")
              }
              expect(markReadyCalls).toBe(1)

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_anchor_head_sha,
                        check_start_last_observed_is_draft
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_anchor_head_sha: string | null
                readonly check_start_last_observed_is_draft: number | null
              }[]
              expect(anchors[0]?.check_start_anchor_at).toBe(markReadyAt)
              expect(anchors[0]?.check_start_anchor_head_sha).toBeNull()
              expect(anchors[0]?.check_start_last_observed_is_draft).toBe(0)

              // Next ready snapshot must not re-enter Mark or rewind the anchor.
              yield* TestClock.setTime(markReadyAt + 1_000)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterReadyWatch = yield* claimAndRunPending
              expect(afterReadyWatch._tag).toBe("processed")
              if (afterReadyWatch._tag === "processed") {
                expect(afterReadyWatch.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }
              expect(markReadyCalls).toBe(1)

              const afterReadyAnchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly { readonly check_start_anchor_at: number | null }[]
              expect(afterReadyAnchors[0]?.check_start_anchor_at).toBe(
                markReadyAt,
              )

              yield* TestClock.setTime(markReadyAt + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const afterDeadline = yield* claimAndRunPending
              expect(afterDeadline._tag).toBe("processed")
              if (afterDeadline._tag === "processed") {
                expect(afterDeadline.workItem.state).toBe("decide_pr_merge")
              }
              expect(markReadyCalls).toBe(1)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("keeps polling when draft status is unknown rather than Decide or Mark Ready", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "succeeded" as const,
            createdAt: new Date(0),
            headSha: "unknown-draft-head",
            headPushedAt: new Date(0),
            isDraft: null,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              yield* TestClock.adjust(1_000)
              const afterWatch = yield* claimAndRunPending
              expect(afterWatch._tag).toBe("processed")
              if (afterWatch._tag === "processed") {
                expect(afterWatch.workItem.state).toBe("watch_pr_status_checks")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it.each([
      { outcomes: ["green", "green"], handoff: "green" },
      { outcomes: ["green", "red"], handoff: "red" },
      { outcomes: [], handoff: null },
    ] as const)(
      "exposes a $handoff Status Check Handoff before and after it is handled",
      ({ outcomes, handoff }) =>
        runWithSteps(
          {
            ...successfulSteps,
            watchPrStatusChecks: () =>
              Effect.succeed(watchResult("handoff_needed")),
            investigatePrStatusChecks: () =>
              Effect.succeed({
                _tag: "processed",
                handledCheckIds: outcomes.map((_, index) => `psc-${index}`),
              }),
          },
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            const sql = yield* SqlClient.SqlClient
            const { repository, issue } = yield* seedActionableIssue
            const created = yield* lifecycle.implementNow(
              repository.id,
              issue.nativeId,
            )
            for (let index = 0; index < 8; index += 1) {
              yield* claimAndRunPending
            }
            yield* forgetCreatePrDraftProvenance(created.id)
            for (const [index, outcome] of outcomes.entries()) {
              yield* sql.unsafe(
                `INSERT INTO pr_status_check (
                   id, work_item_id, external_id, name, outcome,
                   handled_at, observed_at, created_at, updated_at
                 ) VALUES (?, ?, ?, 'check', ?, NULL, 1, 1, 1)`,
                [`psc-${index}`, created.id, `checkrun:${index}`, outcome],
              )
            }
            yield* claimAndRunPending

            const queued = yield* lifecycle.getWorkItem(created.id)
            expect(queued.state).toBe("investigate_pr_status_checks")
            expect(queued.pendingStatusCheckHandoff).toBe(handoff)
            expect(queued.stepRuns.at(-1)?.statusCheckHandoff).toBeNull()

            yield* claimAndRunPending
            const handled = yield* lifecycle.getWorkItem(created.id)
            expect(handled.pendingStatusCheckHandoff).toBeNull()
            expect(
              handled.stepRuns.find(
                (run) => run.step === "investigate_pr_status_checks",
              ),
            ).toMatchObject({
              status: "succeeded",
              statusCheckHandoff: handoff,
            })
          }),
        ),
    )

    it("rechecks pending PR checks after 30 seconds and hands failed checks to a human when requested", () => {
      const statuses = [
        watchResult("pending"),
        watchResult("handoff_needed"),
      ] as const
      let statusIndex = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(
            statuses[statusIndex++] ?? watchResult("handoff_needed"),
          ),
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: "A repository owner must approve the workflow",
            handledCheckIds: ["psc-needs-human"],
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const pending = yield* claimAndRunPending
          expect(pending._tag).toBe("processed")
          if (pending._tag === "processed") {
            expect(pending.workItem.state).toBe("watch_pr_status_checks")
            expect(pending.workItem.stepRuns.at(-2)?.status).toBe("succeeded")
            expect(pending.workItem.stepRuns.at(-1)?.status).toBe("queued")
          }

          const delayed = (yield* sql.unsafe(
            `SELECT available_at, created_at FROM job_queue`,
          )) as readonly {
            readonly available_at: number
            readonly created_at: number
          }[]
          expect(delayed).toHaveLength(1)
          expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(30_000)

          yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
          const failed = yield* claimAndRunPending
          expect(failed._tag).toBe("processed")
          if (failed._tag === "processed") {
            expect(failed.workItem.state).toBe("investigate_pr_status_checks")
            const investigation = failed.workItem.stepRuns.at(-1)!
            const preceding = failed.workItem.stepRuns.at(-2)!
            const tiedQueuedAt = investigation.queuedAt.getTime()
            yield* sql.unsafe(
              `UPDATE step_run SET queued_at = ? WHERE id IN (?, ?)`,
              [tiedQueuedAt, investigation.id, preceding.id],
            )
            yield* sql.unsafe(`UPDATE step_run SET id = ? WHERE id = ?`, [
              "srun-ZZZZZZZZZZZZZZZZZZZZZZZZZZ",
              preceding.id,
            ])
          }

          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES ('psc-needs-human', ?, 'checkrun:needs-human', 'deploy', 'red', NULL, ?, ?, ?)`,
            [created.id, now, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES ('psc-other-handoff', ?, 'checkrun:other', 'test', 'green', NULL, ?, ?, ?)`,
            [created.id, now, now, now],
          )

          const investigated = yield* claimAndRunPending
          expect(investigated._tag).toBe("processed")
          if (investigated._tag === "processed") {
            expect(investigated.workItem.state).toBe("needs_human")
            expect(investigated.workItem.failureCode).toBe("needs_human")
            expect(investigated.workItem.failureMessage).toBe(
              "A repository owner must approve the workflow",
            )
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          const blocked = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )
          expect(blocked).toBeInstanceOf(UnfinishedWorkItemExistsError)

          const handledChecks = (yield* sql.unsafe(
            `SELECT id, handled_at, handled_by_step_run_id
             FROM pr_status_check
             WHERE id IN ('psc-needs-human', 'psc-other-handoff')
             ORDER BY id`,
          )) as readonly {
            readonly id: string
            readonly handled_at: number | null
            readonly handled_by_step_run_id: string | null
          }[]
          const targetCheck = handledChecks.find(
            (check) => check.id === "psc-needs-human",
          )
          expect(targetCheck?.handled_at).not.toBeNull()
          expect(targetCheck?.handled_by_step_run_id).toBe(
            final.stepRuns.at(-1)?.id,
          )
          yield* sql.unsafe(
            `UPDATE pr_status_check
             SET handled_at = ?,
                 handled_by_step_run_id = ?,
                 updated_at = ?
             WHERE id = 'psc-other-handoff'`,
            [
              targetCheck!.handled_at,
              created.stepRuns[0]?.id,
              targetCheck!.handled_at,
            ],
          )

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("investigate_pr_status_checks")
          expect(retried.failureCode).toBeNull()
          expect(retried.failureMessage).toBeNull()
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "investigate_pr_status_checks",
            status: "queued",
          })
          const reopenedChecks = (yield* sql.unsafe(
            `SELECT id, handled_at, handled_by_step_run_id
             FROM pr_status_check
             WHERE id IN ('psc-needs-human', 'psc-other-handoff')
             ORDER BY id`,
          )) as readonly {
            readonly id: string
            readonly handled_at: number | null
            readonly handled_by_step_run_id: string | null
          }[]
          expect(
            reopenedChecks.find((check) => check.id === "psc-needs-human"),
          ).toMatchObject({ handled_at: null, handled_by_step_run_id: null })
          expect(
            reopenedChecks.find((check) => check.id === "psc-other-handoff"),
          ).toMatchObject({
            handled_at: targetCheck!.handled_at,
            handled_by_step_run_id: created.stepRuns[0]?.id,
          })
        }),
      )
    })

    it("enters Needs Human when automated review rerun budget is exhausted and releases the Worker Slot", () => {
      const checkId = "psc-rerun-exhausted"
      const reason =
        'Automated review workflow "Claude Code Review" hit the autonomous rerun limit (3); inspect or run that GitHub review workflow or check manually, then Retry checks.'
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(watchResult("handoff_needed")),
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason,
            handledCheckIds: [checkId],
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const watched = yield* claimAndRunPending
          expect(watched._tag).toBe("processed")
          if (watched._tag === "processed") {
            expect(watched.workItem.state).toBe("investigate_pr_status_checks")
          }

          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES (?, ?, 'actions-job:review', 'Claude Code Review/claude-review', 'green', NULL, ?, ?, ?)`,
            [checkId, created.id, now, now, now],
          )

          const investigated = yield* claimAndRunPending
          expect(investigated._tag).toBe("processed")
          if (investigated._tag === "processed") {
            expect(investigated.workItem.state).toBe("needs_human")
            expect(investigated.workItem.failureMessage).toBe(reason)
            expect(investigated.workItem.holdsWorkerSlot).toBe(false)
          }

          const checks = (yield* sql.unsafe(
            `SELECT handled_at FROM pr_status_check WHERE id = ?`,
            [checkId],
          )) as readonly { handled_at: number | null }[]
          expect(checks[0]?.handled_at).not.toBeNull()

          const queued = (yield* sql.unsafe(
            `SELECT COUNT(*) AS count FROM job_queue`,
          )) as readonly { count: number }[]
          expect(Number(queued[0]?.count)).toBe(0)
        }),
      )
    })

    it("persists green-no-review-evidence reason when Investigate skips the Agent Turn", () => {
      const checkId = "psc-green-no-review"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(watchResult("handoff_needed")),
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "processed",
            handledCheckIds: [checkId],
            reasonCode: STEP_RUN_REASON.greenNoReviewEvidence,
            reasonNote: "green-no-review-evidence",
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const watched = yield* claimAndRunPending
          expect(watched._tag).toBe("processed")
          if (watched._tag === "processed") {
            expect(watched.workItem.state).toBe("investigate_pr_status_checks")
          }

          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES (?, ?, 'actions-job:green-ci', 'lint', 'green', NULL, ?, ?, ?)`,
            [checkId, created.id, now, now, now],
          )

          const investigated = yield* claimAndRunPending
          expect(investigated._tag).toBe("processed")
          if (investigated._tag === "processed") {
            expect(investigated.workItem.state).toBe("watch_pr_status_checks")
          }

          const checks = (yield* sql.unsafe(
            `SELECT handled_at FROM pr_status_check WHERE id = ?`,
            [checkId],
          )) as readonly { handled_at: number | null }[]
          expect(checks[0]?.handled_at).not.toBeNull()

          const stepRuns = (yield* sql.unsafe(
            `SELECT reason_code, reason_message
             FROM step_run
             WHERE work_item_id = ? AND step = 'investigate_pr_status_checks'
             ORDER BY queued_at DESC LIMIT 1`,
            [created.id],
          )) as readonly {
            readonly reason_code: string | null
            readonly reason_message: string | null
          }[]
          expect(stepRuns[0]?.reason_code).toBe("green-no-review-evidence")
          expect(stepRuns[0]?.reason_message).toBe("green-no-review-evidence")
        }),
      )
    })

    it("returns PROCESSED investigation to Watch immediately without resetting the Check-Start Anchor", () => {
      const checkId = "psc-processed-noop"
      const priorAnchorAt = 1_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(watchResult("handoff_needed")),
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "processed",
            handledCheckIds: [checkId],
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const watched = yield* claimAndRunPending
          expect(watched._tag).toBe("processed")
          if (watched._tag === "processed") {
            expect(watched.workItem.state).toBe("investigate_pr_status_checks")
          }

          const now = Date.now()
          yield* sql.unsafe(
            `UPDATE work_item
             SET check_start_anchor_at = ?, updated_at = ?
             WHERE id = ?`,
            [priorAnchorAt, now, created.id],
          )
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES (?, ?, 'checkrun:processed-noop', 'lint', 'green', NULL, ?, ?, ?)`,
            [checkId, created.id, now, now, now],
          )

          const investigated = yield* claimAndRunPending
          expect(investigated._tag).toBe("processed")
          if (investigated._tag === "processed") {
            expect(investigated.workItem.state).toBe("watch_pr_status_checks")
            expect(investigated.workItem.failureMessage).toBeNull()
          }

          const checks = (yield* sql.unsafe(
            `SELECT handled_at, handled_by_step_run_id
             FROM pr_status_check
             WHERE id = ?`,
            [checkId],
          )) as readonly {
            readonly handled_at: number | null
            readonly handled_by_step_run_id: string | null
          }[]
          expect(checks[0]?.handled_at).not.toBeNull()

          const delayed = (yield* sql.unsafe(
            `SELECT available_at, created_at FROM job_queue`,
          )) as readonly { available_at: number; created_at: number }[]
          expect(delayed).toHaveLength(1)
          expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(0)

          const anchors = (yield* sql.unsafe(
            `SELECT check_start_anchor_at FROM work_item WHERE id = ?`,
            [created.id],
          )) as readonly { readonly check_start_anchor_at: number | null }[]
          expect(anchors[0]?.check_start_anchor_at).toBe(priorAnchorAt)
        }),
      )
    })

    const checkDelayedWatch = (
      backgroundCommit: "tools" | "direct" | "steered" | undefined,
    ) =>
      withOpenCodeHandoffReplay(
        {
          sessionId: "ses_test_implement_session",
          reply: [
            "Queued a replacement execution.\nREADY_FOR_AGENT_RESULT: CHECKS_TRIGGERED",
          ],
          backgroundCommit,
          backgroundReplies: backgroundCommit
            ? []
            : ["Twenty local scenarios passed."],
        },
        async (replay) => {
          const checkId = "psc-checks-triggered"
          const priorAnchorAt = 1_000
          const investigateAt = 50_000
          const steps = Layer.effect(
            LifecycleSteps,
            Effect.gen(function* () {
              const services = yield* Effect.context<
                | DbService
                | SqlClient.SqlClient
                | ActiveAgentBackend
                | GitHubService
              >()
              return LifecycleSteps.of({
                ...successfulSteps,
                createWorktree: () =>
                  Effect.succeed({
                    worktreePath: replay.cwd,
                    startingCommitOid: "abc123",
                  }),
                watchPrStatusChecks: () =>
                  Effect.succeed(watchResult("handoff_needed")),
                investigatePrStatusChecks: (context) =>
                  investigatePrStatusChecks(context).pipe(
                    Effect.provideContext(services),
                    Effect.provide(
                      Layer.merge(replay.layer, disabledKeymaxxerLayer),
                    ),
                  ),
              })
            }),
          )

          await Effect.runPromise(
            Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  yield* TestClock.setTime(0)
                  const lifecycle = yield* WorkItemLifecycle
                  const sql = yield* SqlClient.SqlClient
                  const { repository, issue } = yield* seedActionableIssue
                  const created = yield* lifecycle.implementNow(
                    repository.id,
                    issue.nativeId,
                  )

                  for (let index = 0; index < 8; index += 1) {
                    yield* claimAndRunPending
                  }
                  yield* forgetCreatePrDraftProvenance(created.id)

                  const watched = yield* claimAndRunPending
                  expect(watched._tag).toBe("processed")
                  if (watched._tag === "processed") {
                    expect(watched.workItem.state).toBe(
                      "investigate_pr_status_checks",
                    )
                  }

                  yield* TestClock.setTime(investigateAt)
                  yield* sql.unsafe(
                    `UPDATE work_item
                 SET check_start_anchor_at = ?, updated_at = ?
                 WHERE id = ?`,
                    [priorAnchorAt, investigateAt, created.id],
                  )
                  yield* sql.unsafe(
                    `INSERT INTO pr_status_check (
                   id, work_item_id, external_id, name, outcome,
                   handled_at, observed_at, created_at, updated_at
                 ) VALUES (?, ?, 'checkrun:triggered', 'lint', 'red', NULL, ?, ?, ?)`,
                    [
                      checkId,
                      created.id,
                      investigateAt,
                      investigateAt,
                      investigateAt,
                    ],
                  )

                  const investigated = yield* claimAndRunPending
                  expect(investigated._tag).toBe("processed")
                  if (investigated._tag === "processed") {
                    expect(investigated.workItem.state).toBe(
                      "watch_pr_status_checks",
                    )
                  }

                  const checks = (yield* sql.unsafe(
                    `SELECT handled_at FROM pr_status_check WHERE id = ?`,
                    [checkId],
                  )) as readonly { readonly handled_at: number | null }[]
                  expect(checks[0]?.handled_at).not.toBeNull()

                  const delayed = (yield* sql.unsafe(
                    `SELECT available_at, created_at FROM job_queue`,
                  )) as readonly {
                    available_at: number
                    created_at: number
                  }[]
                  expect(delayed).toHaveLength(1)
                  expect(
                    delayed[0]!.available_at - delayed[0]!.created_at,
                  ).toBe(30_000)

                  const anchors = (yield* sql.unsafe(
                    `SELECT check_start_anchor_at FROM work_item WHERE id = ?`,
                    [created.id],
                  )) as readonly {
                    readonly check_start_anchor_at: number | null
                  }[]
                  expect(anchors[0]?.check_start_anchor_at).toBe(investigateAt)
                }),
                makeTestLayer(steps).pipe(
                  Layer.provideMerge(TestClock.layer()),
                ),
              ),
            ),
          )
          expect(await replay.prompts()).toHaveLength(1)
        },
      )
    it.each([undefined, "tools", "direct", "steered"] as const)(
      "returns to delayed Watch once after CHECKS_TRIGGERED (background commit: %s)",
      checkDelayedWatch,
    )

    it("retires completed checks atomically when conflict resolution is queued and returns to delayed Watch", () => {
      const checkId = "psc-conflict-retired"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "conflict",
            retiredCheckIds: [checkId],
            ...settledTiming,
          }),
        resolvePrMergeConflict: () => Effect.succeed({ _tag: "processed" }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES (?, ?, 'checkrun:conflict', 'lint', 'red', NULL, ?, ?, ?)`,
            [checkId, created.id, now, now, now],
          )

          // 8 steps reach Create PR; this claim runs Watch → conflict.
          const watched = yield* claimAndRunPending
          expect(watched._tag).toBe("processed")
          if (watched._tag === "processed") {
            expect(watched.workItem.state).toBe("resolve_pr_merge_conflict")
            expect(watched.workItem.stepRuns.at(-1)?.step).toBe(
              "resolve_pr_merge_conflict",
            )
          }
          const checks = (yield* sql.unsafe(
            `SELECT handled_at FROM pr_status_check WHERE id = ?`,
            [checkId],
          )) as readonly { handled_at: number | null }[]
          expect(checks[0]?.handled_at).not.toBeNull()

          const resolved = yield* claimAndRunPending
          expect(resolved._tag).toBe("processed")
          if (resolved._tag === "processed") {
            expect(resolved.workItem.state).toBe("watch_pr_status_checks")
          }
          const delayed = (yield* sql.unsafe(
            `SELECT available_at, created_at FROM job_queue`,
          )) as readonly { available_at: number; created_at: number }[]
          expect(delayed).toHaveLength(1)
          expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(30_000)
        }),
      )
    })

    it("moves a merge conflict requiring human intervention to Needs Human", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "conflict",
            retiredCheckIds: [],
            ...settledTiming,
          }),
        resolvePrMergeConflict: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: "The conflict requires a product decision",
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          for (let index = 0; index < 9; index += 1) {
            yield* claimAndRunPending
          }
          const resolved = yield* claimAndRunPending
          expect(resolved._tag).toBe("processed")
          if (resolved._tag === "processed") {
            expect(resolved.workItem.state).toBe("needs_human")
            expect(resolved.workItem.failureMessage).toBe(
              "The conflict requires a product decision",
            )
          }
        }),
      )
    })

    it("leaves handed-off checks unhandled when the lifecycle transition rolls back", () => {
      const checkId = "psc-transition-rollback"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(watchResult("handoff_needed")),
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: "A repository owner must approve the workflow",
            handledCheckIds: [checkId],
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 9; index += 1) {
            yield* claimAndRunPending
          }

          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES (?, ?, 'checkrun:rollback', 'deploy', 'red', NULL, ?, ?, ?)`,
            [checkId, created.id, now, now, now],
          )
          yield* sql.unsafe(
            `CREATE TRIGGER fail_investigate_transition
             BEFORE UPDATE ON work_item
             WHEN OLD.state = 'investigate_pr_status_checks'
             BEGIN
               SELECT RAISE(ABORT, 'injected transition failure');
             END`,
          )

          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isNone(claimed)) {
            return yield* Effect.die("expected an investigation job")
          }
          const payload = claimed.value.payload as { stepRunId: string }
          const result = yield* Effect.result(
            lifecycle.runStep(payload.stepRunId),
          )
          expect(Result.isFailure(result)).toBe(true)

          const checks = (yield* sql.unsafe(
            `SELECT handled_at FROM pr_status_check WHERE id = ?`,
            [checkId],
          )) as readonly { readonly handled_at: number | null }[]
          expect(checks[0]?.handled_at).toBeNull()
        }),
      )
    })

    it("defers green handoffs while aggregate is pending and investigates once after settle", () => {
      // Mirrors staggered green completion: Watch keeps polling while pending,
      // then one settled handoff, then success after investigation.
      const watchStatuses = [
        watchResult("pending"),
        watchResult("pending"),
        watchResult("handoff_needed"),
        watchResult("succeeded"),
      ] as const
      let watchIndex = 0
      let investigations = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(
            watchStatuses[watchIndex++] ?? watchResult("succeeded"),
          ),
        investigatePrStatusChecks: () => {
          investigations += 1
          return Effect.succeed({
            _tag: "processed" as const,
            handledCheckIds: [],
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const firstPending = yield* claimAndRunPending
          expect(firstPending._tag).toBe("processed")
          if (firstPending._tag === "processed") {
            expect(firstPending.workItem.state).toBe("watch_pr_status_checks")
          }
          expect(investigations).toBe(0)

          yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
          const secondPending = yield* claimAndRunPending
          expect(secondPending._tag).toBe("processed")
          if (secondPending._tag === "processed") {
            expect(secondPending.workItem.state).toBe("watch_pr_status_checks")
          }
          expect(investigations).toBe(0)

          yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
          const handoff = yield* claimAndRunPending
          expect(handoff._tag).toBe("processed")
          if (handoff._tag === "processed") {
            expect(handoff.workItem.state).toBe("investigate_pr_status_checks")
          }

          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.state).toBe(
              "watch_pr_status_checks",
            )
          }
          expect(investigations).toBe(1)

          yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
          const ready = yield* claimAndRunPending
          expect(ready._tag).toBe("processed")
          if (ready._tag === "processed") {
            expect(ready.workItem.state).toBe("decide_pr_merge")
          }
          expect(investigations).toBe(1)
        }),
      )
    })

    it("stops retryably when investigation cannot recover red checks", () => {
      const checkId = "psc-unresolved-red"
      const failureMessage =
        "Manual fixing may be required. ActionLint failed twice on GitHub 503; restart did not help. Please fix or rerun the checks on GitHub, then click Retry checks."
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(watchResult("handoff_needed")),
        investigatePrStatusChecks: () =>
          Effect.fail(
            new PrStatusChecksUnresolvedError({ message: failureMessage }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          for (let index = 0; index < 8; index += 1) {
            yield* claimAndRunPending
          }
          yield* forgetCreatePrDraftProvenance(created.id)

          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO pr_status_check (
               id, work_item_id, external_id, name, outcome,
               handled_at, observed_at, created_at, updated_at
             ) VALUES (?, ?, 'checkrun:unresolved', 'ActionLint', 'red', NULL, ?, ?, ?)`,
            [checkId, created.id, now, now, now],
          )

          const handoff = yield* claimAndRunPending
          expect(handoff._tag).toBe("processed")
          if (handoff._tag === "processed") {
            expect(handoff.workItem.state).toBe("investigate_pr_status_checks")
          }

          const investigated = yield* claimAndRunPending
          expect(investigated._tag).toBe("processed")
          if (investigated._tag === "processed") {
            expect(investigated.workItem.state).toBe(
              "investigate_pr_status_checks",
            )
            expect(investigated.workItem.failureCode).toBeNull()
            expect(investigated.workItem.failureMessage).toBeNull()
            expect(investigated.workItem.holdsWorkerSlot).toBe(false)
            const investigateRun = investigated.workItem.stepRuns.find(
              (run) => run.step === "investigate_pr_status_checks",
            )
            expect(investigateRun?.status).toBe("failed")
            expect(investigateRun?.reasonCode).toBe(
              STEP_RUN_REASON.prStatusChecksUnresolved,
            )
            expect(investigateRun?.reasonMessage).toBe(failureMessage)
          }

          const checks = (yield* sql.unsafe(
            `SELECT handled_at FROM pr_status_check WHERE id = ?`,
            [checkId],
          )) as readonly { readonly handled_at: number | null }[]
          expect(checks[0]?.handled_at).toBeNull()

          const jobs = (yield* sql.unsafe(
            `SELECT id FROM job_queue WHERE job_attempts < job_retry_limit`,
          )) as readonly { readonly id: string }[]
          expect(jobs).toHaveLength(0)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("investigate_pr_status_checks")
          expect(final.failureCode).toBeNull()
        }),
      )
    })

    it("fails retryably at the Check-Start Deadline when aggregate stays failed with no unhandled execution", () => {
      const anchorInstant = 1_008_000
      const tags = ["failed", "failed", "succeeded"] as const
      let statusIndex = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => {
          const tag = tags[statusIndex++] ?? "failed"
          if (tag === "succeeded") {
            return Effect.succeed(watchResult("succeeded"))
          }
          return Effect.succeed({
            _tag: tag,
            createdAt: new Date(anchorInstant),
            headSha: "failed-head",
            headPushedAt: new Date(anchorInstant),
            isDraft: false,
          })
        },
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(1_000_000)
              const sql = yield* SqlClient.SqlClient
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* TestClock.adjust(1_000)
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              // First failed poll establishes the anchor and requeues until deadline.
              yield* TestClock.setTime(anchorInstant)
              const beforeDeadline = yield* claimAndRunPending
              expect(beforeDeadline._tag).toBe("processed")
              if (beforeDeadline._tag === "processed") {
                expect(beforeDeadline.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              const delayed = (yield* sql.unsafe(
                `SELECT available_at, created_at FROM job_queue`,
              )) as readonly {
                readonly available_at: number
                readonly created_at: number
              }[]
              expect(delayed).toHaveLength(1)
              expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(
                30_000,
              )

              yield* TestClock.setTime(anchorInstant + CHECK_START_DEADLINE_MS)
              yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
              const stopped = yield* claimAndRunPending
              expect(stopped._tag).toBe("processed")
              if (stopped._tag === "processed") {
                expect(stopped.workItem.state).toBe("watch_pr_status_checks")
                expect(stopped.workItem.failureCode).toBeNull()
                expect(stopped.workItem.failureMessage).toBeNull()
                expect(stopped.workItem.holdsWorkerSlot).toBe(false)
                expect(stopped.workItem.stepRuns.at(-1)?.status).toBe("failed")
                expect(stopped.workItem.stepRuns.at(-1)?.reasonCode).toBe(
                  STEP_RUN_REASON.prStatusChecksUnresolved,
                )
                expect(
                  stopped.workItem.stepRuns.at(-1)?.reasonMessage,
                ).toContain(
                  "fix or rerun the checks on the pull request, then click Retry checks",
                )
              }

              const jobs = (yield* sql.unsafe(
                `SELECT id FROM job_queue WHERE job_attempts < job_retry_limit`,
              )) as readonly { readonly id: string }[]
              expect(jobs).toHaveLength(0)

              const retried = yield* lifecycle.retry(created.id)
              expect(retried.state).toBe("watch_pr_status_checks")
              expect(retried.stepRuns.at(-1)?.status).toBe("queued")

              yield* TestClock.adjust(1_000)
              const ready = yield* claimAndRunPending
              expect(ready._tag).toBe("processed")
              if (ready._tag === "processed") {
                expect(ready.workItem.state).toBe("decide_pr_merge")
              }
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("keeps a pre-recorded Check-Start Anchor after CHECKS_TRIGGERED with checkStartAnchorRecorded", () => {
      const checkId = "psc-authorized-rerun"
      const priorAnchorAt = 2_000
      const triggerAt = 70_000
      const investigateAt = 80_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed(watchResult("handoff_needed")),
        investigatePrStatusChecks: () =>
          Effect.succeed({
            _tag: "checks_triggered" as const,
            handledCheckIds: [checkId],
            // Simulates authorized review rerun that already wrote the anchor.
            checkStartAnchorRecorded: true,
          }),
      }

      return Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(0)
              const sql = yield* SqlClient.SqlClient
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (let index = 0; index < 8; index += 1) {
                yield* claimAndRunPending
              }
              yield* forgetCreatePrDraftProvenance(created.id)

              const handoff = yield* claimAndRunPending
              expect(handoff._tag).toBe("processed")
              if (handoff._tag === "processed") {
                expect(handoff.workItem.state).toBe(
                  "investigate_pr_status_checks",
                )
              }

              yield* TestClock.setTime(investigateAt)
              yield* sql.unsafe(
                `UPDATE work_item
                 SET check_start_anchor_at = ?,
                     check_start_anchor_head_sha = 'rerun-head',
                     updated_at = ?
                 WHERE id = ?`,
                [triggerAt, investigateAt, created.id],
              )
              yield* sql.unsafe(
                `INSERT INTO pr_status_check (
                   id, work_item_id, external_id, name, outcome,
                   handled_at, observed_at, created_at, updated_at
                 ) VALUES (?, ?, 'actions-job:review-rerun', 'review', 'green', NULL, ?, ?, ?)`,
                [
                  checkId,
                  created.id,
                  investigateAt,
                  investigateAt,
                  investigateAt,
                ],
              )

              const afterInvestigate = yield* claimAndRunPending
              expect(afterInvestigate._tag).toBe("processed")
              if (afterInvestigate._tag === "processed") {
                expect(afterInvestigate.workItem.state).toBe(
                  "watch_pr_status_checks",
                )
              }

              const delayed = (yield* sql.unsafe(
                `SELECT available_at, created_at FROM job_queue`,
              )) as readonly {
                readonly available_at: number
                readonly created_at: number
              }[]
              expect(delayed).toHaveLength(1)
              expect(delayed[0]!.available_at - delayed[0]!.created_at).toBe(
                30_000,
              )

              const anchors = (yield* sql.unsafe(
                `SELECT check_start_anchor_at, check_start_anchor_head_sha
                 FROM work_item WHERE id = ?`,
                [created.id],
              )) as readonly {
                readonly check_start_anchor_at: number | null
                readonly check_start_anchor_head_sha: string | null
              }[]
              // Must retain the trigger-time anchor, not step-completion time.
              expect(anchors[0]?.check_start_anchor_at).toBe(triggerAt)
              expect(anchors[0]?.check_start_anchor_head_sha).toBe("rerun-head")
              expect(anchors[0]?.check_start_anchor_at).not.toBe(investigateAt)
              expect(anchors[0]?.check_start_anchor_at).not.toBe(priorAnchorAt)
            }),
            makeTestLayer(steps).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("stops polling when the PR is closed without merging", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () => Effect.succeed(watchResult("closed")),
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
          for (let index = 0; index < 9; index += 1) {
            yield* claimAndRunPending
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          expect(final.failureMessage).toBe(
            "The pull request was closed before its status checks succeeded",
          )
        }),
      )
    })

    it("supplies worktree path, session, model, and variant to later handlers", () => {
      const seen: LifecycleStepContext[] = []
      const recordingSteps: LifecycleStepsShape = {
        createWorktree: (context) => {
          seen.push(context)
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/recorded",
            startingCommitOid: "abc123",
          })
        },
        installDependencies: (context) => {
          seen.push(context)
          return Effect.void
        },
        implement: (context) => {
          seen.push(context)
          return Effect.succeed("ses_recorded")
        },
        assessChanges: (context) => {
          seen.push(context)
          return Effect.succeed({ _tag: "changes" as const })
        },
        preCommit: (context) => {
          seen.push(context)
          return Effect.void
        },
        review: (context) => {
          seen.push(context)
          return Effect.succeed({ _tag: "clean" as const })
        },
        commit: (context) => {
          seen.push(context)
          return Effect.succeed({
            completion: "native" as const,
            publicationTitle: "feat: test",
            publicationBody: "Why\n\nCloses #1",
          })
        },
        createPr: (context) => {
          seen.push(context)
          return Effect.succeed({
            pullRequestNumber: 101,
            completion: "native" as const,
            publicationTitle: "feat: test",
            publicationBody: "Why\n\nCloses #1",
          })
        },
        watchPrStatusChecks: (context) => {
          seen.push(context)
          return Effect.succeed(watchResult("succeeded"))
        },
        resolvePrMergeConflict: () => Effect.succeed({ _tag: "processed" }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
        markPrReadyForReview: (context) => {
          seen.push(context)
          return Effect.succeed({ completion: "native" as const })
        },
        decidePrMerge: (context) => {
          seen.push(context)
          return Effect.succeed({ _tag: "clanker_merge" })
        },
        mergePr: (context) => {
          seen.push(context)
          return Effect.succeed({ _tag: "merged" as const })
        },
        closeIssue: () => Effect.void,
        localCleanup: (context) => {
          seen.push(context)
          return Effect.void
        },
        removeWorktree: () => Effect.void,
      }

      return runWithSteps(
        recordingSteps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })

          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          const wi = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          const workItemId = wi[0]!.id
          yield* driveThroughCreatePrAlreadyReady(workItemId)
          for (let index = 0; index < 4; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          // Mark Ready is skipped when the PR snapshot is already ready.
          expect(seen).toHaveLength(12)
          expect(seen[0]!.worktreePath).toBeNull()
          expect(seen[0]!.sessionId).toBeNull()
          expect(seen[0]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[0]!.thinkingLevel).toBe("high")

          expect(seen[1]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[1]!.sessionId).toBeNull()

          expect(seen[2]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[2]!.sessionId).toBeNull()
          expect(seen[2]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[2]!.thinkingLevel).toBe("high")

          expect(seen[3]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[3]!.startingCommitOid).toBe("abc123")
          expect(seen[3]!.sessionId).toBe("ses_recorded")
          expect(seen[3]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[3]!.thinkingLevel).toBe("high")

          expect(seen[4]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[4]!.sessionId).toBe("ses_recorded")
          expect(seen[4]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[4]!.thinkingLevel).toBe("high")

          expect(seen[5]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[5]!.sessionId).toBe("ses_recorded")
          expect(seen[5]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[5]!.thinkingLevel).toBe("high")

          expect(seen[6]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[6]!.sessionId).toBe("ses_recorded")
          expect(seen[6]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[6]!.thinkingLevel).toBe("high")
          expect(seen[7]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[7]!.sessionId).toBe("ses_recorded")
          expect(seen[8]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[8]!.sessionId).toBe("ses_recorded")
          expect(seen[9]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[9]!.sessionId).toBe("ses_recorded")
          expect(seen[10]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[10]!.sessionId).toBe("ses_recorded")
          expect(seen[11]!.worktreePath).toBe("/tmp/worktrees/recorded")
          expect(seen[11]!.sessionId).toBe("ses_recorded")
        }),
      )
    })

    it("uses freshly resolved models on the next turn after settings change", () => {
      const seen: LifecycleStepContext[] = []
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: (context) => {
          seen.push(context)
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/model-switch",
            startingCommitOid: "abc123",
          })
        },
        installDependencies: (context) => {
          seen.push(context)
          return Effect.void
        },
        implement: (context) => {
          seen.push(context)
          return Effect.succeed("ses_model_switch")
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* claimAndRunPending
          expect(seen).toHaveLength(1)
          expect(seen[0]!.model).toBe("anthropic/claude-sonnet-4-5")
          expect(seen[0]!.thinkingLevel).toBe("high")
          expect(seen[0]!.reviewModel).toBe("anthropic/claude-opus-4-6")
          expect(seen[0]!.reviewThinkingLevel).toBe("max")

          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/gpt-5",
            defaultThinkingLevel: "low",
            reviewModel: "opencode/gpt-5-pro",
            reviewThinkingLevel: "medium",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })

          yield* claimAndRunPending
          expect(seen).toHaveLength(2)
          expect(seen[1]!.model).toBe("opencode/gpt-5")
          expect(seen[1]!.thinkingLevel).toBe("low")
          expect(seen[1]!.reviewModel).toBe("opencode/gpt-5-pro")
          expect(seen[1]!.reviewThinkingLevel).toBe("medium")

          yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: repository.paused,
            defaultModel: "anthropic/claude-haiku-4-5",
            defaultThinkingLevel: "max",
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: repository.mergePolicy,
            includeAllIssueAuthors: repository.includeAllIssueAuthors,
            waitForReadyForReviewChecks: repository.waitForReadyForReviewChecks,
          })

          yield* claimAndRunPending
          expect(seen).toHaveLength(3)
          expect(seen[2]!.model).toBe("anthropic/claude-haiku-4-5")
          expect(seen[2]!.thinkingLevel).toBe("max")
          expect(seen[2]!.reviewModel).toBe("opencode/gpt-5-pro")
          expect(seen[2]!.reviewThinkingLevel).toBe("medium")

          const workItem = yield* lifecycle.getWorkItem(created.id)
          expect(workItem.state).toBe("assess_changes")
          expect(workItem.sessionId).toBe("ses_model_switch")
        }),
      )
    })

    it("hands high-risk merge decisions to a human", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        decidePrMerge: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: "Touches authentication secrets",
          }),
        mergePr: () => Effect.die("merge must not run after needs_human"),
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 2; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          expect(final.failureCode).toBe("needs_human")
          expect(final.failureMessage).toBe("Touches authentication secrets")
        }),
      )
    })

    it("resumes local cleanup after human merge of a Decide PR Merge handoff", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        decidePrMerge: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
          }),
        mergePr: () =>
          Effect.die("merge must not run after human merge resume"),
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 2; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const needsHuman = yield* lifecycle.getWorkItem(created.id)
          expect(needsHuman.state).toBe("needs_human")

          const resumed = yield* lifecycle.continueAfterHumanPrOutcome(
            created.id,
            "merged",
          )
          expect(resumed.state).toBe("local_cleanup")
          expect(resumed.failureCode).toBeNull()
          expect(resumed.failureMessage).toBeNull()

          yield* makeQueuedJobsAvailable
          const afterCleanup = yield* claimAndRunPending
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.state).toBe("complete")
            expect(afterCleanup.workItem.worktreePath).toBeNull()
            expect(
              afterCleanup.workItem.stepRuns.map((run) => [
                run.step,
                run.status,
              ]),
            ).toContainEqual(["local_cleanup", "succeeded"])
            expect(
              afterCleanup.workItem.stepRuns.some(
                (run) => run.step === "merge_pr",
              ),
            ).toBe(false)
          }
        }),
      )
    })

    it("supersedes a queued Watch PR Status Checks Step Run when the PR is merged", () => {
      return runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          const watching = yield* lifecycle.getWorkItem(created.id)
          expect(watching.state).toBe("watch_pr_status_checks")
          expect(watching.pullRequestNumber).toBe(101)

          const advanced = yield* lifecycle.continueAfterHumanPrOutcome(
            created.id,
            "merged",
          )
          expect(advanced.state).toBe("local_cleanup")
          const cancelled = advanced.stepRuns.find(
            (run) =>
              run.step === "watch_pr_status_checks" &&
              run.status === "cancelled",
          )
          expect(cancelled).toBeDefined()
          expect(cancelled?.reasonCode).toBe(STEP_RUN_REASON.prMerged)

          yield* makeQueuedJobsAvailable
          const afterCleanup = yield* claimAndRunPending
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.state).toBe("complete")
          }
        }),
      )
    })

    it("interrupts a running Investigate PR Status Checks turn before local cleanup after merge", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const interrupted = await Effect.runPromise(Deferred.make<void>())
      let cleanupCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(interrupted, undefined)),
          ),
        localCleanup: () => {
          cleanupCalls += 1
          return Effect.void
        },
      }

      await runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
          const investigating = yield* lifecycle.getWorkItem(created.id)
          expect(investigating.state).toBe("investigate_pr_status_checks")

          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          if (Option.isNone(job)) {
            return yield* Effect.die("expected investigation job")
          }
          const runFiber = yield* lifecycle
            .runStep((job.value.payload as { stepRunId: string }).stepRunId)
            .pipe(Effect.forkChild)
          yield* Deferred.await(started)

          const advanced = yield* lifecycle.continueAfterHumanPrOutcome(
            created.id,
            "merged",
          )
          expect(advanced.state).toBe("local_cleanup")
          expect(yield* Deferred.isDone(interrupted)).toBe(true)
          const superseded = advanced.stepRuns.find(
            (run) =>
              run.step === "investigate_pr_status_checks" &&
              run.status === "interrupted",
          )
          expect(superseded).toBeDefined()
          expect(superseded?.reasonCode).toBe(STEP_RUN_REASON.prMerged)

          yield* Fiber.join(runFiber)
          yield* makeQueuedJobsAvailable
          const afterCleanup = yield* claimAndRunPending
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.state).toBe("complete")
          }
          expect(cleanupCalls).toBe(1)
        }),
      )
    })

    it("pauses when Issue revalidation fails after a PR is owned and still open", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
          const investigating = yield* lifecycle.getWorkItem(created.id)
          expect(investigating.state).toBe("investigate_pr_status_checks")
          expect(investigating.pullRequestNumber).toBe(101)

          // Issue gone (operator-closed or removed). Open PR → Pause, not silent park.
          yield* db.deleteIssue(repository.id, issue.issueNumber)

          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.state).toBe(
              "investigate_pr_status_checks",
            )
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureCode).toBeNull()
            expect(afterInvestigate.workItem.failureMessage).toBe(
              `Issue #${issue.issueNumber} is closed or no longer present while pull request #101 is still open. Reopen the issue if you want to continue, then Start job.`,
            )
            expect(afterInvestigate.workItem.holdsWorkerSlot).toBe(false)
            const investigateRun = afterInvestigate.workItem.stepRuns.find(
              (run) =>
                run.step === "investigate_pr_status_checks" &&
                run.status === "succeeded",
            )
            expect(investigateRun).toBeDefined()
            expect(investigateRun?.reasonCode).toBe(
              STEP_RUN_REASON.issueClosedWhilePrOpen,
            )
            expect(investigateRun?.reasonMessage).toBe(
              afterInvestigate.workItem.failureMessage,
            )
          }

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          // Retry blocked while paused; Start first.
          const retryBlocked = yield* lifecycle
            .retry(created.id)
            .pipe(Effect.flip)
          expect(retryBlocked).toBeInstanceOf(RetryNotEligibleError)
          if (retryBlocked instanceof RetryNotEligibleError) {
            expect(retryBlocked.reason).toBe("paused")
          }

          // Confirmed merge via Refresh path still Completes even while paused
          // (#532): pause flag and operator reason clear; Worker Slot re-acquired.
          const advanced = yield* lifecycle.continueAfterHumanPrOutcome(
            created.id,
            "merged",
          )
          expect(advanced.state).toBe("local_cleanup")
          expect(advanced.paused).toBe(false)
          expect(advanced.failureCode).toBeNull()
          expect(advanced.failureMessage).toBeNull()
          expect(advanced.holdsWorkerSlot).toBe(true)
          expect(advanced.waitingSince).toBeNull()
          expect(
            advanced.stepRuns.some(
              (run) => run.step === "local_cleanup" && run.status === "queued",
            ),
          ).toBe(true)
          yield* makeQueuedJobsAvailable
          const afterCleanup = yield* claimAndRunPending
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.state).toBe("complete")
            expect(afterCleanup.workItem.paused).toBe(false)
            expect(afterCleanup.workItem.failureMessage).toBeNull()
            expect(afterCleanup.workItem.holdsWorkerSlot).toBe(false)
          }
        }),
      )
    })

    it("waits for a Worker Slot when Refresh merges a paused closed-Issue Work Item and none are free", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const config = yield* db.getConfig
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 1,
          })

          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-paused-merge-slot.git",
            projectPath: "acme/widgets-paused-merge-slot",
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
          })
          const pausedItem = yield* lifecycle.implementNow(repository.id, "42")
          yield* driveThroughCreatePrAlreadyReady(pausedItem.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
          yield* db.deleteIssue(repository.id, 42)
          yield* makeQueuedJobsAvailable
          const afterPause = yield* claimAndRunPending
          expect(afterPause._tag).toBe("processed")
          if (afterPause._tag !== "processed") return
          expect(afterPause.workItem.paused).toBe(true)
          expect(afterPause.workItem.holdsWorkerSlot).toBe(false)

          // Occupy the only Worker Slot with another Work Item.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 43,
            ...sampleIssueFields,
            title: "Occupies the only slot",
            url: "https://github.com/acme/widgets/issues/43",
          })
          const occupant = yield* lifecycle.implementNow(repository.id, "43")
          expect(occupant.holdsWorkerSlot).toBe(true)

          const advanced = yield* lifecycle.continueAfterHumanPrOutcome(
            pausedItem.id,
            "merged",
          )
          expect(advanced.state).toBe("local_cleanup")
          expect(advanced.paused).toBe(false)
          expect(advanced.failureMessage).toBeNull()
          expect(advanced.holdsWorkerSlot).toBe(false)
          expect(advanced.waitingSince).not.toBeNull()
          expect(
            advanced.stepRuns.some(
              (run) =>
                run.step === "local_cleanup" &&
                (run.status === "queued" || run.status === "running"),
            ),
          ).toBe(false)

          // Free the slot by Reset (cancels occupant jobs). Reset admits waiters.
          yield* lifecycle.reset(occupant.id)
          const afterAdmit = yield* lifecycle.getWorkItem(pausedItem.id)
          expect(afterAdmit.holdsWorkerSlot).toBe(true)
          expect(afterAdmit.waitingSince).toBeNull()
          expect(afterAdmit.state).toBe("local_cleanup")
          const cleanupRun = afterAdmit.stepRuns.find(
            (run) => run.step === "local_cleanup" && run.status === "queued",
          )
          expect(cleanupRun).toBeDefined()

          yield* makeQueuedJobsAvailable
          const afterCleanup = yield* lifecycle.runStep(cleanupRun!.id)
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.id).toBe(pausedItem.id)
            expect(afterCleanup.workItem.state).toBe("complete")
          }
        }),
      )
    })

    it("does not auto-Start a closed-Issue+open-PR paused Work Item when the Issue reopens without merge", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const paused = yield* claimAndRunPending
          expect(paused._tag).toBe("processed")
          if (paused._tag !== "processed") return
          expect(paused.workItem.paused).toBe(true)
          const pauseReason = paused.workItem.failureMessage
          expect(pauseReason).not.toBeNull()
          const stepRunCount = paused.workItem.stepRuns.length

          // Issue reappears open (Refresh / reconciliation). PR still open —
          // merge seam must not fire, and no other Refresh effect auto-Starts.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
          })
          const blockersReleased = yield* lifecycle.releaseWaitingForBlockers(
            repository.id,
          )
          expect(blockersReleased).toBe(0)
          const admitted = yield* lifecycle.admitWaitingWorkItems
          expect(admitted).toBe(0)

          const still = yield* lifecycle.getWorkItem(created.id)
          expect(still.paused).toBe(true)
          expect(still.failureMessage).toBe(pauseReason)
          expect(still.state).toBe("investigate_pr_status_checks")
          expect(still.holdsWorkerSlot).toBe(false)
          expect(still.stepRuns).toHaveLength(stepRunCount)
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }),
      )
    })

    const runMergedOwnedPrCleanupAfterIssueInvalidation = (
      invalidate: (
        repositoryId: string,
        issueNumber: number,
      ) => Effect.Effect<void, never, DbService>,
    ) => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending
          expect((yield* lifecycle.getWorkItem(created.id)).state).toBe(
            "investigate_pr_status_checks",
          )

          yield* invalidate(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            // Merged → cleanup path, not pause and not idle park.
            expect(afterInvestigate.workItem.state).toBe("local_cleanup")
            expect(afterInvestigate.workItem.paused).toBe(false)
            expect(afterInvestigate.workItem.failureCode).toBeNull()
            expect(afterInvestigate.workItem.failureMessage).toBeNull()
            // Worker slot retained/reacquired so cleanup can run.
            expect(afterInvestigate.workItem.holdsWorkerSlot).toBe(true)
            // Owning a PR number alone never Completes (ADR 0039): we land
            // on local_cleanup first, then Complete after cleanup succeeds.
            expect(afterInvestigate.workItem.state).not.toBe("complete")

            const investigateRun = afterInvestigate.workItem.stepRuns.find(
              (run) =>
                run.step === "investigate_pr_status_checks" &&
                run.status === "succeeded",
            )
            expect(investigateRun).toBeDefined()
            expect(investigateRun?.reasonCode).toBe(STEP_RUN_REASON.prMerged)
            expect(investigateRun?.reasonMessage).toBe(
              formatIssueClosedPrMergedMessage(issue.issueNumber, 101),
            )
            expect(
              afterInvestigate.workItem.stepRuns.some(
                (run) =>
                  run.step === "local_cleanup" && run.status === "queued",
              ),
            ).toBe(true)
          }

          yield* makeQueuedJobsAvailable
          const afterCleanup = yield* claimAndRunPending
          expect(afterCleanup._tag).toBe("processed")
          if (afterCleanup._tag === "processed") {
            expect(afterCleanup.workItem.state).toBe("complete")
            expect(afterCleanup.workItem.paused).toBe(false)
            expect(afterCleanup.workItem.holdsWorkerSlot).toBe(false)
          }
        }).pipe(
          Effect.provide(
            makeTestLayer(steps, {
              getPullRequestLifecycleStatus: () =>
                Effect.succeed({ _tag: "merged" }),
            }),
          ),
        ),
      )
    }

    it("advances cleanup → Complete when Issue is missing and owned PR is merged", () =>
      runMergedOwnedPrCleanupAfterIssueInvalidation(
        (repositoryId, issueNumber) =>
          Effect.gen(function* () {
            const db = yield* DbService
            yield* db.deleteIssue(repositoryId, issueNumber)
          }),
      ))

    it("advances cleanup → Complete when Issue is closed and owned PR is merged", () =>
      runMergedOwnedPrCleanupAfterIssueInvalidation(
        (repositoryId, issueNumber) =>
          Effect.gen(function* () {
            const db = yield* DbService
            yield* db.storeIssue({
              repositoryId,
              issueNumber,
              ...sampleIssueFields,
              state: "CLOSED",
              url: `https://github.com/acme/widgets/issues/${issueNumber}`,
            })
          }),
      ))

    it("pauses when Issue revalidation fails and owned PR is closed unmerged", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      const layer = makeTestLayer(steps, {
        getPullRequestLifecycleStatus: () => Effect.succeed({ _tag: "closed" }),
      })

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          // Issue missing (or closed) + PR closed unmerged → Pause with
          // closed-unmerged reason, not silent Succeeded park and not Abandon
          // (Abandon remains merge-related Needs Human only; ADR 0020).
          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            const expectedReason = formatIssueClosedPrClosedUnmergedMessage(
              issue.issueNumber,
              101,
            )
            expect(afterInvestigate.workItem.state).toBe(
              "investigate_pr_status_checks",
            )
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureCode).toBeNull()
            expect(afterInvestigate.workItem.failureMessage).toBe(
              expectedReason,
            )
            expect(afterInvestigate.workItem.holdsWorkerSlot).toBe(false)
            expect(afterInvestigate.workItem.state).not.toBe("abandoned")
            expect(afterInvestigate.workItem.state).not.toBe("complete")
            expect(afterInvestigate.workItem.state).not.toBe("failed")
            const investigateRun = afterInvestigate.workItem.stepRuns.find(
              (run) =>
                run.step === "investigate_pr_status_checks" &&
                run.status === "succeeded",
            )
            expect(investigateRun).toBeDefined()
            expect(investigateRun?.reasonCode).toBe(
              STEP_RUN_REASON.issueClosedPrClosedUnmerged,
            )
            expect(investigateRun?.reasonMessage).toBe(expectedReason)
          }
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(Effect.provide(layer)),
      )
    })

    it("pauses when Issue is closed in store and owned PR is closed unmerged", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      const layer = makeTestLayer(steps, {
        getPullRequestLifecycleStatus: () => Effect.succeed({ _tag: "closed" }),
      })

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          // issue_not_open (still in store, not OPEN) uses the same seam.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            state: "CLOSED",
          })
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureMessage).toBe(
              formatIssueClosedPrClosedUnmergedMessage(issue.issueNumber, 101),
            )
            expect(
              afterInvestigate.workItem.stepRuns.find(
                (run) =>
                  run.step === "investigate_pr_status_checks" &&
                  run.status === "succeeded",
              )?.reasonCode,
            ).toBe(STEP_RUN_REASON.issueClosedPrClosedUnmerged)
          }
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(Effect.provide(layer)),
      )
    })

    it("pauses when Issue revalidation fails and owned PR status is indeterminate (not_found)", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      const layer = makeTestLayer(steps, {
        getPullRequestLifecycleStatus: () =>
          Effect.succeed({ _tag: "not_found" }),
      })

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            const expectedReason =
              formatIssueClosedPrStatusIndeterminateMessage(
                issue.issueNumber,
                101,
              )
            expect(afterInvestigate.workItem.state).toBe(
              "investigate_pr_status_checks",
            )
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureCode).toBeNull()
            expect(afterInvestigate.workItem.failureMessage).toBe(
              expectedReason,
            )
            expect(afterInvestigate.workItem.holdsWorkerSlot).toBe(false)
            const investigateRun = afterInvestigate.workItem.stepRuns.find(
              (run) =>
                run.step === "investigate_pr_status_checks" &&
                run.status === "succeeded",
            )
            // Fail closed uses the open/indeterminate reason code (never silent park).
            expect(investigateRun?.reasonCode).toBe(
              STEP_RUN_REASON.issueClosedWhilePrOpen,
            )
            expect(investigateRun?.reasonMessage).toBe(expectedReason)
          }
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(Effect.provide(layer)),
      )
    })

    it("pauses when Issue revalidation fails and owned PR lifecycle lookup fails", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      const layer = makeTestLayer(steps, {
        getPullRequestLifecycleStatus: () =>
          Effect.fail(new Error("GitHub unavailable")),
      })

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureMessage).toBe(
              formatIssueClosedPrStatusIndeterminateMessage(
                issue.issueNumber,
                101,
              ),
            )
            expect(
              afterInvestigate.workItem.stepRuns.find(
                (run) =>
                  run.step === "investigate_pr_status_checks" &&
                  run.status === "succeeded",
              )?.reasonCode,
            ).toBe(STEP_RUN_REASON.issueClosedWhilePrOpen)
          }
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(Effect.provide(layer)),
      )
    })

    it("postpones when Issue revalidation finds an owned PR lifecycle lookup throttled", () => {
      const retryAt = 60_000
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.state).toBe(
              "investigate_pr_status_checks",
            )
            expect(afterInvestigate.workItem.paused).toBe(false)
            expect(afterInvestigate.workItem.holdsWorkerSlot).toBe(false)
            expect(afterInvestigate.workItem.stepRuns.at(-1)).toMatchObject({
              step: "investigate_pr_status_checks",
              status: "postponed",
              reasonCode: STEP_RUN_REASON.githubThrottled,
              postponedUntil: new Date(retryAt),
            })
          }
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(
          Effect.provide(
            makeTestLayer(steps, {
              getPullRequestLifecycleStatus: () =>
                Effect.fail(
                  new GitHubThrottledError({ retryAt, usedFallback: false }),
                ),
            }).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        ),
      )
    })

    it("uses GitLab lifecycle status (not GitHub) when a GitLab Issue closes with an owned MR", () => {
      let githubLifecycleLookupCalls = 0
      let gitlabLifecycleLookupCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      const layer = makeTestLayer(
        steps,
        {
          getPullRequestLifecycleStatus: () => {
            githubLifecycleLookupCalls += 1
            return Effect.succeed({ _tag: "merged" })
          },
        },
        {
          getPullRequestLifecycleStatus: () => {
            gitlabLifecycleLookupCalls += 1
            return Effect.succeed({ _tag: "open" })
          },
        },
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            forge: "gitlab",
            forgeHost: "gitlab.example.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme/widgets.git",
            isBare: true,
          })
          const issue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
            url: "https://gitlab.example.com/acme/widgets/-/issues/42",
          })
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureMessage).toBe(
              formatIssueClosedWhilePrOpenMessage(issue.issueNumber, 101),
            )
            expect(
              afterInvestigate.workItem.stepRuns.find(
                (run) =>
                  run.step === "investigate_pr_status_checks" &&
                  run.status === "succeeded",
              )?.reasonCode,
            ).toBe(STEP_RUN_REASON.issueClosedWhilePrOpen)
          }
          expect(githubLifecycleLookupCalls).toBe(0)
          expect(gitlabLifecycleLookupCalls).toBeGreaterThan(0)
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(Effect.provide(layer)),
      )
    })

    it("uses Azure DevOps lifecycle status (not GitHub or GitLab) when an Azure DevOps work item closes with an owned PR", () => {
      let githubLifecycleLookupCalls = 0
      let gitlabLifecycleLookupCalls = 0
      let azureDevOpsLifecycleLookupCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      const layer = makeTestLayer(
        steps,
        {
          getPullRequestLifecycleStatus: () => {
            githubLifecycleLookupCalls += 1
            return Effect.succeed({ _tag: "merged" })
          },
        },
        {
          getPullRequestLifecycleStatus: () => {
            gitlabLifecycleLookupCalls += 1
            return Effect.succeed({ _tag: "merged" })
          },
        },
        {
          getPullRequestLifecycleStatus: () => {
            azureDevOpsLifecycleLookupCalls += 1
            return Effect.succeed({ _tag: "open" })
          },
        },
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme/widgets.git",
            isBare: true,
          })
          const issue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
            url: "https://dev.azure.com/acme/widgets/_workitems/edit/42",
          })
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const afterInvestigate = yield* claimAndRunPending
          expect(afterInvestigate._tag).toBe("processed")
          if (afterInvestigate._tag === "processed") {
            expect(afterInvestigate.workItem.paused).toBe(true)
            expect(afterInvestigate.workItem.failureMessage).toBe(
              formatIssueClosedWhilePrOpenMessage(issue.issueNumber, 101),
            )
            expect(
              afterInvestigate.workItem.stepRuns.find(
                (run) =>
                  run.step === "investigate_pr_status_checks" &&
                  run.status === "succeeded",
              )?.reasonCode,
            ).toBe(STEP_RUN_REASON.issueClosedWhilePrOpen)
          }
          expect(githubLifecycleLookupCalls).toBe(0)
          expect(gitlabLifecycleLookupCalls).toBe(0)
          expect(azureDevOpsLifecycleLookupCalls).toBeGreaterThan(0)
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(Effect.provide(layer)),
      )
    })

    it("Starts a Work Item paused for closed Issue + open PR and resumes the current step", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.succeed({
            _tag: "handoff_needed" as const,
            createdAt: new Date(0),
            headSha: "settled-head",
            headPushedAt: new Date(0),
            isDraft: false,
          }),
        investigatePrStatusChecks: () =>
          Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* makeQueuedJobsAvailable
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* makeQueuedJobsAvailable
          const paused = yield* claimAndRunPending
          expect(paused._tag).toBe("processed")
          if (paused._tag !== "processed") return
          expect(paused.workItem.paused).toBe(true)
          expect(paused.workItem.state).toBe("investigate_pr_status_checks")

          // Reopen Issue in store; Start resumes current operational step.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
          })

          const started = yield* lifecycle.start(created.id)
          expect(started.paused).toBe(false)
          expect(started.failureMessage).toBeNull()
          expect(started.state).toBe("investigate_pr_status_checks")
          expect(started.holdsWorkerSlot).toBe(true)
          expect(
            started.stepRuns.some(
              (run) =>
                run.step === "investigate_pr_status_checks" &&
                run.status === "queued",
            ),
          ).toBe(true)
        }),
      )
    })

    it("abandons a Decide PR Merge handoff after cleanup when the PR is closed unmerged", () => {
      let cleanupCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        decidePrMerge: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
          }),
        localCleanup: () => {
          cleanupCalls += 1
          return Effect.void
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 2; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const abandoned = yield* lifecycle.continueAfterHumanPrOutcome(
            created.id,
            "closed_unmerged",
          )
          expect(abandoned.state).toBe("abandoned")
          expect(abandoned.failureCode).toBeNull()
          expect(abandoned.worktreePath).toBeNull()
          expect(cleanupCalls).toBe(1)
        }),
      )
    })

    it("stays Needs Human when abandon cleanup fails", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        decidePrMerge: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
          }),
        localCleanup: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "worktree locked" }),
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 2; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const result = yield* lifecycle
            .continueAfterHumanPrOutcome(created.id, "closed_unmerged")
            .pipe(Effect.result)
          expect(Result.isFailure(result)).toBe(true)

          const stillNeedsHuman = yield* lifecycle.getWorkItem(created.id)
          expect(stillNeedsHuman.state).toBe("needs_human")
          expect(stillNeedsHuman.failureMessage).toBe(
            AUTO_MERGE_DISABLED_FOR_REPOSITORY,
          )
        }),
      )
    })

    it("blocks Implement Now while a Needs Human Work Item exists", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        decidePrMerge: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          for (let index = 0; index < 10; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const blocked = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )
          expect(blocked).toBeInstanceOf(UnfinishedWorkItemExistsError)
        }),
      )
    })

    it("allows operator Abandon from Needs Human after local cleanup", () => {
      let cleanupCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        decidePrMerge: () =>
          Effect.succeed({
            _tag: "needs_human",
            reason: "Touches authentication secrets",
          }),
        localCleanup: () => {
          cleanupCalls += 1
          return Effect.void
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
          yield* driveThroughCreatePrAlreadyReady(created.id)
          for (let index = 0; index < 2; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }

          const abandoned = yield* lifecycle.abandon(created.id)
          expect(abandoned.state).toBe("abandoned")
          expect(abandoned.worktreePath).toBeNull()
          expect(cleanupCalls).toBe(1)
        }),
      )
    })

    it("persists only the final OpenCode apply-findings decision", async () => {
      const request = [
        "**High finding fixed.** The regression test passed.",
        "",
        "**Medium finding remains open.** Verification requires `ssm:PutParameter`.",
        "",
        "Please authorize one option:",
        "",
        "1. **Recommended:** Grant narrowly scoped access.",
        "2. Authorize a one-time write.",
        "",
        "No production changes were made.",
      ].join("\n")
      await withOpenCodeHandoffReplay(
        {
          sessionId: "ses_test_implement_session",
          reply: [
            "Discuss ",
            "READY_FOR_AGENT_RESULT: DECISION_NEEDED",
            "\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high",
          ],
          toolStepText: "I’ll change recovery and add a regression test.",
          resumeReply: [
            ...request.split(/(?=PutParameter|^[12]\. |\n\nNo production)/m),
            "\n\nREADY_FOR_AGENT_RESULT:",
            " DECISION_NEEDED",
          ],
          backgroundReplies: [
            "Unrelated reply.\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED",
          ],
        },
        async (replay) => {
          await Bun.$`git init -q ${replay.cwd}`.quiet()
          const steps = Layer.effect(
            LifecycleSteps,
            Effect.gen(function* () {
              const services = yield* Effect.context<
                DbService | SqlClient.SqlClient
              >()
              return LifecycleSteps.of({
                ...successfulSteps,
                createWorktree: () =>
                  Effect.succeed({
                    worktreePath: replay.cwd,
                    startingCommitOid: "abc123",
                  }),
                review: (context) =>
                  review(context).pipe(
                    Effect.provideContext(services),
                    Effect.provide(replay.layer),
                    Effect.provide(BunServices.layer),
                  ),
              })
            }),
          )
          await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )
              for (let index = 0; index < 6; index++) yield* claimAndRunPending
              const saved = yield* lifecycle.getWorkItem(created.id)
              expect(saved.failureMessage).toBe(request)
              expect(saved.state).toBe("needs_human")
              expect(saved.failureCode).toBe("decision_needed")
            }).pipe(Effect.provide(makeTestLayer(steps))),
          )
          expect(await replay.prompts()).toHaveLength(2)
        },
      )
    })

    it("advances to Commit when Review reports clean", () => {
      let reviewCalls = 0
      const stepsCleanReview: LifecycleStepsShape = {
        ...successfulSteps,
        review: () => {
          reviewCalls += 1
          return Effect.succeed({ _tag: "clean" as const })
        },
      }

      return runWithSteps(
        stepsCleanReview,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending

          expect(reviewCalls).toBe(1)
          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("commit")
          }
        }),
      )
    })

    it("advances to Commit when Review reports deferred findings", () => {
      const stepsDeferredReview: LifecycleStepsShape = {
        ...successfulSteps,
        review: () =>
          Effect.succeed({
            _tag: "deferred" as const,
            severity: "low" as const,
            reason: "style nits only",
          }),
      }

      return runWithSteps(
        stepsDeferredReview,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending

          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("commit")
            const reviewRun = afterReview.workItem.stepRuns.find(
              (run) => run.step === "review",
            )
            expect(reviewRun?.status).toBe("succeeded")
            expect(reviewRun?.reasonCode).toBe(STEP_RUN_REASON.reviewDeferred)
            expect(reviewRun?.reasonMessage).toBe("low: style nits only")
          }
        }),
      )
    })

    it("advances to Commit when Review reports cleared findings", () => {
      const stepsClearedReview: LifecycleStepsShape = {
        ...successfulSteps,
        review: () =>
          Effect.succeed({
            _tag: "cleared" as const,
            reason: "false positive on import order",
          }),
      }

      return runWithSteps(
        stepsClearedReview,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending

          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("commit")
            const reviewRun = afterReview.workItem.stepRuns.find(
              (run) => run.step === "review",
            )
            expect(reviewRun?.status).toBe("succeeded")
            expect(reviewRun?.reasonCode).toBe(STEP_RUN_REASON.reviewCleared)
            expect(reviewRun?.reasonMessage).toBe(
              "false positive on import order",
            )
          }
        }),
      )
    })

    it("advances to Commit when Review reports accepted low-severity remediation", () => {
      const stepsAcceptedReview: LifecycleStepsShape = {
        ...successfulSteps,
        review: () =>
          Effect.succeed({
            _tag: "accepted" as const,
            reason: "direct localized rename",
            deferred: {
              severity: "low" as const,
              reason: "style nits remain",
            },
          }),
      }

      return runWithSteps(
        stepsAcceptedReview,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending

          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("commit")
            const reviewRun = afterReview.workItem.stepRuns.find(
              (run) => run.step === "review",
            )
            expect(reviewRun?.status).toBe("succeeded")
            expect(reviewRun?.reasonCode).toBe(STEP_RUN_REASON.reviewAccepted)
            expect(reviewRun?.reasonMessage).toBe(
              "direct localized rename (deferred low: style nits remain)",
            )
          }
        }),
      )
    })

    it("enters Needs Human when Review reports unresolved high and releases the Worker Slot", () => {
      const reason = "auth bypass remains open"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        review: () =>
          Effect.succeed({
            _tag: "needs_human" as const,
            reason,
          }),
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
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending

          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("needs_human")
            expect(afterReview.workItem.failureCode).toBe("needs_human")
            expect(afterReview.workItem.failureMessage).toBe(reason)
            expect(afterReview.workItem.holdsWorkerSlot).toBe(false)
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          expect(final.holdsWorkerSlot).toBe(false)
        }),
      )
    })

    it("enters Needs Human when Review exhausts fix rounds and releases the Worker Slot", () => {
      const reason = REVIEW_FIX_LIMIT_REASON
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        review: () =>
          Effect.succeed({
            _tag: "needs_human" as const,
            reason,
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending

          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("needs_human")
            expect(afterReview.workItem.failureCode).toBe("needs_human")
            expect(afterReview.workItem.failureMessage).toBe(reason)
            expect(afterReview.workItem.holdsWorkerSlot).toBe(false)
            expect(afterReview.workItem.sessionId).toBe(
              "ses_test_implement_session",
            )
            const reviewRun = afterReview.workItem.stepRuns.at(-1)
            expect(reviewRun?.step).toBe("review")
            expect(reviewRun?.status).toBe("succeeded")
          }

          const queued = (yield* sql.unsafe(
            `SELECT COUNT(*) AS count FROM job_queue`,
          )) as readonly { count: number }[]
          expect(Number(queued[0]?.count)).toBe(0)

          const blocked = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )
          expect(blocked).toBeInstanceOf(UnfinishedWorkItemExistsError)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("needs_human")
          expect(final.holdsWorkerSlot).toBe(false)
        }),
      )
    })

    it("retries Review fix-limit Needs Human at a fresh reviewing pass", () => {
      const reason = REVIEW_FIX_LIMIT_REASON
      let reviewCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        review: () => {
          reviewCalls += 1
          if (reviewCalls === 1) {
            return Effect.succeed({
              _tag: "needs_human" as const,
              reason,
            })
          }
          return Effect.succeed({ _tag: "clean" as const })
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
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterReview = yield* claimAndRunPending
          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            expect(afterReview.workItem.state).toBe("needs_human")
            expect(afterReview.workItem.holdsWorkerSlot).toBe(false)
          }

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("review")
          expect(retried.failureCode).toBeNull()
          expect(retried.failureMessage).toBeNull()
          expect(retried.holdsWorkerSlot).toBe(true)
          expect(retried.sessionId).toBe("ses_test_implement_session")
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "review",
            status: "queued",
          })

          const secondReview = yield* claimAndRunPending
          expect(reviewCalls).toBe(2)
          expect(secondReview._tag).toBe("processed")
          if (secondReview._tag === "processed") {
            expect(secondReview.workItem.state).toBe("commit")
            expect(secondReview.workItem.failureCode).toBeNull()
            expect(secondReview.workItem.failureMessage).toBeNull()
          }
        }),
      )
    })

    it("persists complete pre-commit hook output on failure", () => {
      const output = `format failed: ${"x".repeat(9_000)}`
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        preCommit: (context) =>
          Effect.fail(
            new PreCommitHookFailedError({
              message: "Pre-commit validation failed (exit 1)",
              worktreePath: context.worktreePath!,
              exitCode: 1,
              output,
            }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const result = yield* claimAndRunPending

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("pre_commit")
            const failedRun = result.workItem.stepRuns.at(-1)!
            expect(failedRun.status).toBe("failed")
            expect(failedRun.reasonMessage).toBe(
              `Pre-commit validation failed (exit 1)\n${output}`,
            )
          }
        }),
      )
    })

    it("replaces a running Commit repair subphase with agent_fallback on success", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        commit: () =>
          Effect.gen(function* () {
            const current = yield* CurrentStepRun
            const sql = yield* SqlClient.SqlClient
            if (current !== null) {
              yield* sql.unsafe(
                `UPDATE step_run
                 SET reason_code = ?, reason_message = ?, updated_at = ?
                 WHERE id = ? AND status = 'running'`,
                [
                  STEP_RUN_REASON.commitRepair,
                  COMMIT_REPAIR_MESSAGE,
                  Date.now(),
                  current.stepRunId,
                ],
              )
            }
            return {
              _tag: "committed" as const,
              completion: "agent_fallback" as const,
              publicationTitle: "feat: test",
              publicationBody: "Why\n\nCloses #1",
            }
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          for (let index = 0; index < 6; index += 1) {
            yield* claimAndRunPending
          }
          const beforeCommit = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          const queuedCommit = beforeCommit[0]?.stepRuns.at(-1)
          expect(queuedCommit).toMatchObject({
            step: "commit",
            status: "queued",
          })
          const stepRunId = queuedCommit?.id

          const result = yield* claimAndRunPending
          expect(result._tag).toBe("processed")
          if (result._tag !== "processed") {
            return
          }
          const commitRuns = result.workItem.stepRuns.filter(
            (run) => run.step === "commit",
          )
          expect(commitRuns).toHaveLength(1)
          expect(commitRuns[0]).toMatchObject({
            id: stepRunId,
            step: "commit",
            status: "succeeded",
            reasonCode: STEP_RUN_REASON.agentFallback,
          })
          expect(commitRuns[0]?.reasonMessage).not.toBe(COMMIT_REPAIR_MESSAGE)
        }),
      )
    })

    it("persists commit OpenCode failure message", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        commit: () =>
          Effect.fail(
            new CommitOpenCodeError({
              message: "OpenCode failed to commit the Work Item changes",
              worktreePath: "/tmp/worktrees/acme-widgets-42",
              sessionId: "ses_test_implement_session",
            }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const result = yield* claimAndRunPending

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("commit")
            const failedRun = result.workItem.stepRuns.at(-1)!
            expect(failedRun.status).toBe("failed")
            expect(failedRun.reasonMessage).toBe(
              "OpenCode failed to commit the Work Item changes",
            )
          }
        }),
      )
    })

    it("persists create PR OpenCode failure message", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createPr: () =>
          Effect.fail(
            new CreatePrOpenCodeError({
              message: "OpenCode failed to create a pull request",
              worktreePath: "/tmp/worktrees/acme-widgets-42",
              sessionId: "ses_test_implement_session",
            }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const result = yield* claimAndRunPending

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("create_pr")
            const failedRun = result.workItem.stepRuns.at(-1)!
            expect(failedRun.status).toBe("failed")
            expect(failedRun.reasonMessage).toBe(
              "OpenCode failed to create a pull request",
            )
          }
        }),
      )
    })

    it("fails the Work Item terminally when the Issue is deleted after a successful Effect", () => {
      let createCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => {
          createCalls += 1
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/deleted-issue",
            startingCommitOid: "abc123",
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* Effect.sleep("5 millis")

          const result = yield* claimAndRunPending
          expect(createCalls).toBe(1)
          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("failed")
            expect(result.workItem.failureCode).toBe("issue_not_found")
            expect(result.workItem.stateReadyAt.getTime()).toBeGreaterThan(
              created.stateReadyAt.getTime(),
            )
            expect(result.workItem.worktreePath).toBe(
              "/tmp/worktrees/deleted-issue",
            )
            expect(result.workItem.stepRuns).toHaveLength(1)
            expect(result.workItem.stepRuns[0]!.status).toBe("succeeded")
          }

          const queue = yield* QueueService
          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("failed")
          expect(final.stepRuns[0]!.status).toBe("succeeded")
        }),
      )
    })

    it("fails terminally when the Issue becomes closed, blocked, or a Parent after success", () => {
      const cases = [
        {
          name: "closed",
          mutate: (repositoryId: string, issueNumber: number) =>
            Effect.gen(function* () {
              const db = yield* DbService
              yield* db.storeIssue({
                repositoryId,
                issueNumber,
                ...sampleIssueFields,
                state: "CLOSED",
                url: `https://github.com/acme/widgets/issues/${issueNumber}`,
              })
            }),
          code: "issue_not_open",
        },
        {
          name: "parent",
          mutate: (repositoryId: string, issueNumber: number) =>
            Effect.gen(function* () {
              const db = yield* DbService
              yield* db.storeIssue({
                repositoryId,
                issueNumber,
                ...sampleIssueFields,
                hasChildren: true,
                url: `https://github.com/acme/widgets/issues/${issueNumber}`,
              })
            }),
          code: "issue_is_parent",
        },
        {
          name: "blocked",
          mutate: (repositoryId: string, issueNumber: number) =>
            Effect.gen(function* () {
              const db = yield* DbService
              yield* db.storeIssue({
                repositoryId,
                issueNumber,
                ...sampleIssueFields,
                blockedBy: [
                  {
                    issueNumber: 99,
                    issueUrl: "https://github.com/acme/widgets/issues/99",
                  },
                ],
                url: `https://github.com/acme/widgets/issues/${issueNumber}`,
              })
            }),
          code: "issue_blocked",
        },
      ] as const

      return Effect.runPromise(
        Effect.gen(function* () {
          for (const testCase of cases) {
            yield* Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              yield* lifecycle.implementNow(repository.id, issue.nativeId)
              yield* testCase.mutate(repository.id, issue.issueNumber)
              const result = yield* claimAndRunPending
              expect(result._tag).toBe("processed")
              if (result._tag === "processed") {
                expect(result.workItem.state).toBe("failed")
                expect(result.workItem.failureCode).toBe(testCase.code)
                expect(result.workItem.stepRuns[0]!.status).toBe("succeeded")
              }
            }).pipe(Effect.provide(TestLayer))
          }
        }),
      )
    })

    it("accepts an Issue projection deleted and restored under the same identity", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          yield* lifecycle.implementNow(repository.id, issue.nativeId)

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            title: "Restored projection",
            body: "New local row, same GitHub identity",
          })

          const result = yield* claimAndRunPending
          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("install_dependencies")
            expect(result.workItem.failureCode).toBeNull()
            expect(result.workItem.worktreePath).toBe(
              "/tmp/worktrees/acme-widgets-42",
            )
          }
        }),
      ))

    it("fails the Work Item terminally on Close Issue eligibility errors", () => {
      const cases = [
        {
          name: "missing",
          failureCode: "issue_not_found",
          message: "Issue #42 is no longer present in the Issue store",
        },
        {
          name: "parent",
          failureCode: "issue_is_parent",
          message: "Issue #42 has children and is no longer a Leaf Issue",
        },
        {
          name: "blocked",
          failureCode: "issue_blocked",
          message: "Issue #42 is blocked by 1 Issue(s)",
        },
      ] as const

      return Effect.runPromise(
        Effect.gen(function* () {
          for (const testCase of cases) {
            const steps: LifecycleStepsShape = {
              ...successfulSteps,
              assessChanges: () =>
                Effect.succeed({
                  _tag: "no_changes",
                  completionSummary: "Done without file changes",
                }),
              closeIssue: () =>
                Effect.fail(
                  new CloseIssueEligibilityError({
                    workItemId: "unused",
                    failureCode: testCase.failureCode,
                    message: testCase.message,
                  }),
                ),
            }

            yield* Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )
              yield* claimAndRunPending
              yield* claimAndRunPending
              yield* claimAndRunPending
              const afterAssess = yield* claimAndRunPending
              expect(afterAssess._tag).toBe("processed")
              if (afterAssess._tag !== "processed") {
                return
              }
              expect(afterAssess.workItem.state).toBe("close_issue")

              const failedClose = yield* claimAndRunPending
              expect(failedClose._tag).toBe("processed")
              if (failedClose._tag !== "processed") {
                return
              }
              expect(failedClose.workItem.state).toBe("failed")
              expect(failedClose.workItem.failureCode).toBe(
                testCase.failureCode,
              )
              expect(failedClose.workItem.failureMessage).toBe(testCase.message)
              expect(isTerminalWorkItemState(failedClose.workItem.state)).toBe(
                true,
              )
              expect(failedClose.workItem.holdsWorkerSlot).toBe(false)
              const closeRun = failedClose.workItem.stepRuns.at(-1)!
              expect(closeRun.step).toBe("close_issue")
              expect(closeRun.status).toBe("failed")
              expect(closeRun.reasonCode).toBe(testCase.failureCode)
              expect(closeRun.reasonMessage).toBe(testCase.message)

              const listed = [afterAssess.workItem, failedClose.workItem]
              expect(
                filterWorkItemsByListKind(listed, "working").map(
                  (item) => item.state,
                ),
              ).toEqual(["close_issue"])
              expect(
                filterWorkItemsByListKind(listed, "failed").map(
                  (item) => item.state,
                ),
              ).toEqual(["failed"])
              expect(
                filterWorkItemsByListKind(listed, "completed").map(
                  (item) => item.state,
                ),
              ).toEqual([])

              if (testCase.failureCode === "issue_not_found") {
                // The tracked Issue is still open/present in the Issue store
                // in this fixture (only the mocked Close Issue handler
                // reported "issue_not_found"). retryWorkItem's issue-closed
                // exception re-checks the Issue's live state and finds it
                // valid, so the Work Item becomes retryable back into Close
                // Issue rather than staying terminal.
                const retried = yield* lifecycle.retry(created.id)
                expect(retried.state).toBe("close_issue")
                expect(retried.failureCode).toBeNull()
                expect(retried.failureMessage).toBeNull()
                expect(retried.stepRuns.at(-1)).toMatchObject({
                  step: "close_issue",
                  status: "queued",
                })
              } else {
                const retryError = yield* Effect.flip(
                  lifecycle.retry(created.id),
                )
                expect(retryError).toBeInstanceOf(WorkItemTerminalError)
              }
            }).pipe(Effect.provide(makeTestLayer(steps)))
          }
        }),
      )
    })

    it("keeps Close Issue retriable for non-eligibility handler failures", () => {
      let closeAttempts = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        assessChanges: () =>
          Effect.succeed({
            _tag: "no_changes",
            completionSummary: "Done without file changes",
          }),
        closeIssue: () =>
          Effect.gen(function* () {
            closeAttempts += 1
            if (closeAttempts === 1) {
              return yield* Effect.fail(
                new LifecycleStepFailedError({
                  message: "GitHub temporary failure",
                }),
              )
            }
          }),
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
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          const afterAssess = yield* claimAndRunPending
          expect(afterAssess._tag).toBe("processed")
          if (afterAssess._tag !== "processed") {
            return
          }
          expect(afterAssess.workItem.state).toBe("close_issue")

          const failedClose = yield* claimAndRunPending
          expect(failedClose._tag).toBe("processed")
          if (failedClose._tag !== "processed") {
            return
          }
          expect(failedClose.workItem.state).toBe("close_issue")
          expect(failedClose.workItem.failureCode).toBeNull()
          expect(isTerminalWorkItemState(failedClose.workItem.state)).toBe(
            false,
          )
          expect(failedClose.workItem.stepRuns.at(-1)?.status).toBe("failed")
          expect(failedClose.workItem.stepRuns.at(-1)?.reasonCode).toBe(
            STEP_RUN_REASON.handlerFailed,
          )

          yield* lifecycle.retry(created.id)
          const afterRetry = yield* claimAndRunPending
          expect(afterRetry._tag).toBe("processed")
          if (afterRetry._tag === "processed") {
            expect(afterRetry.workItem.state).toBe("local_cleanup")
          }
          expect(closeAttempts).toBe(2)
        }),
      )
    })

    it("returns noop for a Step Run that is not Queued matching the pending state", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id

          const first = yield* lifecycle.runStep(stepRunId)
          expect(first._tag).toBe("processed")

          const second = yield* lifecycle.runStep(stepRunId)
          expect(second).toEqual({ _tag: "noop" })
        }),
      ))

    it("executes a concurrently delivered Step Run only once", () => {
      let createCalls = 0
      const slowSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.gen(function* () {
            createCalls += 1
            yield* Effect.sleep("20 millis")
            return {
              worktreePath: "/tmp/worktrees/concurrent",
              startingCommitOid: "abc123",
            }
          }),
      }

      return runWithSteps(
        slowSteps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id

          const results = yield* Effect.all(
            [lifecycle.runStep(stepRunId), lifecycle.runStep(stepRunId)],
            { concurrency: "unbounded" },
          )

          expect(createCalls).toBe(1)
          expect(results.map((result) => result._tag).sort()).toEqual([
            "noop",
            "processed",
          ])
          const workItem = yield* lifecycle.getWorkItem(created.id)
          expect(workItem.state).toBe("install_dependencies")
          expect(workItem.stepRuns).toHaveLength(2)
        }),
      )
    })

    it("rolls back advancement when next-step enqueue fails", () => {
      let enqueueCalls = 0
      const queueShape = stubQueueService({
        enqueue: (_queue, _payload) => {
          enqueueCalls += 1
          // First enqueue is implementNow; second is advancement after create worktree.
          if (enqueueCalls === 1) {
            return Effect.succeed(`qjob-01ARZ3NDEKTSV4RRFFQ69G5FAV` as JobId)
          }
          return Effect.fail(
            new EnqueueError({
              queue: WORK_ITEM_LIFECYCLE_QUEUE,
              message: "injected advancement enqueue failure",
            }),
          )
        },
      })

      // Real DB + fake queue so we can fail the post-success enqueue.
      // Step run is started via runStep using the id from implementNow.
      const layer = WorkItemLifecycleLive.pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(SuccessfulStepsLive),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(
          Layer.succeed(QueueService, QueueService.of(queueShape)),
        ),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository(sampleRepository)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            ...sampleIssueFields,
          })

          const created = yield* lifecycle.implementNow(repository.id, "42")
          const stepRunId = created.stepRuns[0]!.id

          const error = yield* Effect.flip(lifecycle.runStep(stepRunId))
          expect(error).toBeInstanceOf(EnqueueError)
          expect(enqueueCalls).toBe(2)

          const after = yield* lifecycle.getWorkItem(created.id)
          // Transaction rolled back: no partial advancement or succeeded run.
          expect(after.state).toBe("create_worktree")
          expect(after.worktreePath).toBeNull()
          expect(after.stepRuns).toHaveLength(1)
          // Start happened outside the completion transaction; status may be
          // running after a failed completion commit. Advancement outputs and
          // next step must not be visible.
          expect(after.stepRuns[0]!.status).not.toBe("succeeded")
          expect(after.stepRuns[0]!.finishedAt).toBeNull()
        }).pipe(Effect.provide(layer)),
      )
    })

    it("postpones a throttled Watch attempt and wakes a fresh attempt at the persisted deadline", () => {
      const retryAt = 60_000
      const throttledSteps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.fail(
            new GitHubThrottledError({ retryAt, usedFallback: false }),
          ),
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          // Create Worktree through Create PR, then the first Watch attempt.
          yield* driveThroughCreatePrAlreadyReady(created.id)
          const postponedResult = yield* claimAndRunPending
          expect(postponedResult._tag).toBe("processed")
          if (postponedResult._tag === "processed") {
            expect(postponedResult.workItem.state).toBe(
              "watch_pr_status_checks",
            )
            expect(postponedResult.workItem.holdsWorkerSlot).toBe(false)
            expect(postponedResult.workItem.waitingSince).toBeNull()
            expect(postponedResult.workItem.stepRuns.at(-1)).toMatchObject({
              step: "watch_pr_status_checks",
              status: "postponed",
              reasonCode: STEP_RUN_REASON.githubThrottled,
              postponedUntil: new Date(retryAt),
            })
            expect(
              postponedResult.workItem.stepRuns.filter(
                (run) => run.status === "queued" || run.status === "running",
              ),
            ).toHaveLength(0)
          }

          const delayedJobs = yield* Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({
                queue: Schema.String,
                available_at: Schema.Finite,
              }),
            ),
          )(yield* sql.unsafe(`SELECT queue, available_at FROM job_queue`))
          expect(delayedJobs).toEqual([
            { queue: WORK_ITEM_LIFECYCLE_QUEUE, available_at: retryAt },
          ])
          expect(
            Option.isNone(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)

          yield* TestClock.adjust(retryAt)
          const wake = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(wake)).toBe(true)
          if (Option.isNone(wake)) {
            return yield* Effect.die("expected the due GitHub wake")
          }
          expect(wake.value.payload).toEqual({
            _tag: "work-item-wake",
            workItemId: created.id,
            postponedUntil: retryAt,
          })
          const wakeResult = yield* lifecycle.wakePostponedStep({
            workItemId: created.id,
            postponedUntil: retryAt,
          })
          expect(wakeResult).toEqual({ _tag: "woke" })
          expect(
            yield* lifecycle.wakePostponedStep({
              workItemId: created.id,
              postponedUntil: retryAt,
            }),
          ).toEqual({ _tag: "stale" })
          yield* queue.acknowledge(wake.value.jobId)

          const awakened = yield* lifecycle.getWorkItem(created.id)
          expect(awakened.holdsWorkerSlot).toBe(true)
          expect(awakened.waitingSince).toBeNull()
          expect(awakened.stepRuns.at(-2)).toMatchObject({
            step: "watch_pr_status_checks",
            status: "postponed",
            postponedUntil: new Date(retryAt),
          })
          expect(awakened.stepRuns.at(-1)).toMatchObject({
            step: "watch_pr_status_checks",
            status: "queued",
            postponedUntil: null,
          })
        }).pipe(
          Effect.provide(
            makeTestLayer(throttledSteps).pipe(
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        ),
      )
    })

    it("postpones a throttled Create PR and wakes that same Lifecycle Step", () => {
      const retryAt = 60_000
      const throttledSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createPr: () =>
          Effect.fail(
            new GitHubThrottledError({ retryAt, usedFallback: false }),
          ),
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          // Create PR is the eighth step in the normal path.
          for (let index = 0; index < 7; index += 1) {
            yield* makeQueuedJobsAvailable
            yield* claimAndRunPending
          }
          const postponed = yield* claimAndRunPending
          expect(postponed._tag).toBe("processed")
          if (postponed._tag === "processed") {
            expect(postponed.workItem.stepRuns.at(-1)).toMatchObject({
              step: "create_pr",
              status: "postponed",
              postponedUntil: new Date(retryAt),
            })
            expect(postponed.workItem.holdsWorkerSlot).toBe(false)
          }

          yield* TestClock.adjust(retryAt)
          expect(
            yield* lifecycle.wakePostponedStep({
              workItemId: created.id,
              postponedUntil: retryAt,
            }),
          ).toEqual({ _tag: "woke" })

          const awakened = yield* lifecycle.getWorkItem(created.id)
          expect(awakened.stepRuns.at(-2)).toMatchObject({
            step: "create_pr",
            status: "postponed",
          })
          expect(awakened.stepRuns.at(-1)).toMatchObject({
            step: "create_pr",
            status: "queued",
          })
          expect(
            Option.isSome(yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)),
          ).toBe(true)
        }).pipe(
          Effect.provide(
            makeTestLayer(throttledSteps).pipe(
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        ),
      )
    })

    it("keeps a postponed deadline through Pause and rejects early or duplicate Start admission", () => {
      const retryAt = 60_000
      const throttledSteps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.fail(
            new GitHubThrottledError({ retryAt, usedFallback: false }),
          ),
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(created.id)
          yield* claimAndRunPending

          const paused = yield* lifecycle.pause(created.id)
          expect(paused.paused).toBe(true)
          expect(paused.stepRuns.at(-1)).toMatchObject({
            status: "postponed",
            postponedUntil: new Date(retryAt),
          })

          const earlyStart = yield* lifecycle.start(created.id)
          expect(earlyStart.paused).toBe(false)
          expect(earlyStart.holdsWorkerSlot).toBe(false)
          expect(
            earlyStart.stepRuns.filter(
              (run) => run.status === "queued" || run.status === "running",
            ),
          ).toHaveLength(0)
          const retryError = yield* Effect.flip(lifecycle.retry(created.id))
          expect(retryError).toBeInstanceOf(RetryNotEligibleError)

          yield* TestClock.adjust(retryAt)
          const started = yield* lifecycle.start(created.id)
          const startedAgain = yield* lifecycle.start(created.id)
          expect(started.holdsWorkerSlot).toBe(true)
          expect(
            startedAgain.stepRuns.filter(
              (run) => run.status === "queued" || run.status === "running",
            ),
          ).toHaveLength(1)
          expect(
            yield* lifecycle.wakePostponedStep({
              workItemId: created.id,
              postponedUntil: retryAt,
            }),
          ).toEqual({ _tag: "stale" })
        }).pipe(
          Effect.provide(
            makeTestLayer(throttledSteps).pipe(
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        ),
      )
    })

    it("admits older Worker Slot waiters before a due GitHub wake", () => {
      const retryAt = 60_000
      const throttledSteps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.fail(
            new GitHubThrottledError({ retryAt, usedFallback: false }),
          ),
      }

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue
          const config = yield* db.getConfig
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 1,
          })

          const throttled = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* driveThroughCreatePrAlreadyReady(throttled.id)

          const seedWaiter = (suffix: string) =>
            Effect.gen(function* () {
              const waiterRepository = yield* db.addRepository({
                ...sampleRepository,
                localPath: `/repos/acme/wake-waiter-${suffix}.git`,
                projectPath: `acme/wake-waiter-${suffix}`,
              })
              const waiterIssue = yield* db.storeIssue({
                repositoryId: waiterRepository.id,
                issueNumber: 42,
                ...sampleIssueFields,
                url: `https://github.com/acme/wake-waiter-${suffix}/issues/42`,
              })
              return { waiterRepository, waiterIssue }
            })

          const firstWaiterIssue = yield* seedWaiter("first")
          const secondWaiterIssue = yield* seedWaiter("second")
          const firstWaiter = yield* lifecycle.implementNow(
            firstWaiterIssue.waiterRepository.id,
            firstWaiterIssue.waiterIssue.nativeId,
          )
          const secondWaiter = yield* lifecycle.implementNow(
            secondWaiterIssue.waiterRepository.id,
            secondWaiterIssue.waiterIssue.nativeId,
          )
          expect(firstWaiter.waitingSince).not.toBeNull()
          expect(secondWaiter.waitingSince).not.toBeNull()

          yield* claimAndRunPending
          expect(
            (yield* lifecycle.getWorkItem(firstWaiter.id)).holdsWorkerSlot,
          ).toBe(true)
          expect(
            (yield* lifecycle.getWorkItem(secondWaiter.id)).waitingSince,
          ).not.toBeNull()

          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 2,
          })
          yield* TestClock.adjust(retryAt)
          expect(
            yield* lifecycle.wakePostponedStep({
              workItemId: throttled.id,
              postponedUntil: retryAt,
            }),
          ).toEqual({ _tag: "woke" })

          const admittedOlderWaiter = yield* lifecycle.getWorkItem(
            secondWaiter.id,
          )
          const waitingWake = yield* lifecycle.getWorkItem(throttled.id)
          expect(admittedOlderWaiter.holdsWorkerSlot).toBe(true)
          expect(admittedOlderWaiter.waitingSince).toBeNull()
          expect(waitingWake.holdsWorkerSlot).toBe(false)
          expect(waitingWake.waitingSince).not.toBeNull()
          expect(waitingWake.waitingSince?.getTime()).toBe(retryAt)
          expect(
            waitingWake.stepRuns.filter(
              (run) => run.status === "queued" || run.status === "running",
            ),
          ).toHaveLength(0)

          // Delayed duplicate delivery must retain the first failed admission
          // time, so it cannot lose its FIFO position to later waiters.
          yield* TestClock.adjust(1)
          expect(
            yield* lifecycle.wakePostponedStep({
              workItemId: throttled.id,
              postponedUntil: retryAt,
            }),
          ).toEqual({ _tag: "woke" })
          expect(
            (yield* lifecycle.getWorkItem(
              throttled.id,
            )).waitingSince?.getTime(),
          ).toBe(retryAt)
        }).pipe(
          Effect.provide(
            makeTestLayer(throttledSteps).pipe(
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        ),
      )
    })

    it("persists a postponed Watch attempt and delayed wake across restart", async () => {
      const retryAt = 60_000
      const throttledSteps: LifecycleStepsShape = {
        ...successfulSteps,
        watchPrStatusChecks: () =>
          Effect.fail(
            new GitHubThrottledError({ retryAt, usedFallback: false }),
          ),
      }
      const root = await mkdtemp(join(tmpdir(), "rfa-github-throttle-"))
      const dbPath = join(root, "restart.db")

      try {
        const workItemId = await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const { repository, issue } = yield* seedActionableIssue
                const created = yield* lifecycle.implementNow(
                  repository.id,
                  issue.nativeId,
                )
                yield* driveThroughCreatePrAlreadyReady(created.id)
                yield* claimAndRunPending
                return created.id
              }),
              makeRestartTestLayer(throttledSteps, dbPath),
            ),
          ),
        )

        await Effect.runPromise(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const queue = yield* QueueService
                yield* TestClock.setTime(retryAt)

                const wake = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
                expect(Option.isSome(wake)).toBe(true)
                if (Option.isNone(wake)) {
                  return yield* Effect.die("expected persisted GitHub wake")
                }
                expect(
                  yield* lifecycle.wakePostponedStep({
                    workItemId,
                    postponedUntil: retryAt,
                  }),
                ).toEqual({ _tag: "woke" })
                yield* queue.acknowledge(wake.value.jobId)

                const reloaded = yield* lifecycle.getWorkItem(workItemId)
                expect(reloaded.stepRuns.at(-2)).toMatchObject({
                  step: "watch_pr_status_checks",
                  status: "postponed",
                  postponedUntil: new Date(retryAt),
                })
                expect(reloaded.stepRuns.at(-1)).toMatchObject({
                  step: "watch_pr_status_checks",
                  status: "queued",
                })
              }),
              makeRestartTestLayer(successfulSteps, dbPath),
            ),
          ),
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })

    it("records typed handler failure as Failed Step Run and leaves the pending step", () => {
      const leaf = Object.assign(
        new Error("self-signed certificate in certificate chain"),
        {
          code: "SELF_SIGNED_CERT_IN_CHAIN",
        },
      )
      const failingSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({
              message: "worktree path busy",
              cause: leaf,
            }),
          ),
      }

      return runWithSteps(
        failingSteps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const result = yield* claimAndRunPending

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("create_worktree")
            expect(result.workItem.stepRuns).toHaveLength(1)
            const run = result.workItem.stepRuns[0]!
            expect(run.status).toBe("failed")
            expect(run.reasonCode).toBe(STEP_RUN_REASON.handlerFailed)
            expect(run.reasonMessage).toContain("worktree path busy")
            expect(run.queuedAt).toBeInstanceOf(Date)
            expect(run.startedAt).toBeInstanceOf(Date)
            expect(run.finishedAt).toBeInstanceOf(Date)
            expect(run.finishedAt!.getTime()).toBeGreaterThanOrEqual(
              run.startedAt!.getTime(),
            )
          }

          const detailRows = (yield* sql.unsafe(
            `SELECT reason_detail FROM step_run WHERE work_item_id = ?`,
            [created.id],
          )) as readonly { readonly reason_detail: string | null }[]
          expect(detailRows).toHaveLength(1)
          const detail = JSON.parse(detailRows[0]!.reason_detail!) as {
            readonly code?: string
            readonly causeChain: readonly {
              readonly name?: string
              readonly code?: string
              readonly message?: string
            }[]
          }
          expect(detail.code).toBe("SELF_SIGNED_CERT_IN_CHAIN")
          expect(
            detail.causeChain.some(
              (link) => link.code === "SELF_SIGNED_CERT_IN_CHAIN",
            ),
          ).toBe(true)
          expect(
            detail.causeChain.some((link) =>
              link.message?.includes("worktree path busy"),
            ),
          ).toBe(true)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("create_worktree")
          expect(final.stepRuns).toHaveLength(1)
          expect(final.stepRuns[0]!.status).toBe("failed")
          expect(final.stepRuns[0]!.reasonDetail).toBe(
            detailRows[0]!.reason_detail,
          )
        }),
      )
    })

    it("records handler defects as Failed with a stable defect reason", () => {
      const defectSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => Effect.die("unexpected boom"),
      }

      return runWithSteps(
        defectSteps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          const result = yield* claimAndRunPending

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("create_worktree")
            const run = result.workItem.stepRuns[0]!
            expect(run.status).toBe("failed")
            expect(run.reasonCode).toBe(STEP_RUN_REASON.handlerDefect)
            expect(run.reasonMessage).toContain("unexpected boom")
            expect(run.finishedAt).toBeInstanceOf(Date)
          }
        }),
      )
    })

    it("records a synchronous handler throw as a Failed defect", () => {
      const throwingSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => {
          throw new Error("handler construction exploded")
        },
      }

      return runWithSteps(
        throwingSteps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const result = yield* claimAndRunPending

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            const run = result.workItem.stepRuns[0]!
            expect(result.workItem.state).toBe("create_worktree")
            expect(run.status).toBe("failed")
            expect(run.reasonCode).toBe(STEP_RUN_REASON.handlerDefect)
            expect(run.reasonMessage).toContain("handler construction exploded")
            expect(run.finishedAt).toBeInstanceOf(Date)
          }

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)
          expect(
            (yield* lifecycle.getWorkItem(created.id)).stepRuns[0]!.status,
          ).toBe("failed")
        }),
      )
    })

    it("interrupts a slow handler and records Failed with a timeout reason", () => {
      const slowSteps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.gen(function* () {
            yield* Effect.sleep("200 millis")
            return {
              worktreePath: "/tmp/worktrees/too-slow",
              startingCommitOid: "abc123",
            }
          }),
      }

      const layer = makeWorkItemLifecycleLive({
        maxDurations: {
          create_worktree: Duration.millis(20),
          install_dependencies: Duration.minutes(15),
          validate_spec: Duration.hours(2),
          implement: Duration.hours(2),
          assess_changes: Duration.minutes(5),
          pre_commit: Duration.hours(2),
          review: Duration.hours(1),
          commit: Duration.minutes(5),
          create_pr: Duration.minutes(10),
          watch_pr_status_checks: Duration.minutes(5),
          resolve_pr_merge_conflict: Duration.hours(2),
          investigate_pr_status_checks: Duration.hours(2),
          mark_pr_ready_for_review: Duration.minutes(5),
          decide_pr_merge: Duration.minutes(15),
          merge_pr: Duration.minutes(5),
          close_issue: Duration.minutes(5),
          local_cleanup: Duration.minutes(5),
        },
      }).pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(
          Layer.succeed(LifecycleSteps, LifecycleSteps.of(slowSteps)),
        ),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(SqliteQueueServiceLive),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          expect(
            Duration.toMillis(lifecycle.maxDurations.create_worktree),
          ).toBe(20)

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const claimed = yield* queue.rawClaim(
            WORK_ITEM_LIFECYCLE_QUEUE,
            lifecycle.maxDurations.create_worktree,
          )
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isNone(claimed)) {
            return yield* Effect.die("expected lifecycle job")
          }

          const result = yield* lifecycle.runStep(
            (claimed.value.payload as { stepRunId: string }).stepRunId,
          )

          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("create_worktree")
            const run = result.workItem.stepRuns[0]!
            expect(run.status).toBe("failed")
            expect(run.reasonCode).toBe(STEP_RUN_REASON.timeout)
            expect(run.reasonMessage.toLowerCase()).toContain("maximum")
            expect(run.finishedAt).toBeInstanceOf(Date)
          }

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("create_worktree")
          expect(final.stepRuns[0]!.reasonCode).toBe(STEP_RUN_REASON.timeout)
        }).pipe(Effect.provide(layer)),
      )
    })
  })

  describe("retry", () => {
    const claimAndRunPending = Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const queue = yield* QueueService
      const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
      expect(Option.isSome(claimed)).toBe(true)
      if (Option.isNone(claimed)) {
        return yield* Effect.die("expected a queued lifecycle job")
      }
      const payload = claimed.value.payload as { stepRunId: string }
      return yield* lifecycle.runStep(payload.stepRunId)
    })

    it("creates a new Queued Step Run for a Failed pending step without changing state", () => {
      let attempts = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => {
          attempts += 1
          if (attempts === 1) {
            return Effect.fail(
              new LifecycleStepFailedError({ message: "first attempt failed" }),
            )
          }
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/retry-success",
            startingCommitOid: "abc123",
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const failed = yield* claimAndRunPending
          expect(failed._tag).toBe("processed")
          if (failed._tag === "processed") {
            expect(failed.workItem.stepRuns[0]!.status).toBe("failed")
          }

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("create_worktree")
          expect(retried.stepRuns).toHaveLength(2)
          expect(retried.stepRuns[0]!.status).toBe("failed")
          expect(retried.stepRuns[0]!.reasonCode).toBe(
            STEP_RUN_REASON.handlerFailed,
          )
          expect(retried.stepRuns[1]!.status).toBe("queued")
          expect(retried.stepRuns[1]!.step).toBe("create_worktree")
          expect(retried.stepRuns[1]!.id).not.toBe(retried.stepRuns[0]!.id)
          expect(retried.stepRuns[1]!.queueJobId).toMatch(
            /^qjob-[0-9A-HJKMNP-TV-Z]{26}$/,
          )

          const afterRetry = yield* claimAndRunPending
          expect(afterRetry._tag).toBe("processed")
          if (afterRetry._tag === "processed") {
            expect(afterRetry.workItem.state).toBe("install_dependencies")
            expect(afterRetry.workItem.worktreePath).toBe(
              "/tmp/worktrees/retry-success",
            )
            expect(
              afterRetry.workItem.stepRuns.map((run) => [run.step, run.status]),
            ).toEqual([
              ["create_worktree", "failed"],
              ["create_worktree", "succeeded"],
              ["install_dependencies", "queued"],
            ])
          }

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(remaining)).toBe(true)
        }),
      )
    })

    it("retains every prior Step Run across multiple retries", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "still failing" }),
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
          yield* claimAndRunPending
          yield* lifecycle.retry(created.id)
          yield* claimAndRunPending
          const afterSecondFail = yield* lifecycle.retry(created.id)

          expect(afterSecondFail.state).toBe("create_worktree")
          expect(afterSecondFail.stepRuns).toHaveLength(3)
          expect(afterSecondFail.stepRuns.map((run) => run.status)).toEqual([
            "failed",
            "failed",
            "queued",
          ])
          expect(afterSecondFail.stepRuns[0]!.reasonMessage).toContain(
            "still failing",
          )
          expect(afterSecondFail.stepRuns[1]!.reasonMessage).toContain(
            "still failing",
          )
          expect(afterSecondFail.stepRuns[0]!.finishedAt).not.toBeNull()
          expect(afterSecondFail.stepRuns[1]!.finishedAt).not.toBeNull()
        }),
      )
    })

    it("accepts retry after an Interrupted latest attempt for the pending step", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id
          const now = Date.now()

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'interrupted',
                 started_at = ?,
                 finished_at = ?,
                 reason_code = 'interrupted',
                 reason_message = 'worker lost',
                 updated_at = ?
             WHERE id = ?`,
            [now, now, now, stepRunId],
          )
          yield* Effect.sleep("2 millis")

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("create_worktree")
          expect(retried.stepRuns).toHaveLength(2)
          expect(retried.stepRuns[0]!.status).toBe("interrupted")
          expect(retried.stepRuns[1]!.status).toBe("queued")
        }),
      ))

    it("recovers a persisted terminal status-check failure into Watch", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const now = Date.now()

          yield* sql.unsafe(`DELETE FROM job_queue`)
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'succeeded', started_at = ?, finished_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, now, created.stepRuns[0]!.id],
          )
          yield* sql.unsafe(
            `UPDATE work_item
             SET state = 'failed',
                 failure_code = 'pr_status_checks_unresolved',
                 failure_message = 'Legacy unresolved checks',
                 holds_worker_slot = 0,
                 updated_at = ?
             WHERE id = ?`,
            [now, created.id],
          )

          const duplicate = yield* Effect.flip(
            lifecycle.implementNow(repository.id, issue.nativeId),
          )
          expect(duplicate).toBeInstanceOf(UnfinishedWorkItemExistsError)

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("watch_pr_status_checks")
          expect(retried.failureCode).toBeNull()
          expect(retried.failureMessage).toBeNull()
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "watch_pr_status_checks",
            status: "queued",
          })
        }),
      ))

    it("rejects terminal recovery when a newer Work Item exists for the Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository(sampleRepository)
          const now = Date.now()

          for (const [issueNumber, newerState] of [
            [41, "create_worktree"],
            [42, "complete"],
          ] as const) {
            yield* db.storeIssue({
              repositoryId: repository.id,
              issueNumber,
              ...sampleIssueFields,
              url: `https://github.com/acme/widgets/issues/${issueNumber}`,
            })
            const obsolete = yield* lifecycle.implementNow(
              repository.id,
              String(issueNumber),
            )
            yield* sql.unsafe(`DELETE FROM job_queue`)
            yield* sql.unsafe(
              `UPDATE step_run
               SET status = 'succeeded', started_at = ?, finished_at = ?, updated_at = ?
               WHERE id = ?`,
              [now, now, now, obsolete.stepRuns[0]!.id],
            )
            yield* sql.unsafe(
              `UPDATE work_item
               SET state = 'complete', holds_worker_slot = 0, updated_at = ?
               WHERE id = ?`,
              [now, obsolete.id],
            )

            const newer = yield* lifecycle.implementNow(
              repository.id,
              String(issueNumber),
            )
            yield* sql.unsafe(
              `UPDATE work_item
               SET state = 'failed',
                   failure_code = 'pr_status_checks_unresolved',
                   failure_message = 'Legacy unresolved checks',
                   updated_at = ?
               WHERE id = ?`,
              [now, obsolete.id],
            )
            if (newerState === "complete") {
              yield* sql.unsafe(`DELETE FROM job_queue`)
              yield* sql.unsafe(
                `UPDATE step_run
                 SET status = 'cancelled', finished_at = ?, updated_at = ?
                 WHERE work_item_id = ? AND status IN ('queued', 'running')`,
                [now, now, newer.id],
              )
              yield* sql.unsafe(
                `UPDATE work_item
                 SET state = 'complete', holds_worker_slot = 0, updated_at = ?
                 WHERE id = ?`,
                [now, newer.id],
              )
            }

            const error = yield* Effect.flip(lifecycle.retry(obsolete.id))
            expect(error).toBeInstanceOf(RetryNotEligibleError)
            if (error instanceof RetryNotEligibleError) {
              expect(error.reason).toBe("newer_work_item_exists")
            }

            const unchanged = yield* lifecycle.getWorkItem(obsolete.id)
            expect(unchanged.state).toBe("failed")
            expect(unchanged.failureCode).toBe("pr_status_checks_unresolved")
            expect(unchanged.stepRuns).toHaveLength(1)
          }
        }),
      ))

    it("rejects retry for Queued, Running, terminal, and never-failed Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          const queuedError = yield* Effect.flip(lifecycle.retry(created.id))
          expect(queuedError).toBeInstanceOf(ActiveStepRunExistsError)
          if (queuedError instanceof ActiveStepRunExistsError) {
            expect(queuedError.status).toBe("queued")
            expect(queuedError.workItemId).toBe(created.id)
          }

          const started = yield* lifecycle.runStep(created.stepRuns[0]!.id)
          expect(started._tag).toBe("processed")

          const neverFailed = yield* lifecycle.getWorkItem(created.id)
          expect(neverFailed.state).toBe("install_dependencies")
          const neverFailedError = yield* Effect.flip(
            lifecycle.retry(neverFailed.id),
          )
          expect(neverFailedError).toBeInstanceOf(ActiveStepRunExistsError)

          // Clear the next queued run and leave only a Succeeded prior run for create_worktree
          // so retry on install_dependencies has no failed latest attempt.
          const installQueued = neverFailed.stepRuns.find(
            (run) =>
              run.step === "install_dependencies" && run.status === "queued",
          )!
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'cancelled', finished_at = ?, updated_at = ?
             WHERE id = ?`,
            [Date.now(), Date.now(), installQueued.id],
          )

          const notEligible = yield* Effect.flip(
            lifecycle.retry(neverFailed.id),
          )
          expect(notEligible).toBeInstanceOf(RetryNotEligibleError)

          // Running rejection
          const { repository: repo2, issue: issue2 } = yield* Effect.gen(
            function* () {
              const db = yield* DbService
              const repository = yield* db.addRepository({
                ...sampleRepository,
                projectPath: "acme/widgets-running",
                localPath: "/repos/acme/widgets-running.git",
              })
              const issue = yield* db.storeIssue({
                repositoryId: repository.id,
                issueNumber: 43,
                ...sampleIssueFields,
                url: "https://github.com/acme/widgets/issues/43",
              })
              return { repository, issue }
            },
          )
          const runningItem = yield* lifecycle.implementNow(
            repo2.id,
            issue2.nativeId,
          )
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [Date.now(), Date.now(), runningItem.stepRuns[0]!.id],
          )
          const runningError = yield* Effect.flip(
            lifecycle.retry(runningItem.id),
          )
          expect(runningError).toBeInstanceOf(ActiveStepRunExistsError)
          if (runningError instanceof ActiveStepRunExistsError) {
            expect(runningError.status).toBe("running")
          }

          // Terminal rejection
          yield* sql.unsafe(
            `UPDATE work_item SET state = 'complete', updated_at = ? WHERE id = ?`,
            [Date.now(), created.id],
          )
          const terminalError = yield* Effect.flip(lifecycle.retry(created.id))
          expect(terminalError).toBeInstanceOf(WorkItemTerminalError)
          if (terminalError instanceof WorkItemTerminalError) {
            expect(terminalError.state).toBe("complete")
          }
        }),
      ))

    it("cannot create more than one active Step Run under concurrent Retry", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({
              message: "fail for concurrent retry",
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
          yield* claimAndRunPending

          const results = yield* Effect.all(
            [
              lifecycle.retry(created.id).pipe(Effect.result),
              lifecycle.retry(created.id).pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          )

          const successes = results.filter((result) => Result.isSuccess(result))
          const failures = results.filter((result) => Result.isFailure(result))
          expect(successes).toHaveLength(1)
          expect(failures).toHaveLength(1)
          if (Result.isFailure(failures[0]!)) {
            expect(failures[0].failure).toBeInstanceOf(ActiveStepRunExistsError)
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("create_worktree")
          const active = final.stepRuns.filter(
            (run) => run.status === "queued" || run.status === "running",
          )
          expect(active).toHaveLength(1)
          expect(
            final.stepRuns.filter((run) => run.status === "failed"),
          ).toHaveLength(1)
        }),
      )
    })

    it("recovers a Work Item Failed because its Issue was deleted, once the Issue is restored", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* db.deleteIssue(repository.id, issue.issueNumber)
          const failed = yield* claimAndRunPending
          expect(failed._tag).toBe("processed")
          if (failed._tag === "processed") {
            expect(failed.workItem.state).toBe("failed")
            expect(failed.workItem.failureCode).toBe("issue_not_found")
          }

          // Issue still missing: retryWorkItem's issue-closed exception
          // re-checks live state and finds nothing, so it stays terminal.
          const stillMissing = yield* Effect.flip(lifecycle.retry(created.id))
          expect(stillMissing).toBeInstanceOf(WorkItemTerminalError)

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
          })

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("install_dependencies")
          expect(retried.failureCode).toBeNull()
          expect(retried.failureMessage).toBeNull()
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "install_dependencies",
            status: "queued",
          })
        }),
      ))

    it("keeps a Work Item Failed for a closed Issue terminal while the Issue is still closed", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            state: "CLOSED",
          })
          const failed = yield* claimAndRunPending
          expect(failed._tag).toBe("processed")
          if (failed._tag === "processed") {
            expect(failed.workItem.state).toBe("failed")
            expect(failed.workItem.failureCode).toBe("issue_not_open")
          }

          const stillClosed = yield* Effect.flip(lifecycle.retry(created.id))
          expect(stillClosed).toBeInstanceOf(WorkItemTerminalError)
          if (stillClosed instanceof WorkItemTerminalError) {
            expect(stillClosed.state).toBe("failed")
          }

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            state: "OPEN",
          })

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("install_dependencies")
          expect(retried.failureCode).toBeNull()
        }),
      ))

    it("does not broaden retry eligibility for an unrelated terminal failure reason, even once the Issue is fixed", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            hasChildren: true,
          })
          const failed = yield* claimAndRunPending
          expect(failed._tag).toBe("processed")
          if (failed._tag === "processed") {
            expect(failed.workItem.state).toBe("failed")
            expect(failed.workItem.failureCode).toBe("issue_is_parent")
          }

          // The Issue's eligibility problem is fixed (no longer a Parent), but
          // "issue_is_parent" is not one of the two gated failure reasons, so
          // retry must remain refused exactly as before this feature.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            hasChildren: false,
          })

          const retryError = yield* Effect.flip(lifecycle.retry(created.id))
          expect(retryError).toBeInstanceOf(WorkItemTerminalError)
          if (retryError instanceof WorkItemTerminalError) {
            expect(retryError.state).toBe("failed")
          }
        }),
      ))

    it("re-runs Review rather than skipping into Commit when a needs_human Review succeeded the moment the Issue closed", () => {
      const reason = "auth bypass remains open"
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        review: () =>
          Effect.succeed({
            _tag: "needs_human" as const,
            reason,
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          // Reach Review pending (create_worktree, install_dependencies,
          // implement, assess_changes, pre_commit) before closing the Issue,
          // so Review itself is the Step Run whose success races the closure.
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            state: "CLOSED",
          })

          const afterReview = yield* claimAndRunPending
          expect(afterReview._tag).toBe("processed")
          if (afterReview._tag === "processed") {
            // Review's own needs_human outcome is superseded by the Issue
            // revalidation failure: the Work Item Fails, not Needs Human.
            expect(afterReview.workItem.state).toBe("failed")
            expect(afterReview.workItem.failureCode).toBe("issue_not_open")
            const reviewRun = afterReview.workItem.stepRuns.find(
              (run) => run.step === "review",
            )
            expect(reviewRun?.status).toBe("succeeded")
          }

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
          })

          // Must re-run Review (which would again land on needs_human) rather
          // than assume the linear default and jump straight to Commit,
          // silently bypassing the human-review gate.
          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("review")
          expect(retried.failureCode).toBeNull()
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "review",
            status: "queued",
          })
        }),
      )
    })

    it("re-runs Assess Changes rather than assuming has-changes when a NO_CHANGES outcome succeeded the moment the Issue was deleted", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        assessChanges: () =>
          Effect.succeed({
            _tag: "no_changes",
            completionSummary: "Done without file changes",
          }),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          // Reach Assess Changes pending (create_worktree,
          // install_dependencies, implement) before deleting the Issue.
          // "issue_not_found" is not covered by the NO_CHANGES -> Close Issue
          // carve-out (that only applies to "issue_not_open"), so this still
          // Fails the Work Item.
          yield* claimAndRunPending
          yield* claimAndRunPending
          yield* claimAndRunPending

          yield* db.deleteIssue(repository.id, issue.issueNumber)

          const afterAssess = yield* claimAndRunPending
          expect(afterAssess._tag).toBe("processed")
          if (afterAssess._tag === "processed") {
            expect(afterAssess.workItem.state).toBe("failed")
            expect(afterAssess.workItem.failureCode).toBe("issue_not_found")
            const assessRun = afterAssess.workItem.stepRuns.find(
              (run) => run.step === "assess_changes",
            )
            expect(assessRun?.status).toBe("succeeded")
          }

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
          })

          // Must re-run Assess Changes (which re-derives NO_CHANGES -> Close
          // Issue) rather than assume the linear has-changes default and jump
          // straight to Pre-Commit for a Work Item with nothing to commit.
          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("assess_changes")
          expect(retried.failureCode).toBeNull()
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "assess_changes",
            status: "queued",
          })
        }),
      )
    })

    it("recovers a Work Item Failed while Waiting for blockers once its Issue is restored", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository } = yield* seedActionableIssue

          const blockerIssue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 43,
            ...sampleIssueFields,
            state: "CLOSED",
          })
          const heldIssue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 44,
            ...sampleIssueFields,
            blockedBy: [
              {
                issueNumber: blockerIssue.issueNumber,
                issueUrl: "https://github.com/acme/widgets/issues/43",
              },
            ],
          })

          const created = yield* lifecycle.queue(
            repository.id,
            heldIssue.nativeId,
          )
          expect(created.waitingForBlockers).toBe(true)
          expect(created.worktreePath).toBeNull()
          expect(created.stepRuns).toHaveLength(0)

          // The blocking Issue vanishes entirely rather than merely staying
          // blocked, and the held Issue is deleted out from under the Work
          // Item — classifyHeldIssue Fails it with issue_not_found, exactly
          // the same terminal shape as the mid-flight revalidation path, with
          // no worktree and no Step Run ever having existed.
          yield* db.deleteIssue(repository.id, heldIssue.issueNumber)
          yield* lifecycle.releaseWaitingForBlockers(repository.id)

          const failed = yield* lifecycle.getWorkItem(created.id)
          expect(failed.state).toBe("failed")
          expect(failed.failureCode).toBe("issue_not_found")
          expect(failed.waitingForBlockers).toBe(false)
          expect(failed.stepRuns).toHaveLength(0)

          const stillMissing = yield* Effect.flip(lifecycle.retry(created.id))
          expect(stillMissing).toBeInstanceOf(WorkItemTerminalError)

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: heldIssue.issueNumber,
            ...sampleIssueFields,
          })

          // No Step Run ever ran: retry must resume at the very first
          // operational Step rather than assume any prior Step succeeded.
          const retried = yield* lifecycle.retry(created.id)
          expect(retried.state).toBe("create_worktree")
          expect(retried.failureCode).toBeNull()
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "create_worktree",
            status: "queued",
          })
        }),
      ))
  })

  describe("delivery safety and interruption", () => {
    it("marks a Running Step Run Interrupted when its queue job is missing", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRun = created.stepRuns[0]!
          const now = Date.now()

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, stepRun.id],
          )
          yield* sql.unsafe("DELETE FROM job_queue WHERE id = ?", [
            stepRun.queueJobId,
          ])

          yield* sql.unsafe(
            `UPDATE work_item
             SET holds_worker_slot = 1, updated_at = ?
             WHERE id = ?`,
            [now, created.id],
          )

          expect(yield* lifecycle.recoverOrphanedStepRuns).toBe(1)

          const recovered = yield* lifecycle.getWorkItem(created.id)
          expect(recovered.stepRuns[0]?.status).toBe("interrupted")
          expect(recovered.stepRuns[0]?.reasonCode).toBe(
            STEP_RUN_REASON.interrupted,
          )
          expect(recovered.stepRuns[0]?.reasonMessage).toBe(
            "Lifecycle Step lost its queue delivery",
          )
          expect(recovered.holdsWorkerSlot).toBe(false)
        }),
      ))

    it("marks a Running Step Run Interrupted when its final queue lease expires", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRun = created.stepRuns[0]!
          const now = Date.now()

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, stepRun.id],
          )
          yield* sql.unsafe(
            `UPDATE job_queue
             SET job_attempts = job_retry_limit,
                 locked_until = ?,
                 updated_at = ?
             WHERE id = ?`,
            [now + 60_000, now, stepRun.queueJobId],
          )

          expect(yield* lifecycle.recoverOrphanedStepRuns).toBe(0)

          yield* sql.unsafe(
            `UPDATE job_queue SET locked_until = ?, updated_at = ? WHERE id = ?`,
            [now - 1, now, stepRun.queueJobId],
          )

          expect(yield* lifecycle.recoverOrphanedStepRuns).toBe(1)

          const recovered = yield* lifecycle.getWorkItem(created.id)
          expect(recovered.stepRuns[0]?.status).toBe("interrupted")
          expect(recovered.stepRuns[0]?.reasonCode).toBe(
            STEP_RUN_REASON.interrupted,
          )
          expect(recovered.holdsWorkerSlot).toBe(false)
          const remainingJobs = (yield* sql.unsafe(
            `SELECT id FROM job_queue WHERE id = ?`,
            [stepRun.queueJobId],
          )) as readonly { readonly id: string }[]
          expect(remainingJobs).toHaveLength(0)
        }),
      ))

    it("interrupts a Running Step Run with a still-valid queue lock on prior-worker reconciliation", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRun = created.stepRuns[0]!
          const now = Date.now()
          const lockUntil = now + Duration.toMillis(Duration.hours(2))

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, stepRun.id],
          )
          yield* sql.unsafe(
            `UPDATE job_queue
             SET locked_until = ?,
                 job_attempts = 0,
                 updated_at = ?
             WHERE id = ?`,
            [lockUntil, now, stepRun.queueJobId],
          )
          yield* sql.unsafe(
            `UPDATE work_item
             SET holds_worker_slot = 1, updated_at = ?
             WHERE id = ?`,
            [now, created.id],
          )

          // Lease-only orphan recovery must not touch a healthy-looking lock.
          expect(yield* lifecycle.recoverOrphanedStepRuns).toBe(0)

          expect(yield* lifecycle.interruptRunningStepRunsFromPriorWorker).toBe(
            1,
          )

          const recovered = yield* lifecycle.getWorkItem(created.id)
          expect(recovered.stepRuns[0]?.status).toBe("interrupted")
          expect(recovered.stepRuns[0]?.reasonCode).toBe(
            STEP_RUN_REASON.workerRestarted,
          )
          expect(recovered.stepRuns[0]?.reasonMessage).toContain(
            "stopped or restarted",
          )
          expect(recovered.holdsWorkerSlot).toBe(false)

          const remainingJobs = (yield* sql.unsafe(
            `SELECT id FROM job_queue WHERE id = ?`,
            [stepRun.queueJobId],
          )) as readonly { readonly id: string }[]
          expect(remainingJobs).toHaveLength(0)

          // No silent redelivery / auto-rerun of the interrupted step.
          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(claimed)).toBe(true)

          // Operator Retry still works.
          const retried = yield* lifecycle.retry(created.id)
          expect(retried.stepRuns).toHaveLength(2)
          expect(retried.stepRuns[0]!.status).toBe("interrupted")
          expect(retried.stepRuns[1]!.status).toBe("queued")
        }),
      ))

    it("does not interrupt live Running Step Runs during periodic orphan recovery", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRun = created.stepRuns[0]!
          const now = Date.now()

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, stepRun.id],
          )
          yield* sql.unsafe(
            `UPDATE job_queue
             SET locked_until = ?, job_attempts = 0, updated_at = ?
             WHERE id = ?`,
            [now + 60_000, now, stepRun.queueJobId],
          )

          expect(yield* lifecycle.recoverOrphanedStepRuns).toBe(0)

          const stillRunning = yield* lifecycle.getWorkItem(created.id)
          expect(stillRunning.stepRuns[0]?.status).toBe("running")
        }),
      ))

    it("acknowledges a stale delivery without invoking a handler", () => {
      let createCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => {
          createCalls += 1
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/stale-delivery",
            startingCommitOid: "abc123",
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id
          const jobId = created.stepRuns[0]!.queueJobId!

          const first = yield* lifecycle.runStep(stepRunId)
          expect(first._tag).toBe("processed")
          expect(createCalls).toBe(1)

          const second = yield* lifecycle.runStep(stepRunId)
          expect(second).toEqual({ _tag: "noop" })
          expect(createCalls).toBe(1)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(remaining)).toBe(true)
          if (Option.isSome(remaining)) {
            expect(remaining.value.jobId).not.toBe(jobId)
          }

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("install_dependencies")
          expect(
            final.stepRuns.filter((run) => run.step === "create_worktree"),
          ).toHaveLength(1)
        }),
      )
    })

    it("marks a Running Step Run Interrupted on lease-expiry redelivery without rerunning the handler", () => {
      let createCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => {
          createCalls += 1
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/should-not-rerun",
            startingCommitOid: "abc123",
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id
          const jobId = created.stepRuns[0]!.queueJobId!
          const now = Date.now()
          const startedAt =
            now -
            Duration.toMillis(lifecycle.maxDurations.create_worktree) -
            1_000

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [startedAt, now, stepRunId],
          )
          yield* sql.unsafe(
            `UPDATE job_queue
             SET locked_until = ?, updated_at = ?
             WHERE id = ?`,
            [now - 1, now, jobId],
          )

          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isNone(claimed)) {
            return yield* Effect.die("expected redelivered lifecycle job")
          }
          expect(claimed.value.jobId).toBe(jobId)

          const result = yield* lifecycle.runStep(stepRunId)
          expect(result._tag).toBe("noop")
          expect(createCalls).toBe(0)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("create_worktree")
          const run = final.stepRuns[0]!
          expect(run.status).toBe("interrupted")
          expect(run.reasonCode).toBe(STEP_RUN_REASON.interrupted)
          expect(run.reasonMessage).toBeTruthy()
          expect(run.startedAt).toBeInstanceOf(Date)
          expect(run.finishedAt).toBeInstanceOf(Date)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.stepRuns).toHaveLength(2)
          expect(retried.stepRuns[0]!.status).toBe("interrupted")
          expect(retried.stepRuns[1]!.status).toBe("queued")
        }),
      )
    })

    it("interrupts a stale OpenCode session-slot wait on lease redelivery", () => {
      let createCalls = 0
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () => {
          createCalls += 1
          return Effect.succeed({
            worktreePath: "/tmp/worktrees/should-not-rerun-wait",
            startingCommitOid: "abc123",
          })
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id
          const jobId = created.stepRuns[0]!.queueJobId!
          const now = Date.now()
          const maxMs = Duration.toMillis(
            lifecycle.maxDurations.create_worktree,
          )
          const startedAt = now - maxMs - 5_000

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running',
                 started_at = ?,
                 session_wait_started_at = ?,
                 session_wait_ms = 0,
                 reason_code = ?,
                 reason_message = ?,
                 updated_at = ?
             WHERE id = ?`,
            [
              startedAt,
              startedAt + 100,
              STEP_RUN_REASON.waitingForAgentTurn,
              "Waiting for an OpenCode session slot",
              now,
              stepRunId,
            ],
          )
          yield* sql.unsafe(
            `UPDATE job_queue
             SET locked_until = ?, updated_at = ?
             WHERE id = ?`,
            [now - 1, now, jobId],
          )

          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)

          const result = yield* lifecycle.runStep(stepRunId)
          expect(result._tag).toBe("noop")
          expect(createCalls).toBe(0)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.stepRuns[0]!.status).toBe("interrupted")
          expect(final.stepRuns[0]!.reasonCode).toBe(
            STEP_RUN_REASON.interrupted,
          )
        }),
      )
    })

    it("does not timeout solely for OpenCode session-slot wait longer than maxDuration", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            const rows = (yield* sql.unsafe(
              `SELECT id FROM step_run WHERE status = 'running' LIMIT 1`,
            )) as readonly { readonly id: string }[]
            const stepRunId = rows[0]!.id
            const waitStart = Date.now()
            yield* sql.unsafe(
              `UPDATE step_run
               SET session_wait_started_at = ?,
                   reason_code = ?,
                   reason_message = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                waitStart,
                STEP_RUN_REASON.waitingForAgentTurn,
                "Waiting for an OpenCode session slot",
                waitStart,
                stepRunId,
              ],
            )
            // Wall time well past maxDuration (20ms) while wait freezes the clock.
            yield* Effect.sleep("80 millis")
            const waitEnd = Date.now()
            yield* sql.unsafe(
              `UPDATE step_run
               SET session_wait_ms = session_wait_ms + ?,
                   session_wait_started_at = NULL,
                   reason_code = NULL,
                   reason_message = NULL,
                   updated_at = ?
               WHERE id = ?`,
              [waitEnd - waitStart, waitEnd, stepRunId],
            )
            return {
              worktreePath: "/tmp/worktrees/after-session-wait",
              startingCommitOid: "abc123",
            }
          }),
      }

      const layer = makeWorkItemLifecycleLive({
        maxDurations: {
          create_worktree: Duration.millis(20),
          install_dependencies: Duration.minutes(15),
          validate_spec: Duration.hours(2),
          implement: Duration.hours(2),
          assess_changes: Duration.minutes(5),
          pre_commit: Duration.hours(2),
          review: Duration.hours(1),
          commit: Duration.minutes(5),
          create_pr: Duration.minutes(10),
          watch_pr_status_checks: Duration.minutes(5),
          resolve_pr_merge_conflict: Duration.hours(2),
          investigate_pr_status_checks: Duration.hours(2),
          mark_pr_ready_for_review: Duration.minutes(5),
          decide_pr_merge: Duration.minutes(15),
          merge_pr: Duration.minutes(5),
          close_issue: Duration.minutes(5),
          local_cleanup: Duration.minutes(5),
        },
      }).pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(
          Layer.succeed(LifecycleSteps, LifecycleSteps.of(steps)),
        ),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(SqliteQueueServiceLive),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isNone(claimed)) {
            return yield* Effect.die("expected lifecycle job")
          }

          const result = yield* lifecycle.runStep(
            (claimed.value.payload as { stepRunId: string }).stepRunId,
          )
          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.state).toBe("install_dependencies")
            expect(result.workItem.stepRuns[0]!.status).toBe("succeeded")
          }
        }).pipe(Effect.provide(layer)),
      )
    })

    it("still times out when productive work exceeds maxDuration after a session wait", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            const rows = (yield* sql.unsafe(
              `SELECT id FROM step_run WHERE status = 'running' LIMIT 1`,
            )) as readonly { readonly id: string }[]
            const stepRunId = rows[0]!.id
            const waitStart = Date.now()
            yield* sql.unsafe(
              `UPDATE step_run
               SET session_wait_started_at = ?,
                   reason_code = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                waitStart,
                STEP_RUN_REASON.waitingForAgentTurn,
                waitStart,
                stepRunId,
              ],
            )
            yield* Effect.sleep("40 millis")
            const waitEnd = Date.now()
            yield* sql.unsafe(
              `UPDATE step_run
               SET session_wait_ms = session_wait_ms + ?,
                   session_wait_started_at = NULL,
                   reason_code = NULL,
                   updated_at = ?
               WHERE id = ?`,
              [waitEnd - waitStart, waitEnd, stepRunId],
            )
            // Productive overrun after the wait.
            yield* Effect.sleep("80 millis")
            return {
              worktreePath: "/tmp/worktrees/productive-overrun",
              startingCommitOid: "abc123",
            }
          }),
      }

      const layer = makeWorkItemLifecycleLive({
        maxDurations: {
          create_worktree: Duration.millis(30),
          install_dependencies: Duration.minutes(15),
          validate_spec: Duration.hours(2),
          implement: Duration.hours(2),
          assess_changes: Duration.minutes(5),
          pre_commit: Duration.hours(2),
          review: Duration.hours(1),
          commit: Duration.minutes(5),
          create_pr: Duration.minutes(10),
          watch_pr_status_checks: Duration.minutes(5),
          resolve_pr_merge_conflict: Duration.hours(2),
          investigate_pr_status_checks: Duration.hours(2),
          mark_pr_ready_for_review: Duration.minutes(5),
          decide_pr_merge: Duration.minutes(15),
          merge_pr: Duration.minutes(5),
          close_issue: Duration.minutes(5),
          local_cleanup: Duration.minutes(5),
        },
      }).pipe(
        Layer.provideMerge(stubActiveAgentBackendLayer()),
        Layer.provideMerge(stubGitHubServiceLayer()),
        Layer.provideMerge(stubGitLabServiceLayer()),
        Layer.provideMerge(stubAzureDevOpsServiceLayer()),
        Layer.provideMerge(stubLinearServiceLayer()),
        Layer.provideMerge(
          Layer.succeed(LifecycleSteps, LifecycleSteps.of(steps)),
        ),
        Layer.provideMerge(DbServiceLive),
        Layer.provideMerge(SqliteQueueServiceLive),
        Layer.provideMerge(DatabaseTest),
      )

      return Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          yield* lifecycle.implementNow(repository.id, issue.nativeId)
          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isNone(claimed)) {
            return yield* Effect.die("expected lifecycle job")
          }

          const result = yield* lifecycle.runStep(
            (claimed.value.payload as { stepRunId: string }).stepRunId,
          )
          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            const run = result.workItem.stepRuns[0]!
            expect(run.status).toBe("failed")
            expect(run.reasonCode).toBe(STEP_RUN_REASON.timeout)
          }
        }).pipe(Effect.provide(layer)),
      )
    })

    it("records Interrupted when the handler is fiber-interrupted before an outcome is established", () => {
      const hangForever: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.gen(function* () {
            yield* Effect.sleep("10 seconds")
            return {
              worktreePath: "/tmp/worktrees/never",
              startingCommitOid: "abc123",
            }
          }),
      }

      return runWithSteps(
        hangForever,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id

          const fiber = yield* Effect.forkChild(lifecycle.runStep(stepRunId))
          yield* Effect.sleep("30 millis")
          yield* Fiber.interrupt(fiber)

          const final = yield* lifecycle.getWorkItem(created.id)
          expect(final.state).toBe("create_worktree")
          const run = final.stepRuns[0]!
          expect(run.status).toBe("interrupted")
          expect(run.reasonCode).toBe(STEP_RUN_REASON.interrupted)
          expect(run.finishedAt).toBeInstanceOf(Date)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.stepRuns[1]!.status).toBe("queued")
        }),
      )
    })
  })

  describe("abandon", () => {
    it("abandons a Queued Work Item, cancels the Step Run, and removes its queue job", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          const abandoned = yield* lifecycle.abandon(created.id)
          expect(abandoned.state).toBe("abandoned")
          expect(abandoned.stepRuns).toHaveLength(1)
          const run = abandoned.stepRuns[0]!
          expect(run.status).toBe("cancelled")
          expect(run.startedAt).toBeNull()
          expect(run.finishedAt).toBeInstanceOf(Date)
          expect(run.reasonCode).toBe(STEP_RUN_REASON.abandoned)
          expect(run.reasonMessage).toBeTruthy()

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const late = yield* lifecycle.runStep(run.id)
          expect(late).toEqual({ _tag: "noop" })

          const next = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(next.id).not.toBe(created.id)
          expect(next.state).toBe("create_worktree")

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(listed.map((item) => item.id)).toEqual([created.id, next.id])
          expect(listed[0]!.state).toBe("abandoned")
        }),
      ))

    it("abandons after Failed or Interrupted runs while preserving Step Run history", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "fail then abandon" }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(job)).toBe(true)
          if (Option.isNone(job)) {
            return yield* Effect.die("expected job")
          }
          yield* lifecycle.runStep(
            (job.value.payload as { stepRunId: string }).stepRunId,
          )

          const afterFail = yield* lifecycle.getWorkItem(created.id)
          expect(afterFail.stepRuns[0]!.status).toBe("failed")

          const abandoned = yield* lifecycle.abandon(created.id)
          expect(abandoned.state).toBe("abandoned")
          expect(abandoned.stepRuns).toHaveLength(1)
          expect(abandoned.stepRuns[0]!.status).toBe("failed")
          expect(abandoned.stepRuns[0]!.reasonMessage).toContain(
            "fail then abandon",
          )

          const second = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const now = Date.now()
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'interrupted',
                 started_at = ?,
                 finished_at = ?,
                 reason_code = ?,
                 reason_message = 'worker lost',
                 updated_at = ?
             WHERE id = ?`,
            [
              now,
              now,
              STEP_RUN_REASON.interrupted,
              now,
              second.stepRuns[0]!.id,
            ],
          )
          if (second.stepRuns[0]!.queueJobId) {
            yield* queue
              .acknowledge(second.stepRuns[0]!.queueJobId)
              .pipe(Effect.catch(() => Effect.void))
          }

          const abandonedInterrupted = yield* lifecycle.abandon(second.id)
          expect(abandonedInterrupted.state).toBe("abandoned")
          expect(abandonedInterrupted.stepRuns[0]!.status).toBe("interrupted")

          const third = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(third.id).not.toBe(created.id)
          expect(third.id).not.toBe(second.id)

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(listed).toHaveLength(3)
          expect(listed.map((item) => item.state)).toEqual([
            "abandoned",
            "abandoned",
            "create_worktree",
          ])
        }),
      )
    })

    it("rejects abandon for terminal Work Items and while a Step Run is Running", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [Date.now(), Date.now(), created.stepRuns[0]!.id],
          )

          const runningError = yield* Effect.flip(lifecycle.abandon(created.id))
          expect(runningError).toBeInstanceOf(WorkItemHasRunningStepError)
          if (runningError instanceof WorkItemHasRunningStepError) {
            expect(runningError.workItemId).toBe(created.id)
            expect(runningError.stepRunId).toBe(created.stepRuns[0]!.id)
          }

          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'failed', finished_at = ?, updated_at = ?
             WHERE id = ?`,
            [Date.now(), Date.now(), created.stepRuns[0]!.id],
          )
          const abandoned = yield* lifecycle.abandon(created.id)
          expect(abandoned.state).toBe("abandoned")

          const terminalError = yield* Effect.flip(
            lifecycle.abandon(created.id),
          )
          expect(terminalError).toBeInstanceOf(WorkItemTerminalError)
          if (terminalError instanceof WorkItemTerminalError) {
            expect(terminalError.state).toBe("abandoned")
          }

          yield* sql.unsafe(
            `UPDATE work_item SET state = 'complete', updated_at = ? WHERE id = ?`,
            [Date.now(), created.id],
          )
          const completeError = yield* Effect.flip(
            lifecycle.abandon(created.id),
          )
          expect(completeError).toBeInstanceOf(WorkItemTerminalError)
        }),
      ))

    it("cannot abandon while a concurrently started handler is Running", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const release = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              worktreePath: "/tmp/worktrees/concurrent-abandon",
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

          const running = yield* Effect.forkChild(
            lifecycle.runStep(created.stepRuns[0]!.id),
          )
          yield* Deferred.await(started)

          const error = yield* Effect.flip(lifecycle.abandon(created.id))
          expect(error).toBeInstanceOf(WorkItemHasRunningStepError)
          expect((yield* lifecycle.getWorkItem(created.id)).state).toBe(
            "create_worktree",
          )

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(running)
        }),
      )
    })
  })

  describe("Repository removal", () => {
    it("rejects removal while a Step Run is Running and leaves data unchanged", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [Date.now(), Date.now(), created.stepRuns[0]!.id],
          )

          const error = yield* Effect.flip(db.removeRepository(repository.id))
          expect(error).toBeInstanceOf(RepositoryHasRunningStepError)
          if (error instanceof RepositoryHasRunningStepError) {
            expect(error.repositoryId).toBe(repository.id)
            expect(error.stepRunId).toBe(created.stepRuns[0]!.id)
            expect(error.workItemId).toBe(created.id)
          }

          expect(yield* db.listRepositories).toHaveLength(1)
          expect(
            yield* lifecycle.listWorkItemsForIssue(
              repository.id,
              issue.nativeId,
            ),
          ).toHaveLength(1)
          const jobs = yield* sql.unsafe(
            "SELECT id FROM job_queue WHERE id = ?",
            [created.stepRuns[0]!.queueJobId],
          )
          expect(jobs).toHaveLength(1)
          expect(
            (yield* lifecycle.getWorkItem(created.id)).stepRuns[0]!.status,
          ).toBe("running")
        }),
      ))

    it("removes queued and Failed history with the Repository when nothing is Running", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "failed before removal" }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const failed = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const failedJob = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          if (Option.isNone(failedJob)) {
            return yield* Effect.die("expected job")
          }
          yield* lifecycle.runStep(
            (failedJob.value.payload as { stepRunId: string }).stepRunId,
          )
          const afterFailure = yield* lifecycle.getWorkItem(failed.id)
          expect(afterFailure.stepRuns[0]!.status).toBe("failed")

          yield* lifecycle.abandon(failed.id)

          const stillQueued = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(stillQueued.state).toBe("create_worktree")
          expect(
            (yield* lifecycle.listWorkItemsForIssue(
              repository.id,
              issue.nativeId,
            )).map((item) => item.state),
          ).toEqual(["abandoned", "create_worktree"])

          yield* db.removeRepository(repository.id)

          expect(yield* db.listRepositories).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM work_item")).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM step_run")).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM issue")).toEqual([])
          expect(
            yield* sql.unsafe("SELECT id FROM job_queue WHERE id IN (?, ?)", [
              failed.stepRuns[0]!.queueJobId,
              stillQueued.stepRuns[0]!.queueJobId,
            ]),
          ).toEqual([])
        }),
      )
    })

    it("rolls back all lifecycle and Repository changes when removal fails", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* sql.unsafe(
            `CREATE TRIGGER reject_repository_removal
             BEFORE DELETE ON repository
             BEGIN
               SELECT RAISE(ABORT, 'injected removal failure');
             END`,
          )

          const error = yield* Effect.flip(db.removeRepository(repository.id))
          expect(error._tag).toBe("DatabaseError")

          expect(yield* db.listRepositories).toHaveLength(1)
          expect(yield* db.listIssues(repository.id)).toHaveLength(1)
          const unchanged = yield* lifecycle.getWorkItem(created.id)
          expect(unchanged.state).toBe("create_worktree")
          expect(unchanged.stepRuns[0]!.status).toBe("queued")

          const queued = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(queued)).toBe(true)
          if (Option.isSome(queued)) {
            expect(queued.value.jobId).toBe(created.stepRuns[0]!.queueJobId)
          }
        }),
      ))
  })

  describe("reset", () => {
    it("deletes a Queued Work Item, acks its job, and allows Implement Now again", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )

          const deletedId = yield* lifecycle.reset(created.id)
          expect(deletedId).toBe(created.id)

          const missing = yield* Effect.flip(lifecycle.getWorkItem(created.id))
          expect(missing).toBeInstanceOf(WorkItemNotFoundError)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(listed).toHaveLength(0)

          const next = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(next.id).not.toBe(created.id)
          expect(next.state).toBe("create_worktree")
        }),
      ))

    it("interrupts a Running Step Run, deletes history, and proceeds", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ?`,
            [Date.now(), Date.now(), created.stepRuns[0]!.id],
          )

          const deletedId = yield* lifecycle.reset(created.id)
          expect(deletedId).toBe(created.id)

          const missing = yield* Effect.flip(lifecycle.getWorkItem(created.id))
          expect(missing).toBeInstanceOf(WorkItemNotFoundError)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const next = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(next.id).not.toBe(created.id)
        }),
      ))

    it("interrupts and awaits the active handler before cleanup", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const interrupted = await Effect.runPromise(Deferred.make<void>())
      const cleanupStarted = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(interrupted, undefined)),
          ),
        removeWorktree: () =>
          Deferred.await(interrupted).pipe(
            Effect.andThen(Deferred.succeed(cleanupStarted, undefined)),
            Effect.asVoid,
          ),
      }

      await runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue
          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          if (Option.isNone(job)) {
            return yield* Effect.die("expected job")
          }

          const runFiber = yield* lifecycle
            .runStep((job.value.payload as { stepRunId: string }).stepRunId)
            .pipe(Effect.forkChild)
          yield* Deferred.await(started)

          expect(yield* lifecycle.reset(created.id)).toBe(created.id)
          expect(yield* Deferred.isDone(interrupted)).toBe(true)
          expect(yield* Deferred.isDone(cleanupStarted)).toBe(true)
          yield* Fiber.join(runFiber)

          const missing = yield* Effect.flip(lifecycle.getWorkItem(created.id))
          expect(missing).toBeInstanceOf(WorkItemNotFoundError)
        }),
      )
    })

    it("preserves the Work Item when worktree cleanup fails", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        removeWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "worktree is locked" }),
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

          const error = yield* Effect.flip(lifecycle.reset(created.id))
          expect(error).toBeInstanceOf(ResetCleanupError)

          const preserved = yield* lifecycle.getWorkItem(created.id)
          expect(preserved.id).toBe(created.id)
          expect(preserved.stepRuns[0]!.status).toBe("queued")
        }),
      )
    })

    it.each(["attached", "standalone"] as const)(
      "keeps the %s Implement worktree across restart until the exact turn is confirmed stopped",
      async (kind) => {
        let implementStarted: Deferred.Deferred<void>
        let stopping: Deferred.Deferred<void>
        let finishStopping: Deferred.Deferred<void>
        let cleaned = false
        let serverActive = true
        let implementCalls = 0
        const message =
          "Could not confirm that OpenCode session ses_old stopped."
        const target: PendingImplementStop =
          kind === "attached"
            ? { sessionId: "ses_old", serverKey: "original" }
            : {
                sessionId: "ses_old",
                invocation: {
                  unit: "test-unit.service",
                  cgroupPath: "/sys/fs/cgroup/test-unit.service",
                },
              }
        const recoveryHint =
          "invocation" in target
            ? target.invocation.unit
            : "original OpenCode server"
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          implement: (context) =>
            Effect.gen(function* () {
              implementCalls += 1
              if (context.trackImplementStop === undefined) {
                return yield* Effect.die("Missing stop tracking")
              }
              yield* context.trackImplementStop
                .started(target)
                .pipe(Effect.orDie)
              yield* Deferred.succeed(implementStarted, undefined)
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(stopping, undefined).pipe(
                  Effect.andThen(Deferred.await(finishStopping)),
                ),
              ),
            ),
          removeWorktree: () =>
            Effect.sync(() => {
              cleaned = true
            }),
        }
        const backend = {
          verifyImplementStopped: (
            _backendId: string,
            input: PendingImplementStop,
          ) =>
            Effect.suspend(() => {
              expect(input).toMatchObject(target)
              return serverActive
                ? Effect.fail(new AgentBackendConfigError({ message }))
                : Effect.void
            }),
        }
        const dir = await mkdtemp(join(tmpdir(), "rfa-implement-stop-"))
        const dbPath = join(dir, "restart.db")
        try {
          const workItemId = await Effect.runPromise(
            Effect.gen(function* () {
              implementStarted = yield* Deferred.make<void>()
              stopping = yield* Deferred.make<void>()
              finishStopping = yield* Deferred.make<void>()
              const lifecycle = yield* WorkItemLifecycle
              const queue = yield* QueueService
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )

              for (const step of ["create_worktree", "install_dependencies"]) {
                const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
                if (Option.isNone(job))
                  return yield* Effect.die(`expected ${step}`)
                yield* lifecycle.runStep(
                  (job.value.payload as { stepRunId: string }).stepRunId,
                )
              }
              const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
              if (Option.isNone(job))
                return yield* Effect.die("expected Implement")
              const running = yield* lifecycle
                .runStep((job.value.payload as { stepRunId: string }).stepRunId)
                .pipe(Effect.forkChild)
              yield* Deferred.await(implementStarted).pipe(
                Effect.timeout("3 seconds"),
              )

              const reset = Effect.flip(lifecycle.reset(created.id))
              const resetting = yield* reset.pipe(Effect.forkChild)
              yield* Deferred.await(stopping).pipe(Effect.timeout("3 seconds"))
              const removedBeforeConfirmation = cleaned
              yield* Deferred.succeed(finishStopping, undefined)
              expect(removedBeforeConfirmation).toBe(false)

              const failure = yield* Fiber.join(resetting)
              expect(failure).toBeInstanceOf(ResetCleanupError)
              expect(failure.message).toContain(message)
              expect(failure.message).toContain(recoveryHint)
              expect(cleaned).toBe(false)
              yield* Fiber.join(running)
              return created.id
            }).pipe(
              Effect.provide(makeRestartTestLayer(steps, dbPath, backend)),
            ),
          )
          await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const queue = yield* QueueService
              const failure = yield* Effect.flip(lifecycle.reset(workItemId))
              expect(failure).toBeInstanceOf(ResetCleanupError)
              expect(failure.message).toContain(message)
              expect(cleaned).toBe(false)
              expect((yield* lifecycle.getWorkItem(workItemId)).id).toBe(
                workItemId,
              )

              yield* lifecycle.retry(workItemId)
              const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
              if (Option.isNone(job))
                return yield* Effect.die("expected retried Implement")
              yield* lifecycle.runStep(
                (job.value.payload as { stepRunId: string }).stepRunId,
              )
              expect(implementCalls).toBe(1)
              expect(
                (yield* lifecycle.getWorkItem(workItemId)).stepRuns.find(
                  (step) =>
                    step.status === "failed" && step.step === "implement",
                )?.reasonMessage,
              ).toContain(
                kind === "attached"
                  ? "then retry Implement"
                  : "Use Reset and follow its recovery instructions if it cannot confirm the turn stopped.",
              )

              serverActive = false
              expect(yield* lifecycle.reset(workItemId)).toBe(workItemId)
              expect(cleaned).toBe(true)
            }).pipe(
              Effect.provide(makeRestartTestLayer(steps, dbPath, backend)),
            ),
          )
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      },
    )

    it("deletes terminal Abandoned and Failed Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const abandoned = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* lifecycle.abandon(abandoned.id)

          const deletedAbandoned = yield* lifecycle.reset(abandoned.id)
          expect(deletedAbandoned).toBe(abandoned.id)

          const afterAbandoned = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(afterAbandoned).toHaveLength(0)

          const failed = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const now = Date.now()
          yield* sql.unsafe(`DELETE FROM job_queue`)
          yield* sql.unsafe(
            `UPDATE step_run
             SET status = 'failed', started_at = ?, finished_at = ?, updated_at = ?
             WHERE id = ?`,
            [now, now, now, failed.stepRuns[0]!.id],
          )
          yield* sql.unsafe(
            `UPDATE work_item
             SET state = 'failed',
                 failure_code = 'issue_not_found',
                 failure_message = 'Issue is no longer present in the Issue store',
                 holds_worker_slot = 0,
                 updated_at = ?
             WHERE id = ?`,
            [now, failed.id],
          )
          expect((yield* lifecycle.getWorkItem(failed.id)).state).toBe("failed")
          expect(
            (yield* lifecycle.getWorkItem(failed.id)).stepRuns,
          ).toHaveLength(1)

          const deletedFailed = yield* lifecycle.reset(failed.id)
          expect(deletedFailed).toBe(failed.id)

          const missing = yield* Effect.flip(lifecycle.getWorkItem(failed.id))
          expect(missing).toBeInstanceOf(WorkItemNotFoundError)

          const afterFailed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(afterFailed).toHaveLength(0)
        }),
      ))

    it("calls removeWorktree with Work Item context before finishing", () => {
      const seen: LifecycleStepContext[] = []
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.succeed({
            worktreePath: "/tmp/worktrees/reset-me",
            startingCommitOid: "abc123",
          }),
        removeWorktree: (context) => {
          seen.push(context)
          return Effect.void
        },
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(job)).toBe(true)
          if (Option.isNone(job)) {
            return yield* Effect.die("expected job")
          }
          yield* lifecycle.runStep(
            (job.value.payload as { stepRunId: string }).stepRunId,
          )

          const afterCreate = yield* lifecycle.getWorkItem(created.id)
          expect(afterCreate.worktreePath).toBe("/tmp/worktrees/reset-me")

          yield* lifecycle.reset(created.id)

          expect(seen).toHaveLength(1)
          expect(seen[0]).toEqual({
            workItemId: created.id,
            repositoryId: repository.id,
            origin: "issue",
            issueNumber: issue.issueNumber,
            issueSource: created.issueSource,
            issueTitle: issue.title,
            agentBackend: "opencode",
            model: "",
            thinkingLevel: null,
            reviewModel: "",
            reviewThinkingLevel: null,
            worktreePath: "/tmp/worktrees/reset-me",
            startingCommitOid: "abc123",
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          })
        }),
      )
    })

    it("rejects reset for an unknown Work Item", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const error = yield* Effect.flip(
            lifecycle.reset("wi-01AAAAAAAAAAAAAAAAAAAAAAAA"),
          )
          expect(error).toBeInstanceOf(WorkItemNotFoundError)
        }),
      ))
  })

  describe("pause and start", () => {
    const claimAndRunPending = Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const queue = yield* QueueService
      const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
      expect(Option.isSome(claimed)).toBe(true)
      if (Option.isNone(claimed)) {
        return yield* Effect.die("expected a queued lifecycle job")
      }
      const payload = claimed.value.payload as { stepRunId: string }
      return yield* lifecycle.runStep(payload.stepRunId)
    })

    it("marks a Work Item paused and cancels queued Step Runs", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          expect(created.paused).toBe(false)
          expect(created.stepRuns[0]!.status).toBe("queued")

          const paused = yield* lifecycle.pause(created.id)
          expect(paused.paused).toBe(true)
          expect(paused.stepRuns).toHaveLength(1)
          expect(paused.stepRuns[0]!.status).toBe("cancelled")
          expect(paused.stepRuns[0]!.reasonCode).toBe(STEP_RUN_REASON.paused)

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const again = yield* lifecycle.pause(created.id)
          expect(again.paused).toBe(true)
        }),
      ))

    it("starts a paused Work Item and enqueues the current Lifecycle Step", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* lifecycle.pause(created.id)

          const started = yield* lifecycle.start(created.id)
          expect(started.paused).toBe(false)
          expect(started.state).toBe("create_worktree")
          expect(started.stepRuns.map((run) => run.status)).toEqual([
            "cancelled",
            "queued",
          ])
          expect(started.stepRuns[1]!.step).toBe("create_worktree")

          const idle = yield* lifecycle.start(created.id)
          expect(idle.paused).toBe(false)
          expect(idle.stepRuns).toHaveLength(2)
        }),
      ))

    it("advances state while paused without enqueueing the next Step Run", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const release = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              worktreePath: "/tmp/worktrees/paused-drain",
              startingCommitOid: "abc123",
            }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = created.stepRuns[0]!.id

          const fiber = yield* Effect.forkChild(lifecycle.runStep(stepRunId))
          yield* Deferred.await(started)

          const paused = yield* lifecycle.pause(created.id)
          expect(paused.paused).toBe(true)
          expect(
            paused.stepRuns.find((run) => run.id === stepRunId)?.status,
          ).toBe("running")

          yield* Deferred.succeed(release, undefined)
          const result = yield* Fiber.join(fiber)
          expect(result._tag).toBe("processed")
          if (result._tag === "processed") {
            expect(result.workItem.paused).toBe(true)
            expect(result.workItem.state).toBe("install_dependencies")
            expect(
              result.workItem.stepRuns.map((run) => [run.step, run.status]),
            ).toEqual([["create_worktree", "succeeded"]])
          }

          const remaining = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)

          const afterStart = yield* lifecycle.start(created.id)
          expect(afterStart.paused).toBe(false)
          expect(afterStart.state).toBe("install_dependencies")
          expect(afterStart.stepRuns.at(-1)).toMatchObject({
            step: "install_dependencies",
            status: "queued",
          })
        }),
      )
    })

    it("rejects Retry while paused and allows it after Start", () => {
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Effect.fail(
            new LifecycleStepFailedError({ message: "fail for retry" }),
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
          yield* claimAndRunPending
          yield* lifecycle.pause(created.id)

          const blocked = yield* Effect.flip(lifecycle.retry(created.id))
          expect(blocked).toBeInstanceOf(RetryNotEligibleError)
          if (blocked instanceof RetryNotEligibleError) {
            expect(blocked.reason).toBe("paused")
          }

          const started = yield* lifecycle.start(created.id)
          expect(started.paused).toBe(false)
          // failed latest still needs explicit Retry after Start
          expect(started.stepRuns.every((run) => run.status !== "queued")).toBe(
            true,
          )

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.stepRuns.at(-1)?.status).toBe("queued")
        }),
      )
    })

    it("rejects pause and start for terminal Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const sql = yield* SqlClient.SqlClient
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          yield* sql.unsafe(
            `UPDATE work_item SET state = 'complete', updated_at = ? WHERE id = ?`,
            [Date.now(), created.id],
          )

          const pauseError = yield* Effect.flip(lifecycle.pause(created.id))
          expect(pauseError).toBeInstanceOf(WorkItemTerminalError)

          const startError = yield* Effect.flip(lifecycle.start(created.id))
          expect(startError).toBeInstanceOf(WorkItemTerminalError)

          const interruptError = yield* Effect.flip(
            lifecycle.interrupt(created.id),
          )
          expect(interruptError).toBeInstanceOf(WorkItemTerminalError)
        }),
      ))
  })

  describe("interrupt", () => {
    it("stops a paused running Step Run as interrupted/paused and keeps the Work Item", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const handlerFinished = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(handlerFinished, undefined)),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-keep",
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
          const stepRunId = created.stepRuns[0]!.id
          expect(created.sessionId).toBeNull()
          expect(created.worktreePath).toBeNull()

          const fiber = yield* Effect.forkChild(lifecycle.runStep(stepRunId))
          yield* Deferred.await(started)

          const paused = yield* lifecycle.pause(created.id)
          expect(paused.paused).toBe(true)
          expect(paused.holdsWorkerSlot).toBe(true)
          expect(
            paused.stepRuns.find((run) => run.id === stepRunId)?.status,
          ).toBe("running")

          const interrupted = yield* lifecycle.interrupt(created.id)
          expect(interrupted.id).toBe(created.id)
          expect(interrupted.paused).toBe(false)
          expect(interrupted.holdsWorkerSlot).toBe(false)
          expect(interrupted.worktreePath).toBe(created.worktreePath)
          expect(interrupted.sessionId).toBe(created.sessionId)
          expect(
            interrupted.stepRuns.find((run) => run.id === stepRunId),
          ).toMatchObject({
            status: "interrupted",
            reasonCode: STEP_RUN_REASON.paused,
          })

          expect(yield* Deferred.isDone(handlerFinished)).toBe(true)
          const result = yield* Fiber.join(fiber)
          expect(result._tag).toBe("processed")

          const after = yield* lifecycle.getWorkItem(created.id)
          expect(after.paused).toBe(false)
          expect(after.holdsWorkerSlot).toBe(false)
          expect(after.stepRuns.at(-1)).toMatchObject({
            id: stepRunId,
            status: "interrupted",
            reasonCode: STEP_RUN_REASON.paused,
          })
        }),
      )
    })

    it.each(["confirmed", "unconfirmed"] as const)(
      "records a %s OpenCode stop during Review and gates Retry on it",
      async (outcome) => {
        const dir = await mkdtemp(join(tmpdir(), "rfa-review-stop-"))
        await Bun.$`git init -q && git -c user.name=Test -c user.email=test@example.org commit -qm initial --allow-empty`
          .cwd(dir)
          .quiet()
        const started = await Effect.runPromise(Deferred.make<void>())
        const target = {
          sessionId: "ses_test_implement_session",
          serverKey: "original",
          localPid: 12345,
        }
        let serverActive = true
        let turns = 0
        const backend: Parameters<typeof stubActiveAgentBackendLayer>[0] = {
          continueTurn: (_backendId, input) =>
            Effect.gen(function* () {
              turns += 1
              const track = input.trackTurnStop
              if (track === undefined)
                return yield* Effect.die("Review turn has no stop tracker")
              yield* track.started(target).pipe(Effect.orDie)
              if (turns > 1) {
                yield* track.stopped(target).pipe(Effect.orDie)
                return {
                  sessionId: target.sessionId,
                  assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
                }
              }
              return yield* Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  outcome === "confirmed"
                    ? track.stopped(target).pipe(Effect.orDie)
                    : Effect.void,
                ),
              )
            }),
          verifyImplementStopped: (_backendId, input) =>
            Effect.suspend(() => {
              expect(input).toMatchObject({ ...target, forRetry: true })
              return serverActive
                ? Effect.fail(
                    new AgentBackendConfigError({
                      message: "2 of its subagent sessions are still running.",
                    }),
                  )
                : Effect.void
            }),
        }
        // The production Review step and turn routing, over a scripted backend.
        const steps = Layer.effect(
          LifecycleSteps,
          Effect.gen(function* () {
            const live = yield* LifecycleSteps
            return LifecycleSteps.of({
              ...successfulSteps,
              createWorktree: () =>
                Effect.succeed({
                  worktreePath: dir,
                  startingCommitOid: "abc123",
                }),
              review: live.review,
            })
          }),
        ).pipe(
          Layer.provide(
            LifecycleStepsLive.pipe(
              Layer.provide(SharedAgentTurnAdmissionLive),
              Layer.provide(
                Layer.succeed(CheckoutExecution, localCheckoutExecution),
              ),
              Layer.provide(Layer.mock(AgentBackend, {})),
              Layer.provide(disabledKeymaxxerLayer),
              Layer.provide(stubActiveAgentBackendLayer(backend)),
              Layer.provide(stubGitHubServiceLayer()),
              Layer.provide(stubLinearServiceLayer()),
              Layer.provide(stubGitLabServiceLayer()),
              Layer.provide(stubAzureDevOpsServiceLayer()),
              Layer.provide(BunServices.layer),
            ),
          ),
        )
        const mayBeRunning =
          "OpenCode session ses_test_implement_session or its subagents may still be running."
        try {
          await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const { id } = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )
              const runQueued = Effect.gen(function* () {
                const next = (yield* lifecycle.getWorkItem(id)).stepRuns.find(
                  (run) => run.status === "queued",
                )
                if (next === undefined)
                  return yield* Effect.die("Expected a queued Step Run")
                return yield* lifecycle.runStep(next.id)
              })
              while ((yield* lifecycle.getWorkItem(id)).state !== "review")
                yield* runQueued
              const running = yield* runQueued.pipe(Effect.forkChild)
              yield* Deferred.await(started).pipe(Effect.timeout("3 seconds"))
              yield* lifecycle.pause(id)
              const interrupted = yield* lifecycle.interrupt(id)
              yield* Fiber.join(running)
              const stopped = interrupted.stepRuns.at(-1)
              expect(stopped).toMatchObject({
                step: "review",
                status: "interrupted",
                reasonCode: STEP_RUN_REASON.paused,
              })
              expect(interrupted.holdsWorkerSlot).toBe(false)

              if (outcome === "confirmed") {
                expect(stopped?.reasonMessage).not.toContain("may still be")
              } else {
                expect(stopped?.reasonMessage).toContain(mayBeRunning)
                yield* lifecycle.retry(id)
                yield* runQueued
                const blocked = yield* lifecycle.getWorkItem(id)
                expect(turns).toBe(1)
                expect(blocked.stepRuns.at(-1)).toMatchObject({
                  step: "review",
                  status: "failed",
                })
                expect(blocked.stepRuns.at(-1)?.reasonMessage).toContain(
                  `${mayBeRunning} Wait for them to finish or stop them in OpenCode, then retry. No new turn was started. 2 of its subagent`,
                )
                serverActive = false
              }
              yield* lifecycle.retry(id)
              yield* runQueued
              expect(turns).toBe(2)
              const resumed = yield* lifecycle.getWorkItem(id)
              expect(resumed.sessionId).toBe("ses_test_implement_session")
              expect(
                resumed.stepRuns.findLast((run) => run.step === "review"),
              ).toMatchObject({ status: "succeeded" })
            }).pipe(
              Effect.provide(
                makeRestartTestLayer(steps, join(dir, "test.db"), backend),
              ),
            ),
          )
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      },
    )

    it("rejects Interrupt when the Work Item is not paused or has no running Step Run", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const created = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const notPaused = yield* Effect.flip(lifecycle.interrupt(created.id))
          expect(notPaused).toBeInstanceOf(InterruptNotEligibleError)
          if (notPaused instanceof InterruptNotEligibleError) {
            expect(notPaused.reason).toBe("not_paused")
          }

          const paused = yield* lifecycle.pause(created.id)
          expect(paused.stepRuns[0]!.status).toBe("cancelled")
          const noRunning = yield* Effect.flip(lifecycle.interrupt(created.id))
          expect(noRunning).toBeInstanceOf(InterruptNotEligibleError)
          if (noRunning instanceof InterruptNotEligibleError) {
            expect(noRunning.reason).toBe("no_running_step")
          }

          const missing = yield* Effect.flip(lifecycle.interrupt("wi-missing"))
          expect(missing).toBeInstanceOf(WorkItemNotFoundError)
        }),
      ))

    it("keeps Pause and allows Start when Interrupt loses to a successful drain", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const release = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-drain-race",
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
          const stepRunId = created.stepRuns[0]!.id
          const fiber = yield* Effect.forkChild(lifecycle.runStep(stepRunId))
          yield* Deferred.await(started)
          yield* lifecycle.pause(created.id)

          yield* Deferred.succeed(release, undefined)
          const ran = yield* Fiber.join(fiber)
          expect(ran._tag).toBe("processed")

          const drained = yield* lifecycle.getWorkItem(created.id)
          expect(drained.paused).toBe(true)
          expect(
            drained.stepRuns.find((run) => run.id === stepRunId)?.status,
          ).toBe("succeeded")

          const afterInterrupt = yield* lifecycle
            .interrupt(created.id)
            .pipe(
              Effect.catchTag("InterruptNotEligibleError", (error) =>
                error.reason === "no_running_step"
                  ? lifecycle.getWorkItem(created.id)
                  : Effect.fail(error),
              ),
            )
          expect(afterInterrupt.paused).toBe(true)
          expect(
            afterInterrupt.stepRuns.find((run) => run.id === stepRunId)?.status,
          ).toBe("succeeded")

          const startedAfter = yield* lifecycle.start(created.id)
          expect(startedAfter.paused).toBe(false)
          expect(startedAfter.stepRuns.at(-1)).toMatchObject({
            step: startedAfter.state,
            status: "queued",
          })
        }),
      )
    })

    it("does not unpause a successful drain that finishes during Interrupt", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const release = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-drain-during",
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
          const stepRunId = created.stepRuns[0]!.id
          const runFiber = yield* Effect.forkChild(lifecycle.runStep(stepRunId))
          yield* Deferred.await(started)
          yield* lifecycle.pause(created.id)

          yield* Deferred.succeed(release, undefined)
          const interruptFiber = yield* Effect.forkChild(
            lifecycle.interrupt(created.id),
          )
          yield* Fiber.join(runFiber)
          yield* Fiber.await(interruptFiber)

          const after = yield* lifecycle.getWorkItem(created.id)
          const target = after.stepRuns.find((run) => run.id === stepRunId)
          expect(target?.status === "succeeded" ? after.paused : true).toBe(
            true,
          )
          if (target?.status === "succeeded") {
            expect(after.paused).toBe(true)
            const startedAfter = yield* lifecycle.start(created.id)
            expect(startedAfter.paused).toBe(false)
            expect(startedAfter.stepRuns.at(-1)?.status).toBe("queued")
          } else {
            expect(target).toMatchObject({
              status: "interrupted",
              reasonCode: STEP_RUN_REASON.paused,
            })
            expect(after.paused).toBe(false)
          }
        }),
      )
    })

    it("retries the current step after Interrupt and does not Start it", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-retry",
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
          yield* lifecycle.interrupt(created.id)
          yield* Fiber.join(fiber)

          const startedAfter = yield* lifecycle.start(created.id)
          expect(startedAfter.paused).toBe(false)
          expect(
            startedAfter.stepRuns.every((run) => run.status !== "queued"),
          ).toBe(true)

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.stepRuns.at(-1)).toMatchObject({
            step: "create_worktree",
            status: "queued",
          })
        }),
      )
    })

    it("rejects Autonomous Retry for reason paused and accepts explicit Retry", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-autonomous",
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
          yield* lifecycle.interrupt(created.id)
          yield* Fiber.join(fiber)

          const blocked = yield* Effect.flip(
            lifecycle.retry(created.id, { autonomous: { maxRetries: 3 } }),
          )
          expect(blocked).toBeInstanceOf(RetryNotEligibleError)
          if (blocked instanceof RetryNotEligibleError) {
            expect(blocked.reason).toBe("paused")
          }

          const retried = yield* lifecycle.retry(created.id)
          expect(retried.stepRuns.at(-1)?.status).toBe("queued")
        }),
      )
    })

    it("releases the Worker Slot after Interrupt and admits a waiter", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-slot",
              startingCommitOid: "abc123",
            }),
          ),
      }

      return runWithSteps(
        steps,
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const config = yield* db.getConfig
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 1,
          })

          const firstIssue = yield* seedActionableIssue
          const waiterRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-waiter.git",
            projectPath: "acme/widgets-waiter",
          })
          const waiterIssue = yield* db.storeIssue({
            repositoryId: waiterRepo.id,
            issueNumber: 43,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets-waiter/issues/43",
          })

          const first = yield* lifecycle.implementNow(
            firstIssue.repository.id,
            firstIssue.issue.nativeId,
          )
          const waiter = yield* lifecycle.implementNow(
            waiterRepo.id,
            waiterIssue.nativeId,
          )
          expect(waiter.waitingSince).not.toBeNull()

          const fiber = yield* Effect.forkChild(
            lifecycle.runStep(first.stepRuns[0]!.id),
          )
          yield* Deferred.await(started)
          yield* lifecycle.pause(first.id)
          expect((yield* lifecycle.getWorkItem(first.id)).holdsWorkerSlot).toBe(
            true,
          )
          expect(
            (yield* lifecycle.getWorkItem(waiter.id)).waitingSince,
          ).not.toBeNull()

          yield* lifecycle.interrupt(first.id)
          yield* Fiber.join(fiber)

          const afterFirst = yield* lifecycle.getWorkItem(first.id)
          const admittedWaiter = yield* lifecycle.getWorkItem(waiter.id)
          expect(afterFirst.holdsWorkerSlot).toBe(false)
          expect(admittedWaiter.holdsWorkerSlot).toBe(true)
          expect(admittedWaiter.waitingSince).toBeNull()
          expect(admittedWaiter.stepRuns).toHaveLength(1)
        }),
      )
    })

    it("allows Abandon after Interrupt", async () => {
      const started = await Effect.runPromise(Deferred.make<void>())
      const steps: LifecycleStepsShape = {
        ...successfulSteps,
        createWorktree: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.as({
              worktreePath: "/tmp/worktrees/interrupt-abandon",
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

          const runningError = yield* Effect.flip(lifecycle.abandon(created.id))
          expect(runningError).toBeInstanceOf(WorkItemHasRunningStepError)

          yield* lifecycle.interrupt(created.id)
          yield* Fiber.join(fiber)

          const abandoned = yield* lifecycle.abandon(created.id)
          expect(abandoned.state).toBe("abandoned")
          expect(abandoned.id).toBe(created.id)
        }),
      )
    })
  })

  describe("Retry with a pending OpenCode Implement stop", () => {
    const runJob = Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const queue = yield* QueueService
      const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
      if (Option.isNone(job))
        return yield* Effect.die("Expected a queued Step Run")
      return yield* lifecycle.runStep(
        (job.value.payload as { stepRunId: string }).stepRunId,
      )
    })

    it.each([
      "legacy",
      "legacy changed",
      "legacy failed submission",
      "no checkpoint changed",
      "no checkpoint failed submission",
      "no checkpoint delivered",
      "no checkpoint delivered then interrupted",
      "no checkpoint delivered then changed",
      "no checkpoint unchanged",
      "completed",
      "crash attached",
      "crash standalone",
      "crash deleted file",
      "crash without reflog",
      "crash without reflog moved branch",
      "crash linked moved branch",
      "crash linked unchanged",
      "crash missing timestamp",
      "crash changed",
      "interrupted",
      "unsubmitted start",
      "unsubmitted continuation",
      "unconfirmed client",
      "transient",
      "missing",
      "worktree",
      "instructions",
      "operator",
      "invalid",
      "clarification",
      "clarification interrupted before stop",
    ] as const)(
      "rechecks a persisted plain prompt on Retry after restart: %s",
      async (scenario) => {
        const dir = await mkdtemp(join(tmpdir(), "rfa-plain-implement-stop-"))
        const dbPath = join(dir, "restart.db")
        const worktreePath = join(dir, "worktree")
        const editedFile = join(worktreePath, "completed.txt")
        const marker = "READY_FOR_AGENT_RESULT: DECISION_NEEDED"
        const clarification = scenario.startsWith("clarification")
        const crashed = scenario.startsWith("crash")
        const untracked = scenario.startsWith("no checkpoint")
        const legacy = scenario.startsWith("legacy")
        const failedSubmission = scenario.endsWith("failed submission")
        const delivered = scenario.startsWith("no checkpoint delivered")
        const interruptedAfterDelivery =
          scenario === "no checkpoint delivered then interrupted"
        const linked = scenario.startsWith("crash linked")
        const bare = join(dir, "repo.git")
        const movedBranch = scenario.endsWith("moved branch")
        const changedAfterCrash = scenario === "crash changed"
        const unknownCompletion = scenario === "crash missing timestamp"
        const recoveredFinal =
          scenario === "completed" ||
          (crashed && !changedAfterCrash && !movedBranch && !unknownCompletion)
        let completedAt = 0
        const target = {
          sessionId: "ses_saved_plain",
          ...(scenario === "crash standalone"
            ? { invocation: { unit: "original", cgroupPath: "/fixture" } }
            : { serverKey: "original", localPid: 12345 }),
          ...(legacy ? {} : { promptDigest: "unique-turn-digest" }),
        }
        let implementCalls = 0
        const prompts: string[] = []
        const turnBackend = AgentBackend.of({
          inspect: () => Effect.die("Unexpected backend inspection"),
          startTurn: (input) =>
            Effect.gen(function* () {
              const track = input.trackImplementStop
              if (track === undefined)
                return yield* Effect.die("Missing stop tracker")
              prompts.push(input.prompt)
              if (implementCalls > 0) {
                expect(scenario).toBe("missing")
                implementCalls++
                return { sessionId: "ses_fresh", assistantText: "Done" }
              }
              expect(input.prompt).toContain(
                clarification
                  ? "Inspect the failing runs"
                  : "Implement GitHub issue",
              )
              if (untracked) {
                if (!input.onSessionId)
                  return yield* Effect.die("Missing session observer")
                yield* input.onSessionId(target.sessionId).pipe(Effect.orDie)
              } else yield* track.started(target).pipe(Effect.orDie)
              implementCalls += 1
              if (scenario === "crash deleted file")
                yield* Effect.promise(() =>
                  rm(join(worktreePath, "obsolete.txt")),
                )
              yield* Effect.promise(() => writeFile(editedFile, "first turn"))
              yield* Effect.promise(() =>
                writeFile(
                  join(worktreePath, ".ready-for-agent", "scope.md"),
                  "Progress: already checked the build",
                ),
              )
              if (
                !legacy &&
                !untracked &&
                !crashed &&
                scenario !== "unconfirmed client"
              )
                yield* track.stopped(target).pipe(Effect.orDie)
              if (scenario === "transient") {
                return yield* AgentBackendExitError.new({
                  cwd: worktreePath,
                  exitCode: 1,
                  classification: "retryable_provider_error",
                  providerCode: "server_overloaded",
                  message: "Selected model is at capacity.",
                })
              }
              return yield* new AgentBackendConfigError({
                message:
                  "OpenCode API client was interrupted during stop confirmation",
              })
            }),
          continueTurn: (input) =>
            Effect.gen(function* () {
              const track = input.trackImplementStop
              if (track === undefined)
                return yield* Effect.die("Missing stop tracker")
              expect(input.sessionId).toBe(target.sessionId)
              prompts.push(input.prompt)
              if (failedSubmission && prompts.length === 2)
                return yield* new AgentBackendConfigError({
                  message: "Client failed to launch before submission",
                })
              if (delivered) {
                implementCalls++
                input.onPromptAccepted?.()
                if (prompts.length === 2 && interruptedAfterDelivery)
                  return yield* Effect.interrupt
                if (prompts.length === 2)
                  return yield* new AgentBackendConfigError({
                    message:
                      "Interrupted after the session received the prompt",
                  })
                return { sessionId: target.sessionId, assistantText: "Done" }
              }
              expect(input.cwd).toBe(worktreePath)
              expect(
                yield* Effect.promise(() => readFile(editedFile, "utf8")),
              ).toBe(
                scenario === "worktree" || changedAfterCrash
                  ? "later edit"
                  : "first turn",
              )
              const replacement = {
                ...target,
                promptDigest: "continuation-digest",
              }
              yield* track.started(replacement).pipe(Effect.orDie)
              implementCalls += 1
              if (scenario === "clarification interrupted before stop")
                return yield* Effect.interrupt
              yield* track.stopped(replacement).pipe(Effect.orDie)
              if (
                scenario === "unsubmitted continuation" &&
                implementCalls === 2
              )
                return yield* new AgentBackendConfigError({
                  message: "Client exited before submission",
                })
              if (clarification) {
                return yield* new AgentBackendConfigError({
                  message: "Failed to read clarification",
                })
              }
              return { sessionId: target.sessionId, assistantText: "Done" }
            }),
        })
        const steps = Layer.effect(
          LifecycleSteps,
          Effect.gen(function* () {
            const services = yield* Effect.context<
              | DbService
              | SqlClient.SqlClient
              | ActiveAgentBackend
              | GitHubService
              | LinearService
            >()
            return LifecycleSteps.of({
              ...successfulSteps,
              createWorktree: () =>
                Effect.promise(async () => {
                  if (linked) {
                    await Bun.$`git init --bare -q ${bare}`.quiet()
                    await Bun.$`git --git-dir=${bare} worktree add -q -b topic ${worktreePath}`.quiet()
                  } else {
                    await mkdir(worktreePath)
                    await Bun.$`git init -q`.cwd(worktreePath).quiet()
                  }
                  if (scenario.startsWith("crash without reflog"))
                    await Bun.$`git config core.logAllRefUpdates false`
                      .cwd(worktreePath)
                      .quiet()
                  if (scenario === "crash deleted file") {
                    await writeFile(join(worktreePath, "obsolete.txt"), "old")
                    await Bun.$`git add obsolete.txt`.cwd(worktreePath).quiet()
                  }
                  await Bun.$`git -c user.name=Test -c user.email=test@example.org commit -qm initial --allow-empty`
                    .cwd(worktreePath)
                    .quiet()
                  return { worktreePath, startingCommitOid: "abc123" }
                }),
              implementFingerprint: (cwd) =>
                implementFingerprint(cwd).pipe(
                  Effect.provide(BunServices.layer),
                ),
              unchangedSinceImplementReply: (cwd, time) =>
                unchangedSinceImplementReply(cwd, time).pipe(
                  Effect.provide(BunServices.layer),
                ),
              implement: (context) =>
                implement(context).pipe(
                  Effect.provideContext(services),
                  Effect.provideService(AgentBackend, turnBackend),
                  Effect.provide(disabledKeymaxxerLayer),
                  Effect.provide(BunServices.layer),
                ),
            })
          }),
        )
        try {
          const id = await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )
              yield* runJob
              yield* runJob
              if (legacy || untracked) yield* TestClock.setTime(1000)
              if (clarification) {
                yield* (yield* SqlClient.SqlClient).unsafe(
                  `UPDATE work_item SET origin = 'ci_repair', ci_repair_default_branch = 'main',
                   issue_number = NULL, issue_tracker = NULL, issue_native_id = NULL,
                   issue_display_id = NULL, issue_url = NULL WHERE id = ?`,
                  [created.id],
                )
              }
              yield* runJob
              const failed = yield* lifecycle.getWorkItem(created.id)
              completedAt = Date.now()
              expect(failed.stepRuns.at(-1)).toMatchObject({
                step: "implement",
                status: "failed",
              })
              if (scenario === "transient")
                expect(failed.stepRuns.at(-1)?.reasonCode).toBe(
                  STEP_RUN_REASON.transientProviderError,
                )
              if (
                scenario === "instructions" ||
                scenario === "legacy changed" ||
                scenario === "no checkpoint changed" ||
                delivered ||
                failedSubmission ||
                scenario === "unsubmitted continuation"
              ) {
                if (legacy || untracked) yield* TestClock.setTime(2000)
                yield* (yield* DbService).storeIssue({
                  ...sampleIssueFields,
                  repositoryId: repository.id,
                  issueNumber: 42,
                  body: "Include the migration",
                })
              }
              if (
                scenario === "operator" ||
                scenario === "unsubmitted continuation"
              ) {
                yield* (yield* SqlClient.SqlClient).unsafe(
                  "UPDATE work_item SET resume_answer = ? WHERE id = ?",
                  ["Use the smaller scope", created.id],
                )
              }
              return created.id
            }).pipe(Effect.provide(makeRestartTestLayer(steps, dbPath))),
          )
          let blocked: string | undefined
          // File timestamps can lag Date.now() by a clock tick. Without a gap,
          // a later change can look older than the completed reply.
          if (movedBranch || changedAfterCrash) await Bun.sleep(20)
          if (movedBranch) {
            const commit =
              await Bun.$`git -c user.name=Test -c user.email=test@example.org commit-tree HEAD^{tree} -p HEAD -m later`
                .cwd(worktreePath)
                .text()
            if (linked) {
              const log = (
                await Bun.$`git rev-parse --path-format=absolute --git-path logs/HEAD`
                  .cwd(worktreePath)
                  .text()
              ).trim()
              const before = await readFile(log, "utf8")
              await Bun.$`git --git-dir=${bare} update-ref refs/heads/topic ${commit.trim()}`.quiet()
              expect(await readFile(log, "utf8")).toBe(before)
            } else {
              await Bun.$`git update-ref HEAD ${commit.trim()}`
                .cwd(worktreePath)
                .quiet()
            }
          }
          if (scenario === "worktree" || changedAfterCrash)
            await writeFile(editedFile, "later edit")
          const backend = {
            recoverImplementTurn: (backendId, input) => {
              expect(backendId).toBe("opencode")
              expect(input).toMatchObject({
                ...target,
                cwd: worktreePath,
                ...(implementCalls > 1
                  ? { promptDigest: "continuation-digest" }
                  : {}),
              })
              if (blocked)
                return Effect.fail(
                  new AgentBackendConfigError({
                    message: `then retry Implement: ${blocked}`,
                  }),
                )
              if (scenario === "missing")
                return Effect.succeed("missing" as const)
              if (
                scenario === "unsubmitted start" ||
                scenario === "unconfirmed client" ||
                (scenario === "unsubmitted continuation" &&
                  implementCalls === 2)
              )
                return Effect.succeed("unsubmitted" as const)
              if (scenario === "interrupted" || scenario === "transient")
                return Effect.succeed(undefined)
              if (
                scenario === "clarification interrupted before stop" &&
                implementCalls === 2
              )
                return Effect.succeed(undefined)
              if (clarification)
                return Effect.succeed({
                  sessionId: target.sessionId,
                  assistantText: marker,
                })
              return Effect.succeed({
                sessionId: target.sessionId,
                ...(unknownCompletion ? {} : { completedAt }),
                assistantText:
                  scenario === "invalid"
                    ? "READY_FOR_AGENT_RESULT: DECISION_NEEDED\nTrailing text"
                    : "Verified.",
              })
            },
            verifyImplementStopped: (backendId, input) =>
              Effect.suspend(() => {
                expect(backendId).toBe("opencode")
                expect(input).toMatchObject({
                  ...target,
                  cwd: worktreePath,
                  forRetry: true,
                })
                return blocked === undefined
                  ? Effect.void
                  : Effect.fail(
                      new AgentBackendConfigError({ message: blocked }),
                    )
              }),
          } satisfies Parameters<typeof stubActiveAgentBackendLayer>[0]
          if (delivered) {
            await Effect.runPromise(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                yield* TestClock.setTime(2500)
                yield* lifecycle.retry(id)
                yield* runJob
                expect(prompts[1]).toContain("Include the migration")
                const item = yield* lifecycle.getWorkItem(id)
                const latest = item.stepRuns.at(-1)
                expect(latest?.status).toBe(
                  interruptedAfterDelivery ? "interrupted" : "failed",
                )
                expect(latest?.reasonDetail).toContain("deliveredInput")
                expect(latest?.reasonDetail).not.toContain(
                  "Include the migration",
                )
                if (scenario === "no checkpoint delivered then changed") {
                  yield* TestClock.setTime(2800)
                  yield* (yield* DbService).storeIssue({
                    ...sampleIssueFields,
                    repositoryId: item.repositoryId,
                    issueNumber: 42,
                    body: "Add rollback support",
                  })
                }
              }).pipe(
                Effect.provide(makeRestartTestLayer(steps, dbPath, backend)),
              ),
            )
          }
          await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const pending = sql.unsafe<{
                pending_implement_stop: string | null
              }>("SELECT pending_implement_stop FROM work_item WHERE id = ?", [
                id,
              ])
              const saved = (yield* pending)[0]?.pending_implement_stop
              if (legacy || untracked) yield* TestClock.setTime(3000)
              if (untracked) expect(saved).toBeNull()
              else {
                expect(saved).toContain(target.sessionId)
                expect(saved).not.toContain("already checked")
                expect(saved).not.toContain("Implement GitHub")
              }
              for (const condition of legacy || recoveredFinal
                ? ["still active", "server unreachable"]
                : []) {
                blocked = condition
                yield* lifecycle.retry(id)
                yield* runJob
                const item = yield* lifecycle.getWorkItem(id)
                expect(item.state).toBe("implement")
                const latest = item.stepRuns.at(-1)
                expect(latest?.status).toBe("failed")
                expect(latest?.reasonMessage).toContain(condition)
                expect(latest?.reasonMessage).toContain("then retry Implement")
                expect(implementCalls).toBe(1)
                expect((yield* pending)[0]?.pending_implement_stop).toBe(saved)
              }
              blocked = undefined
              yield* lifecycle.retry(id)
              yield* runJob
              if (delivered) {
                expect(prompts[2]).toContain("only unfinished")
                expect(prompts[2]).not.toContain("Include the migration")
                if (scenario === "no checkpoint delivered then changed")
                  expect(prompts[2]).toContain("Add rollback support")
                else expect(prompts[2]).not.toContain("issue_body")
              }
              if (failedSubmission) {
                expect(prompts[1]).toContain("Include the migration")
                expect((yield* pending)[0]?.pending_implement_stop).toBe(saved)
                expect(implementCalls).toBe(1)
                yield* TestClock.setTime(4000)
                yield* lifecycle.retry(id)
                yield* runJob
                expect(prompts[2]).toContain("Include the migration")
              }
              if (scenario === "unconfirmed client" || unknownCompletion) {
                const item = yield* lifecycle.getWorkItem(id)
                expect(item.stepRuns.at(-1)?.reasonMessage).toContain(
                  unknownCompletion
                    ? "Cannot verify the worktree"
                    : "not been confirmed stopped",
                )
                expect(implementCalls).toBe(1)
                expect((yield* pending)[0]?.pending_implement_stop).toBe(saved)
                return
              }
              if (scenario === "unsubmitted continuation") {
                yield* lifecycle.retry(id)
                yield* runJob
                expect(prompts[2]).toContain("Include the migration")
                expect(prompts[2]).toContain("Use the smaller scope")
                expect(prompts[2]).toEqual(prompts[1])
              }
              if (clarification) {
                expect(prompts[1]).toContain(
                  "only the missing operator question",
                )
                expect(prompts[1]).not.toContain("Inspect the failing runs")
                yield* lifecycle.retry(id)
                yield* runJob
                const rejected = yield* lifecycle.getWorkItem(id)
                expect(rejected.state).toBe("implement")
                expect(rejected.stepRuns.at(-1)?.reasonMessage).toContain(
                  scenario === "clarification interrupted before stop"
                    ? "one permitted Implement report clarification"
                    : "one permitted clarification",
                )
                expect(implementCalls).toBe(2)
                return
              }
              if (scenario === "invalid") {
                yield* lifecycle.retry(id)
                yield* runJob
                const rejected = yield* lifecycle.getWorkItem(id)
                expect(rejected.state).toBe("implement")
                expect(rejected.stepRuns.at(-1)?.reasonMessage).toContain(
                  "invalid decision marker",
                )
                expect(implementCalls).toBe(1)
                return
              }
              const recovered = yield* lifecycle.getWorkItem(id)
              expect(recovered).toMatchObject({
                state: "assess_changes",
                sessionId:
                  scenario === "missing" ? "ses_fresh" : target.sessionId,
                worktreePath,
              })
              expect(
                recovered.stepRuns.filter(
                  (step) =>
                    step.step === "implement" && step.status === "succeeded",
                ),
              ).toHaveLength(1)
              expect(
                recovered.stepRuns.filter(
                  (step) => step.step === "assess_changes",
                ),
              ).toHaveLength(1)
              expect(implementCalls).toBe(
                recoveredFinal
                  ? 1
                  : scenario === "unsubmitted continuation" || delivered
                    ? 3
                    : 2,
              )
              if (recoveredFinal) {
                yield* lifecycle.retry(id).pipe(Effect.flip)
                expect(implementCalls).toBe(1)
              } else if (
                scenario === "missing" ||
                scenario === "unsubmitted start"
              ) {
                expect(prompts[1]).toContain("Inspect the current GitHub Issue")
                expect(prompts[1]).toContain("already checked the build")
                expect(
                  prompts[1]?.includes("previous session is unavailable"),
                ).toBe(scenario === "missing")
              } else {
                expect(prompts[1]).toContain("only unfinished")
                expect(prompts[1]).toContain(
                  "READY_FOR_AGENT_RESULT: DECISION_NEEDED",
                )
                expect(prompts[1]).not.toContain("already checked the build")
                expect(prompts[1]).not.toContain(
                  "Inspect the current GitHub Issue",
                )
                expect(prompts[1]).not.toContain("## Scope handoff")
                if (scenario === "worktree" || changedAfterCrash || movedBranch)
                  expect(prompts[1]).toContain("worktree changed")
                if (
                  scenario === "no checkpoint unchanged" ||
                  scenario === "legacy"
                )
                  expect(prompts[1]).not.toContain("issue_body")
                if (
                  scenario === "instructions" ||
                  scenario === "legacy changed" ||
                  scenario === "no checkpoint changed"
                )
                  expect(prompts[1]).toContain("Include the migration")
                if (scenario === "operator")
                  expect(prompts[1]).toContain("Use the smaller scope")
              }
              expect((yield* pending)[0]?.pending_implement_stop).toBeNull()
            }).pipe(
              Effect.provide(makeRestartTestLayer(steps, dbPath, backend)),
            ),
          )
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      },
    )

    it.each([
      ["claude", "completed"],
      ["codex", "completed"],
      ["grok", "completed"],
      ["claude", "terminal before cleanup"],
      ["codex", "terminal before cleanup"],
      ["grok", "terminal before cleanup"],
      ["claude", "terminal before cleanup stale"],
      ["claude", "symlink unchanged"],
      ["claude", "symlink stale"],
      ["claude", "CI observation saved"],
      ["claude", "CI observation updated"],
      ["claude", "CI observation"],
      ["opencode", "CI observation"],
      ["opencode", "CI observation changed target"],
      ["claude", "missing stale"],
      ["claude", "missing interrupted stale"],
      ["codex", "unavailable stale"],
      ["claude", "stale"],
      ["codex", "invalid"],
      ["grok", "interrupted clarification"],
      ["claude", "completed clarification"],
    ] as const)("retries %s after restart: %s", async (backendId, scenario) => {
      const registration = getBuiltInAgentBackend(backendId)
      if (!registration) throw new Error("Unknown backend")
      const dir = await mkdtemp(join(tmpdir(), "rfa-implement-reply-"))
      const dbPath = join(dir, "restart.db")
      const worktreePath = join(dir, "worktree")
      const early = scenario.startsWith("terminal before cleanup")
      const stale = scenario.endsWith("stale")
      const missing = scenario.startsWith("missing ")
      const interruptedReplacement = scenario === "missing interrupted stale"
      const sessionId = "original-session"
      const marker = "READY_FOR_AGENT_RESULT: DECISION_NEEDED"
      const repair = scenario.endsWith("clarification")
      const observation = scenario.startsWith("CI observation")
      const savedObservation =
        scenario === "CI observation saved" ||
        scenario === "CI observation updated"
      const updatedDiagnostics =
        "GitHub replacement attempt 3 failed: inspect the new job"
      const diagnostics =
        "GitHub replacement attempt 2 finished with conclusion success"
      const prompts: string[] = []
      let restarted = false
      const agent = AgentBackend.of({
        inspect: () => Effect.die("Unexpected inspection"),
        startTurn: (input) =>
          Effect.gen(function* () {
            prompts.push(input.prompt)
            if (restarted && missing) {
              if (interruptedReplacement) {
                if (input.onSessionId)
                  yield* input.onSessionId("fresh-session").pipe(Effect.orDie)
                return yield* Effect.interrupt
              }
              return { sessionId: "fresh-session", assistantText: "Updated." }
            }
            if (input.onSessionId)
              yield* input.onSessionId(sessionId).pipe(Effect.orDie)
            if (early) {
              if (!input.onTerminalReply)
                return yield* Effect.die("Missing terminal observer")
              // Recovery treats equal timestamps as a possible edit. The
              // simulated reply must follow the scope file written for this turn.
              const scope = yield* Effect.promise(() =>
                stat(join(worktreePath, ".ready-for-agent", "scope.md")),
              )
              const afterWrite =
                Math.floor(Math.max(scope.ctimeMs, scope.mtimeMs)) + 1
              if (Date.now() < afterWrite)
                yield* Effect.promise(() => Bun.sleep(new Date(afterWrite)))
              yield* input.onTerminalReply({
                sessionId,
                assistantText: "Verified.",
              })
              // The transport never returns the result to the step handler.
              return yield* Effect.interrupt
            }
            return {
              sessionId,
              assistantText: repair
                ? marker
                : scenario === "invalid"
                  ? `${marker}\nTrailing text`
                  : "Verified.",
            }
          }),
        continueTurn: (input) =>
          Effect.gen(function* () {
            expect(input.sessionId).toBe(
              interruptedReplacement ? "fresh-session" : sessionId,
            )
            prompts.push(input.prompt)
            if (observation && !savedObservation && prompts.length <= 2) {
              if (backendId === "opencode") {
                const track = input.trackImplementStop
                if (!track) return yield* Effect.die("Missing stop tracker")
                const target = {
                  sessionId,
                  serverKey: "original",
                  localPid: 12345,
                  promptDigest: `observation-${prompts.length}`,
                }
                yield* track.started(target).pipe(Effect.orDie)
                yield* track.stopped(target).pipe(Effect.orDie)
              } else if (prompts.length === 2) input.onPromptAccepted?.()
              return yield* Effect.interrupt
            }
            if (scenario === "interrupted clarification")
              return yield* Effect.interrupt
            return {
              sessionId: input.sessionId,
              assistantText: repair ? `Which version?\n${marker}` : "Updated.",
            }
          }),
      })
      const steps = Layer.effect(
        LifecycleSteps,
        Effect.gen(function* () {
          const services = yield* Effect.context<
            | DbService
            | SqlClient.SqlClient
            | ActiveAgentBackend
            | GitHubService
            | LinearService
          >()
          return LifecycleSteps.of({
            ...successfulSteps,
            createWorktree: () =>
              Effect.succeed({
                worktreePath,
                startingCommitOid: "abc123",
              }),
            implementFingerprint: (cwd) =>
              implementFingerprint(cwd).pipe(Effect.provide(BunServices.layer)),
            unchangedSinceImplementReply: (cwd, time) =>
              unchangedSinceImplementReply(cwd, time).pipe(
                Effect.provide(BunServices.layer),
              ),
            implement: (context) =>
              implement(context).pipe(
                Effect.provideContext(services),
                Effect.provideService(AgentBackend, agent),
                Effect.provide(disabledKeymaxxerLayer),
                Effect.provide(BunServices.layer),
                // Lose the handler outcome before the lifecycle can commit it.
                Effect.tap(() => (restarted ? Effect.void : Effect.interrupt)),
              ),
          })
        }),
      )
      const layer = () =>
        makeRestartTestLayer(steps, dbPath, {
          registrations: [registration],
          ...(backendId === "opencode" && {
            recoverImplementTurn: (_, input) =>
              Effect.succeed(
                input.promptDigest === "observation-1"
                  ? ("unsubmitted" as const)
                  : undefined,
              ),
          }),
          ...((missing || scenario === "unavailable stale") && {
            getSessionTelemetry: (input) => {
              return Effect.succeed({
                ...missingSessionTelemetry(
                  input.sessionId ?? "",
                  registration.descriptor,
                ),
                availability:
                  input.sessionId === "fresh-session"
                    ? "available"
                    : missing
                      ? "missing"
                      : "unavailable",
              })
            },
          }),
        })
      try {
        await Bun.$`git init -q ${worktreePath}`.quiet()
        if (scenario.startsWith("symlink"))
          await symlink("missing-target", join(worktreePath, "link"))
        await Bun.$`git -c user.name=Test -c user.email=test@example.org commit -qm initial --allow-empty`
          .cwd(worktreePath)
          .quiet()
        const id = await Effect.runPromise(
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            const { repository, issue } = yield* seedActionableIssue
            const created = yield* lifecycle.implementNow(
              repository.id,
              issue.nativeId,
            )
            yield* runJob
            yield* runJob
            const sql = yield* SqlClient.SqlClient
            yield* sql.unsafe(
              `UPDATE work_item SET agent_backend = ?, execution_profile_present = 1,
            execution_profile_build_model = 'test-model', execution_profile_review_same_as_build = 1 WHERE id = ?`,
              [backendId, created.id],
            )
            if (repair || observation)
              yield* sql.unsafe(
                `UPDATE work_item SET origin = 'ci_repair', ci_repair_default_branch = 'main',
            issue_number = NULL, issue_tracker = NULL, issue_native_id = NULL,
            issue_display_id = NULL, issue_url = NULL WHERE id = ?`,
                [created.id],
              )
            if (observation)
              yield* sql.unsafe(
                `UPDATE work_item SET session_id = ?, ci_repair_failing_runs = ?, ci_repair_retry = ? WHERE id = ?`,
                [
                  sessionId,
                  JSON.stringify([{ runIdentity: "10:1" }]),
                  JSON.stringify({
                    runId: 10,
                    attempt: 1,
                    requestedAt: 1,
                    phase: { kind: "observed", message: diagnostics },
                  }),
                  created.id,
                ],
              )
            yield* runJob
            const initial = yield* lifecycle.getWorkItem(created.id)
            expect(initial.stepRuns.at(-1)?.status).toBe(
              observation
                ? "queued"
                : scenario === "invalid"
                  ? "failed"
                  : "interrupted",
            )
            expect(prompts).toHaveLength(repair ? 2 : 1)
            if (observation) expect(prompts[0]).toContain(diagnostics)
            if (repair)
              expect(prompts[1]).toContain("only the missing operator question")
            return created.id
          }).pipe(Effect.provide(layer())),
        )
        restarted = true
        if (scenario === "symlink stale") {
          await rm(join(worktreePath, "link"))
          await symlink("another-missing-target", join(worktreePath, "link"))
        } else if (stale)
          await writeFile(join(worktreePath, "edit.txt"), "later edit")
        await Effect.runPromise(
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            const retry = Effect.gen(function* () {
              // Interrupted CI observations already have a scheduled retry.
              if (!observation) yield* lifecycle.retry(id)
              yield* runJob
              return yield* lifecycle.getWorkItem(id)
            })
            if (scenario === "CI observation updated")
              yield* (yield* SqlClient.SqlClient).unsafe(
                "UPDATE work_item SET ci_repair_retry = json_set(ci_repair_retry, '$.phase.message', ?) WHERE id = ?",
                [updatedDiagnostics, id],
              )
            const item = yield* retry
            if (savedObservation) {
              expect(item.state).toBe("assess_changes")
              expect(prompts).toHaveLength(
                scenario === "CI observation updated" ? 2 : 1,
              )
              if (scenario === "CI observation updated") {
                expect(prompts[1]).toContain(updatedDiagnostics)
                expect(prompts[1]).not.toContain(diagnostics)
                expect(prompts[1]).not.toContain("Inspect the failing runs")
              }
              return
            }
            if (observation) {
              expect(prompts[1]).toContain(diagnostics)
              expect(prompts[1]).toContain("Do not request another CI retry")
              expect(prompts[1]).not.toContain("Inspect the failing runs")
              if (scenario === "CI observation changed target")
                yield* (yield* SqlClient.SqlClient).unsafe(
                  "UPDATE work_item SET ci_repair_default_branch = 'next' WHERE id = ?",
                  [id],
                )
              expect((yield* retry).state).toBe("assess_changes")
              if (scenario === "CI observation changed target") {
                expect(prompts[2]).toContain("CI on next")
                expect(prompts[2]).toContain("10:1")
                expect(prompts[2]).not.toContain("Inspect the failing runs")
                expect(prompts[2]).toContain("Do not request another CI retry")
              }
              expect(prompts).toHaveLength(3)
              expect(prompts[2]).not.toContain(diagnostics)
              return
            }
            if (scenario === "unavailable stale") {
              expect(item.stepRuns.at(-1)?.reasonMessage).toContain(
                "temporarily unavailable",
              )
              expect(prompts).toHaveLength(1)
              return
            }
            if (interruptedReplacement) {
              expect(item.sessionId).toBe("fresh-session")
              expect((yield* retry).state).toBe("assess_changes")
              expect(prompts).toHaveLength(3)
              expect(prompts[2]).toContain("only unfinished")
              return
            }
            expect(prompts).toHaveLength(repair || stale ? 2 : 1)
            if (
              scenario === "invalid" ||
              scenario === "interrupted clarification"
            ) {
              const repeated = yield* retry
              expect(repeated.stepRuns.at(-1)?.reasonMessage).toContain(
                repair ? "one permitted" : "invalid decision marker",
              )
              expect(prompts).toHaveLength(repair ? 2 : 1)
              return
            }
            if (repair) {
              expect(item.state).toBe("needs_human")
              expect(item.stepRuns.at(-1)?.reasonMessage).toContain(
                "Which version?",
              )
            } else {
              expect(item.state).toBe("assess_changes")
              expect(
                item.stepRuns.filter((run) => run.step === "assess_changes"),
              ).toHaveLength(1)
              if (scenario === "missing stale") {
                expect(prompts[1]).toContain("previous session is unavailable")
                expect(prompts[1]).toContain("Implement GitHub issue")
                expect(item.sessionId).toBe("fresh-session")
              } else if (stale) expect(prompts[1]).toContain("worktree changed")
            }
            const [row] = yield* (yield* SqlClient.SqlClient).unsafe<{
              pending_implement_stop: string | null
            }>("SELECT pending_implement_stop FROM work_item WHERE id = ?", [
              id,
            ])
            expect(row?.pending_implement_stop).toBeNull()
          }).pipe(Effect.provide(layer())),
        )
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it.each(["reply", "stopped", "cancelled", "delivered"] as const)(
      "recovers a persisted %s across concurrent Retry and interruption",
      async (outcome) => {
        const dir = await mkdtemp(join(tmpdir(), "rfa-queued-implement-stop-"))
        const dbPath = join(dir, "restart.db")
        const target = {
          sessionId: "ses_saved",
          serverKey: "original",
          queuedPromptId: "msg_saved",
        }
        const replacement = { ...target, queuedPromptId: "msg_replacement" }
        const tracked = outcome === "cancelled" || outcome === "delivered"
        const answer = "Use the smaller scope."
        let original = JSON.stringify(target)
        const reply = {
          sessionId: target.sessionId,
          assistantText: "Recovered reply",
        }
        const enteredHandler = await Effect.runPromise(Deferred.make<void>())
        const startedCheck = await Effect.runPromise(Deferred.make<void>())
        let recovering = false
        let interruptRecovery = true
        let stallCheck = false
        let blocked: string | null = null
        let submitted = 0
        let processed = 0
        const steps: LifecycleStepsShape = {
          ...successfulSteps,
          implement: (context) =>
            Effect.gen(function* () {
              const track = context.trackImplementStop
              if (track === undefined)
                return yield* Effect.die("Missing stop tracker")
              if (!recovering) {
                if (tracked) {
                  const { title, body } = sampleIssueFields
                  const attempt = {
                    instructions: implementInstructions(context, {
                      title,
                      body,
                    }),
                    answer: digest(context.resumeAnswer),
                    clarification: false,
                    continuation: {
                      instructionsChanged: true,
                      answerChanged: true,
                    },
                  }
                  context.prepareImplementAttempt?.(() => attempt)
                  original = JSON.stringify({ ...target, attempt })
                }
                yield* track.started(target).pipe(Effect.orDie)
                return yield* new LifecycleStepFailedError({
                  message: "Original wait failed",
                })
              }
              expect(context.sessionId).toBe(target.sessionId)
              expect(context.worktreePath).toBe(
                "/tmp/worktrees/acme-widgets-42",
              )
              expect(context.recoveredImplementReply).toEqual(
                outcome === "reply" || submitted > 0 ? reply : undefined,
              )
              if (context.recoveredImplementReply === undefined) {
                if (tracked) {
                  expect(context.resumeAnswer).toBe(answer)
                  expect(context.implementRetry).toMatchObject({
                    reason:
                      outcome === "cancelled"
                        ? "continuation_not_submitted"
                        : "interrupted",
                    answerChanged: outcome === "cancelled",
                    instructionsChanged: outcome === "cancelled",
                  })
                }
                yield* track.started(replacement).pipe(Effect.orDie)
                submitted += 1
                track.replyReady?.(replacement)
              }
              if (interruptRecovery) {
                yield* Deferred.succeed(enteredHandler, undefined)
                return yield* Effect.never
              }
              processed += 1
              return {
                _tag: "decision_needed",
                sessionId: target.sessionId,
                request: reply.assistantText,
              } as const
            }),
          removeWorktree: () => Effect.die("Retry should keep the worktree"),
        }
        const backend = {
          // A recovered reply doesn't need the old model to be offered now.
          models:
            outcome === "reply"
              ? [{ id: "other/model", thinkingLevels: [] }]
              : [],
          reconcileQueuedImplementStop: (
            _backendId: string,
            input: PendingImplementStop,
          ) =>
            Effect.suspend(() => {
              expect(input).toMatchObject(submitted > 0 ? replacement : target)
              if (stallCheck)
                return Deferred.succeed(startedCheck, undefined).pipe(
                  Effect.andThen(Effect.never),
                )
              return blocked !== null
                ? Effect.fail(new AgentBackendConfigError({ message: blocked }))
                : Effect.succeed(
                    outcome === "reply" || submitted > 0
                      ? reply
                      : outcome === "cancelled"
                        ? ("cancelled_before_delivery" as const)
                        : undefined,
                  )
            }),
        }
        try {
          const id = await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const { repository, issue } = yield* seedActionableIssue
              const created = yield* lifecycle.implementNow(
                repository.id,
                issue.nativeId,
              )
              yield* runJob
              yield* runJob
              if (tracked) {
                yield* (yield* SqlClient.SqlClient).unsafe(
                  "UPDATE work_item SET resume_answer = ? WHERE id = ?",
                  [answer, created.id],
                )
              }
              yield* runJob
              return created.id
            }).pipe(Effect.provide(makeRestartTestLayer(steps, dbPath))),
          )
          recovering = true
          await Effect.runPromise(
            Effect.gen(function* () {
              const lifecycle = yield* WorkItemLifecycle
              const sql = yield* SqlClient.SqlClient
              const pending = sql.unsafe<{
                pending_implement_stop: string | null
              }>("SELECT pending_implement_stop FROM work_item WHERE id = ?", [
                id,
              ])
              expect((yield* pending)[0]?.pending_implement_stop).toBe(original)

              for (const condition of [
                "still queued",
                "still running",
                "could not be verified",
              ]) {
                blocked = condition
                yield* lifecycle.retry(id)
                yield* runJob
                const item = yield* lifecycle.getWorkItem(id)
                expect(item.stepRuns.at(-1)?.reasonMessage).toContain(condition)
                expect((yield* pending)[0]?.pending_implement_stop).toBe(
                  original,
                )
              }
              blocked = null

              stallCheck = true
              yield* lifecycle.retry(id)
              const checking = yield* Effect.forkChild(runJob)
              yield* Deferred.await(startedCheck)
              yield* Fiber.interrupt(checking)
              expect(
                (yield* lifecycle.getWorkItem(id)).stepRuns.at(-1)?.status,
              ).toBe("interrupted")
              expect((yield* pending)[0]?.pending_implement_stop).toBe(original)
              stallCheck = false

              const retries = yield* Effect.all(
                [
                  lifecycle.retry(id).pipe(Effect.exit),
                  lifecycle.retry(id).pipe(Effect.exit),
                ],
                { concurrency: "unbounded" },
              )
              expect(
                retries.filter((retry) => retry._tag === "Success"),
              ).toHaveLength(1)
              const running = yield* Effect.forkChild(runJob)
              yield* Deferred.await(enteredHandler)
              expect(
                yield* lifecycle.retry(id).pipe(Effect.flip),
              ).toBeInstanceOf(ActiveStepRunExistsError)
              yield* lifecycle.pause(id)
              yield* lifecycle.interrupt(id)
              yield* Fiber.join(running)
              expect((yield* pending)[0]?.pending_implement_stop).toBe(
                outcome === "reply" ? original : JSON.stringify(replacement),
              )
              expect(submitted).toBe(outcome === "reply" ? 0 : 1)
              expect(processed).toBe(0)

              interruptRecovery = false
              yield* lifecycle.retry(id)
              yield* runJob
              const recovered = yield* lifecycle.getWorkItem(id)
              expect(recovered).toMatchObject({
                state: "needs_human",
                sessionId: target.sessionId,
              })
              expect(
                recovered.stepRuns.filter(
                  (run) =>
                    run.step === "implement" && run.status === "succeeded",
                ),
              ).toHaveLength(1)
              expect((yield* pending)[0]?.pending_implement_stop).toBeNull()
              expect(submitted).toBe(outcome === "reply" ? 0 : 1)
              expect(processed).toBe(1)
              expect(
                Option.isNone(
                  yield* (yield* QueueService).rawClaim(
                    WORK_ITEM_LIFECYCLE_QUEUE,
                  ),
                ),
              ).toBe(true)
            }).pipe(
              Effect.provide(makeRestartTestLayer(steps, dbPath, backend)),
            ),
          )
        } finally {
          await rm(dir, { recursive: true, force: true })
        }
      },
    )
  })

  describe("Work Item change invalidation", () => {
    it("publishes after successful Work Item persistence", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const changes = yield* db.workItemChanges.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          )
          yield* Effect.yieldNow

          yield* lifecycle.implementNow(repository.id, issue.nativeId)

          expect(yield* Fiber.join(changes)).toEqual([repository.id])
        }),
      ))

    it("does not publish when create fails before persistence", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository } = yield* seedActionableIssue

          const changes = db.workItemChanges.pipe(
            Stream.take(1),
            Stream.runCollect,
          )

          const error = yield* Effect.flip(
            lifecycle.implementNow(repository.id, "999999"),
          )
          expect(error).toBeInstanceOf(IssueNotFoundError)

          const raced = yield* Effect.race(
            changes.pipe(Effect.as("published" as const)),
            Effect.sleep(Duration.millis(50)).pipe(
              Effect.as("silent" as const),
            ),
          )
          expect(raced).toBe("silent")

          const workItems = yield* lifecycle.listWorkItemsForRepository(
            repository.id,
          )
          expect(workItems).toEqual([])
        }),
      ))

    it("publishes after a successful step transition", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedActionableIssue

          const workItem = yield* lifecycle.implementNow(
            repository.id,
            issue.nativeId,
          )
          const stepRunId = workItem.stepRuns[0]!.id

          const changes = yield* db.workItemChanges.pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          )
          yield* Effect.yieldNow

          yield* lifecycle.runStep(stepRunId)

          const published = yield* Fiber.join(changes)
          expect(published).toContain(repository.id)
          expect(published.length).toBeGreaterThanOrEqual(1)
        }),
      ))
  })

  describe("Worker Slots", () => {
    const seedIssue = (issueNumber: number) =>
      Effect.gen(function* () {
        const db = yield* DbService
        yield* seedHarnessBuildModel
        const repository = yield* db.addRepository({
          ...sampleRepository,
          localPath: `/repos/acme/widgets-${issueNumber}.git`,
          projectPath: `acme/widgets-${issueNumber}`,
        })
        const issue = yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber,
          ...sampleIssueFields,
          url: `https://github.com/acme/widgets/issues/${issueNumber}`,
        })
        return { repository, issue }
      })

    const setMaxWorkItems = (maxConcurrentWorkItems: number) =>
      Effect.gen(function* () {
        const db = yield* DbService
        const config = yield* db.getConfig
        yield* db.updateConfig({
          selectedAgentBackend: "opencode",
          defaultModel:
            config.defaultModel ?? "opencode/deepseek-v4-flash-free",
          defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
          reviewModel: config.reviewModel,
          reviewThinkingLevel: config.reviewThinkingLevel,
          maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
          maxConcurrentWorkItems,
        })
      })

    it("admits up to the limit and queues extras as Waiting for Worker Slot", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          yield* setMaxWorkItems(2)

          const a = yield* seedIssue(101)
          const b = yield* seedIssue(102)
          const c = yield* seedIssue(103)

          const first = yield* lifecycle.implementNow(
            a.repository.id,
            a.issue.nativeId,
          )
          const second = yield* lifecycle.implementNow(
            b.repository.id,
            b.issue.nativeId,
          )
          const third = yield* lifecycle.implementNow(
            c.repository.id,
            c.issue.nativeId,
          )

          expect(first.holdsWorkerSlot).toBe(true)
          expect(first.waitingSince).toBeNull()
          expect(first.stepRuns).toHaveLength(1)

          expect(second.holdsWorkerSlot).toBe(true)
          expect(second.waitingSince).toBeNull()
          expect(second.stepRuns).toHaveLength(1)

          expect(third.holdsWorkerSlot).toBe(false)
          expect(third.waitingSince).not.toBeNull()
          expect(third.stepRuns).toHaveLength(0)
          expect(third.state).toBe("create_worktree")
        }),
      ))

    it("admits waiters FIFO when a slot is released by abandon", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          yield* setMaxWorkItems(1)

          const a = yield* seedIssue(201)
          const b = yield* seedIssue(202)
          const c = yield* seedIssue(203)

          const first = yield* lifecycle.implementNow(
            a.repository.id,
            a.issue.nativeId,
          )
          const second = yield* lifecycle.implementNow(
            b.repository.id,
            b.issue.nativeId,
          )
          const third = yield* lifecycle.implementNow(
            c.repository.id,
            c.issue.nativeId,
          )

          expect(first.holdsWorkerSlot).toBe(true)
          expect(second.waitingSince).not.toBeNull()
          expect(third.waitingSince).not.toBeNull()

          yield* lifecycle.abandon(first.id)

          const admittedSecond = yield* lifecycle.getWorkItem(second.id)
          const stillWaitingThird = yield* lifecycle.getWorkItem(third.id)

          expect(admittedSecond.holdsWorkerSlot).toBe(true)
          expect(admittedSecond.waitingSince).toBeNull()
          expect(admittedSecond.stepRuns).toHaveLength(1)
          expect(stillWaitingThird.holdsWorkerSlot).toBe(false)
          expect(stillWaitingThird.waitingSince).not.toBeNull()
          expect(stillWaitingThird.stepRuns).toHaveLength(0)
        }),
      ))

    it("releases a slot on Pause when idle and re-acquires on Start", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          yield* setMaxWorkItems(1)

          const a = yield* seedIssue(301)
          const b = yield* seedIssue(302)

          const first = yield* lifecycle.implementNow(
            a.repository.id,
            a.issue.nativeId,
          )
          const waiter = yield* lifecycle.implementNow(
            b.repository.id,
            b.issue.nativeId,
          )
          expect(waiter.waitingSince).not.toBeNull()

          const paused = yield* lifecycle.pause(first.id)
          expect(paused.paused).toBe(true)
          expect(paused.holdsWorkerSlot).toBe(false)

          const admittedWaiter = yield* lifecycle.getWorkItem(waiter.id)
          expect(admittedWaiter.holdsWorkerSlot).toBe(true)
          expect(admittedWaiter.waitingSince).toBeNull()
          expect(admittedWaiter.stepRuns).toHaveLength(1)

          const started = yield* lifecycle.start(first.id)
          expect(started.paused).toBe(false)
          expect(started.holdsWorkerSlot).toBe(false)
          expect(started.waitingSince).not.toBeNull()
        }),
      ))

    it("releases a slot on non-terminal failure; Retry re-acquires or waits", () =>
      runWithSteps(
        {
          ...successfulSteps,
          createWorktree: () =>
            Effect.fail(new LifecycleStepFailedError({ message: "boom" })),
        },
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          yield* setMaxWorkItems(1)

          const a = yield* seedIssue(401)
          const b = yield* seedIssue(402)

          const first = yield* lifecycle.implementNow(
            a.repository.id,
            a.issue.nativeId,
          )
          const waiter = yield* lifecycle.implementNow(
            b.repository.id,
            b.issue.nativeId,
          )

          const claimed = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(claimed)).toBe(true)
          if (Option.isSome(claimed)) {
            yield* lifecycle.runStep(
              (claimed.value.payload as { stepRunId: string }).stepRunId,
            )
          }

          const failed = yield* lifecycle.getWorkItem(first.id)
          expect(failed.holdsWorkerSlot).toBe(false)
          expect(failed.waitingSince).toBeNull()
          expect(failed.stepRuns[0]!.status).toBe("failed")

          const admittedWaiter = yield* lifecycle.getWorkItem(waiter.id)
          expect(admittedWaiter.holdsWorkerSlot).toBe(true)

          const retried = yield* lifecycle.retry(first.id)
          expect(retried.holdsWorkerSlot).toBe(false)
          expect(retried.waitingSince).not.toBeNull()
          expect(
            retried.stepRuns.filter((r) => r.status === "queued"),
          ).toHaveLength(0)
        }),
      ))

    it("admits waiters immediately when the config limit is raised", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          yield* setMaxWorkItems(1)

          const a = yield* seedIssue(501)
          const b = yield* seedIssue(502)

          yield* lifecycle.implementNow(a.repository.id, a.issue.nativeId)
          const waiter = yield* lifecycle.implementNow(
            b.repository.id,
            b.issue.nativeId,
          )
          expect(waiter.waitingSince).not.toBeNull()

          yield* setMaxWorkItems(2)
          const admitted = yield* lifecycle.admitWaitingWorkItems
          expect(admitted).toBe(1)

          const after = yield* lifecycle.getWorkItem(waiter.id)
          expect(after.holdsWorkerSlot).toBe(true)
          expect(after.waitingSince).toBeNull()
          expect(after.stepRuns).toHaveLength(1)
        }),
      ))
  })

  describe("queue", () => {
    const seedBlockedIssue = Effect.gen(function* () {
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
          {
            issueNumber: 15,
            issueUrl: "https://github.com/acme/widgets/issues/15",
          },
        ],
      })
      return { repository, issue }
    })

    it("creates a Waiting for blockers Work Item with no Worker Slot or Step Run", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const queue = yield* QueueService
          const { repository, issue } = yield* seedBlockedIssue

          const created = yield* lifecycle.queue(repository.id, issue.nativeId)

          expect(created.waitingForBlockers).toBe(true)
          expect(created.holdsWorkerSlot).toBe(false)
          expect(created.waitingSince).toBeNull()
          expect(created.stepRuns).toHaveLength(0)
          expect(created.state).toBe("create_worktree")
          expect(created.pauseBeforeStep).toBeNull()
          expect(created.paused).toBe(false)
          expect(created.mergeMode).toBe("ordinary")
          expect(created.autoMergeOverride).toBeNull()

          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isNone(job)).toBe(true)

          const working = filterWorkItemsByListKind([created], "working")
          expect(working).toHaveLength(1)
        }),
      ))

    it("rejects Queue for an Actionable (unblocked) Issue", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedActionableIssue

          const error = yield* Effect.flip(
            lifecycle.queue(repository.id, issue.nativeId),
          )

          expect(error).toBeInstanceOf(IssueNotBlockedError)
        }),
      ))

    it("rejects Queue when an unfinished Work Item already exists", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedBlockedIssue

          const first = yield* lifecycle.queue(repository.id, issue.nativeId)
          const error = yield* Effect.flip(
            lifecycle.queue(repository.id, issue.nativeId),
          )

          expect(error).toBeInstanceOf(UnfinishedWorkItemExistsError)
          if (error instanceof UnfinishedWorkItemExistsError) {
            expect(error.workItemId).toBe(first.id)
          }

          // Held Queue also blocks Implement Locally / Now uniqueness once
          // blockers clear; while still blocked Implement Now fails as blocked.
          expect(first.waitingForBlockers).toBe(true)
        }),
      ))

    it("rejects Queue for missing, closed, and parent Issues", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-queue-rejects.git",
            projectPath: "acme/widgets-queue-rejects",
          })

          const missing = yield* Effect.flip(
            lifecycle.queue(repository.id, "999"),
          )
          expect(missing).toBeInstanceOf(IssueNotFoundError)

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 8,
            ...sampleIssueFields,
            state: "CLOSED",
            url: "https://github.com/acme/widgets/issues/8",
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const closed = yield* Effect.flip(lifecycle.queue(repository.id, "8"))
          expect(closed).toBeInstanceOf(IssueNotOpenError)

          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 9,
            ...sampleIssueFields,
            title: "Parent",
            url: "https://github.com/acme/widgets/issues/9",
            hasChildren: true,
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const parent = yield* Effect.flip(lifecycle.queue(repository.id, "9"))
          expect(parent).toBeInstanceOf(ParentIssueError)
        }),
      ))

    it("rejects Pause and Start while Waiting for blockers", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedBlockedIssue

          const created = yield* lifecycle.queue(repository.id, issue.nativeId)

          const pauseError = yield* Effect.flip(lifecycle.pause(created.id))
          expect(pauseError).toBeInstanceOf(WorkItemWaitingForBlockersError)

          const startError = yield* Effect.flip(lifecycle.start(created.id))
          expect(startError).toBeInstanceOf(WorkItemWaitingForBlockersError)

          const interruptError = yield* Effect.flip(
            lifecycle.interrupt(created.id),
          )
          expect(interruptError).toBeInstanceOf(WorkItemWaitingForBlockersError)

          const stillHeld = yield* lifecycle.getWorkItem(created.id)
          expect(stillHeld.waitingForBlockers).toBe(true)
          expect(stillHeld.paused).toBe(false)
          expect(stillHeld.stepRuns).toHaveLength(0)
        }),
      ))

    it("Reset deletes a held Work Item and frees the Issue for Queue again", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedBlockedIssue

          const created = yield* lifecycle.queue(repository.id, issue.nativeId)
          const deletedId = yield* lifecycle.reset(created.id)
          expect(deletedId).toBe(created.id)

          const missing = yield* Effect.flip(lifecycle.getWorkItem(created.id))
          expect(missing).toBeInstanceOf(WorkItemNotFoundError)

          const listed = yield* lifecycle.listWorkItemsForIssue(
            repository.id,
            issue.nativeId,
          )
          expect(listed).toHaveLength(0)

          const again = yield* lifecycle.queue(repository.id, issue.nativeId)
          expect(again.id).not.toBe(created.id)
          expect(again.waitingForBlockers).toBe(true)
        }),
      ))

    it("Abandon clears Waiting for blockers on a held Work Item", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const { repository, issue } = yield* seedBlockedIssue

          const created = yield* lifecycle.queue(repository.id, issue.nativeId)
          expect(created.waitingForBlockers).toBe(true)

          const abandoned = yield* lifecycle.abandon(created.id)
          expect(abandoned.state).toBe("abandoned")
          expect(abandoned.waitingForBlockers).toBe(false)
          expect(abandoned.holdsWorkerSlot).toBe(false)
          expect(abandoned.waitingSince).toBeNull()
        }),
      ))

    it("does not occupy a Worker Slot or block admission of other work", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const config = yield* db.getConfig
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 1,
          })

          const blockedRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-held.git",
            projectPath: "acme/widgets-held",
          })
          yield* db.storeIssue({
            repositoryId: blockedRepo.id,
            issueNumber: 88,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/88",
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const held = yield* lifecycle.queue(blockedRepo.id, "88")
          expect(held.holdsWorkerSlot).toBe(false)

          const actionableRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-admit.git",
            projectPath: "acme/widgets-admit",
          })
          yield* db.storeIssue({
            repositoryId: actionableRepo.id,
            issueNumber: 89,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/89",
          })
          const admitted = yield* lifecycle.implementNow(
            actionableRepo.id,
            "89",
          )
          expect(admitted.holdsWorkerSlot).toBe(true)
          expect(admitted.waitingSince).toBeNull()
          expect(admitted.stepRuns).toHaveLength(1)

          const stillHeld = yield* lifecycle.getWorkItem(held.id)
          expect(stillHeld.waitingForBlockers).toBe(true)
          expect(stillHeld.holdsWorkerSlot).toBe(false)
          expect(stillHeld.stepRuns).toHaveLength(0)
        }),
      ))

    it("releases a held Work Item when the Issue becomes Implementable", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const queue = yield* QueueService
          const { repository, issue } = yield* seedBlockedIssue

          const held = yield* lifecycle.queue(repository.id, issue.nativeId)
          expect(held.waitingForBlockers).toBe(true)
          expect(held.holdsWorkerSlot).toBe(false)
          expect(held.stepRuns).toHaveLength(0)

          // Simulate Issue reconciliation clearing blockers (and keep repo paused).
          expect(repository.paused).toBe(true)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            title: issue.title,
            url: issue.url,
            blockedBy: [],
          })

          const changed = yield* lifecycle.releaseWaitingForBlockers(
            repository.id,
          )
          expect(changed).toBe(1)

          const released = yield* lifecycle.getWorkItem(held.id)
          expect(released.waitingForBlockers).toBe(false)
          expect(released.holdsWorkerSlot).toBe(true)
          expect(released.waitingSince).toBeNull()
          expect(released.state).toBe("create_worktree")
          expect(released.pauseBeforeStep).toBeNull()
          expect(released.stepRuns).toHaveLength(1)
          expect(released.failureCode).toBeNull()

          const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
          expect(Option.isSome(job)).toBe(true)
        }),
      ))

    it("keeps a still-blocked valid open leaf Waiting for blockers", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedBlockedIssue

          const held = yield* lifecycle.queue(repository.id, issue.nativeId)

          // Partial clearance: one blocker remains — still not Implementable.
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            title: issue.title,
            url: issue.url,
            blockedBy: [
              {
                issueNumber: 12,
                issueUrl: "https://github.com/acme/widgets/issues/12",
              },
            ],
          })

          const changed = yield* lifecycle.releaseWaitingForBlockers(
            repository.id,
          )
          expect(changed).toBe(0)

          const stillHeld = yield* lifecycle.getWorkItem(held.id)
          expect(stillHeld.waitingForBlockers).toBe(true)
          expect(stillHeld.holdsWorkerSlot).toBe(false)
          expect(stillHeld.waitingSince).toBeNull()
          expect(stillHeld.stepRuns).toHaveLength(0)
          expect(stillHeld.state).not.toBe("failed")
        }),
      ))

    it("keeps an existing Work Item eligible for release after its Issue moves to Backlog", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedBlockedIssue
          const held = yield* lifecycle.queue(repository.id, issue.nativeId)

          yield* db.storeIssue({
            ...issue,
            isBacklog: true,
          })
          const error = yield* Effect.flip(
            lifecycle.queue(repository.id, issue.nativeId),
          )
          expect(error).toBeInstanceOf(IssueNotFoundError)
          expect(
            yield* lifecycle.releaseWaitingForBlockers(repository.id),
          ).toBe(0)
          expect(
            (yield* lifecycle.getWorkItem(held.id)).waitingForBlockers,
          ).toBe(true)

          yield* db.storeIssue({
            ...issue,
            isBacklog: true,
            blockedBy: [],
          })
          expect(
            yield* lifecycle.releaseWaitingForBlockers(repository.id),
          ).toBe(1)
          const released = yield* lifecycle.getWorkItem(held.id)
          expect(released.state).toBe("create_worktree")
          expect(released.waitingForBlockers).toBe(false)
          expect(released.failureCode).toBeNull()
        }),
      ))

    it("fails terminally when a held Issue is no longer a valid open leaf", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const repository = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-held-invalid.git",
            projectPath: "acme/widgets-held-invalid",
          })

          const closed = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 201,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/201",
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const closedHeld = yield* lifecycle.queue(repository.id, "201")
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 201,
            ...sampleIssueFields,
            title: closed.title,
            url: closed.url,
            state: "CLOSED",
            blockedBy: [],
          })

          const missing = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 202,
            ...sampleIssueFields,
            title: "Missing later",
            url: "https://github.com/acme/widgets/issues/202",
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const missingHeld = yield* lifecycle.queue(repository.id, "202")
          yield* db.deleteIssue(repository.id, missing.issueNumber)

          const parent = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 203,
            ...sampleIssueFields,
            title: "Becomes parent",
            url: "https://github.com/acme/widgets/issues/203",
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const parentHeld = yield* lifecycle.queue(repository.id, "203")
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 203,
            ...sampleIssueFields,
            title: parent.title,
            url: parent.url,
            hasChildren: true,
            blockedBy: [],
          })

          const changed = yield* lifecycle.releaseWaitingForBlockers(
            repository.id,
          )
          expect(changed).toBe(3)

          const failedClosed = yield* lifecycle.getWorkItem(closedHeld.id)
          expect(failedClosed.state).toBe("failed")
          expect(failedClosed.waitingForBlockers).toBe(false)
          expect(failedClosed.failureCode).toBe("issue_not_open")
          expect(failedClosed.stepRuns).toHaveLength(0)

          const failedMissing = yield* lifecycle.getWorkItem(missingHeld.id)
          expect(failedMissing.state).toBe("failed")
          expect(failedMissing.failureCode).toBe("issue_not_found")

          const failedParent = yield* lifecycle.getWorkItem(parentHeld.id)
          expect(failedParent.state).toBe("failed")
          expect(failedParent.failureCode).toBe("issue_is_parent")
        }),
      ))

    it("joins Worker Slot wait FIFO by creation time with existing waiters", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          yield* seedHarnessBuildModel
          const config = yield* db.getConfig
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel:
              config.defaultModel ?? "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: config.defaultThinkingLevel ?? "low",
            reviewModel: config.reviewModel,
            reviewThinkingLevel: config.reviewThinkingLevel,
            maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: 1,
          })

          // Held first (oldest creation time among the trio).
          const heldRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-release-fifo-held.git",
            projectPath: "acme/widgets-release-fifo-held",
          })
          yield* db.storeIssue({
            repositoryId: heldRepo.id,
            issueNumber: 301,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/301",
            blockedBy: [
              {
                issueNumber: 1,
                issueUrl: "https://github.com/acme/widgets/issues/1",
              },
            ],
          })
          const held = yield* lifecycle.queue(heldRepo.id, "301")

          const admittedRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-release-fifo-admitted.git",
            projectPath: "acme/widgets-release-fifo-admitted",
          })
          yield* db.storeIssue({
            repositoryId: admittedRepo.id,
            issueNumber: 302,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/302",
          })
          const occupying = yield* lifecycle.implementNow(
            admittedRepo.id,
            "302",
          )
          expect(occupying.holdsWorkerSlot).toBe(true)

          const waiterRepo = yield* db.addRepository({
            ...sampleRepository,
            localPath: "/repos/acme/widgets-release-fifo-waiter.git",
            projectPath: "acme/widgets-release-fifo-waiter",
          })
          yield* db.storeIssue({
            repositoryId: waiterRepo.id,
            issueNumber: 303,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/303",
          })
          const slotWaiter = yield* lifecycle.implementNow(waiterRepo.id, "303")
          expect(slotWaiter.holdsWorkerSlot).toBe(false)
          expect(slotWaiter.waitingSince).not.toBeNull()

          // Clear blockers; release should join wait line by creation time.
          yield* db.storeIssue({
            repositoryId: heldRepo.id,
            issueNumber: 301,
            ...sampleIssueFields,
            url: "https://github.com/acme/widgets/issues/301",
            blockedBy: [],
          })
          const changed = yield* lifecycle.releaseWaitingForBlockers(
            heldRepo.id,
          )
          expect(changed).toBe(1)

          const released = yield* lifecycle.getWorkItem(held.id)
          expect(released.waitingForBlockers).toBe(false)
          expect(released.holdsWorkerSlot).toBe(false)
          expect(released.waitingSince).not.toBeNull()
          expect(released.waitingSince?.getTime()).toBe(
            held.createdAt.getTime(),
          )
          expect(released.stepRuns).toHaveLength(0)

          // Free the only slot: oldest creation-time waiter (released held) wins.
          yield* lifecycle.abandon(occupying.id)

          const admittedReleased = yield* lifecycle.getWorkItem(held.id)
          expect(admittedReleased.holdsWorkerSlot).toBe(true)
          expect(admittedReleased.waitingSince).toBeNull()
          expect(admittedReleased.stepRuns).toHaveLength(1)

          const stillWaiting = yield* lifecycle.getWorkItem(slotWaiter.id)
          expect(stillWaiting.holdsWorkerSlot).toBe(false)
          expect(stillWaiting.waitingSince).not.toBeNull()
          expect(stillWaiting.stepRuns).toHaveLength(0)
        }),
      ))

    it("second release after lift is a no-op and does not re-hold", () =>
      runTest(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          const db = yield* DbService
          const { repository, issue } = yield* seedBlockedIssue

          const held = yield* lifecycle.queue(repository.id, issue.nativeId)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: issue.issueNumber,
            ...sampleIssueFields,
            title: issue.title,
            url: issue.url,
            blockedBy: [],
          })
          yield* lifecycle.releaseWaitingForBlockers(repository.id)

          const released = yield* lifecycle.getWorkItem(held.id)
          expect(released.waitingForBlockers).toBe(false)
          // A second release must not touch already-lifted Work Items.
          const second = yield* lifecycle.releaseWaitingForBlockers(
            repository.id,
          )
          expect(second).toBe(0)
          const still = yield* lifecycle.getWorkItem(held.id)
          expect(still.waitingForBlockers).toBe(false)
          expect(still.state).toBe("create_worktree")
        }),
      ))
  })
})
