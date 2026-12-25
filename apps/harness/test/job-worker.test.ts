import { describe, expect, it } from "@effect/vitest"
import {
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  Option,
  type Scope,
} from "effect"
import { TestClock } from "effect/testing"
import {
  ActiveAgentBackend,
  type ActiveAgentBackendShape,
  type AgentBackendId,
  type AgentBackendRuntimeStatus,
  type AgentBackendStatus,
  missingSessionTelemetry,
  toAgentBackendStatus,
} from "@ready-for-agent/agent-backend"
import {
  AzureDevOpsService,
  type AzureDevOpsServiceShape,
} from "@ready-for-agent/azure-devops-service"
import { DatabaseTest } from "@ready-for-agent/db/test"
import {
  DatabaseError,
  DbService,
  DbServiceLive,
  RepositoryId,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import {
  GitHubService,
  type GitHubServiceShape,
  GitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  GitLabService,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import { createGraphqlApi } from "@ready-for-agent/graphql-api"
import {
  IssueReconciler,
  IssueReconcilerLive,
  type IssueReconcilerShape,
} from "@ready-for-agent/issue-reconciler"
import {
  KeymaxxerError,
  KeymaxxerService,
} from "@ready-for-agent/keymaxxer-service"
import { classifyIntakeCandidates } from "@ready-for-agent/lifecycle-model"
import {
  LinearService,
  defaultLinearServiceShape,
} from "@ready-for-agent/linear-service"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import { OpencodeSessionStore } from "@ready-for-agent/opencode"
import {
  AcknowledgeError,
  ClaimError,
  JobNotFoundError,
  QueueService,
  type RawJob,
  makeJobId,
} from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  WorkItemId,
  WorkItemLifecycle,
  WorkItemStepJob,
  WorkItemWakeJob,
  makeStepRunId,
} from "@ready-for-agent/work-item-lifecycle"
import {
  ISSUE_POLL_QUEUE,
  ISSUE_REFRESH_QUEUE,
  JOBS_QUEUE,
  JOB_RECOVERY_RETRY_LIMIT,
  JOB_VISIBILITY_TIMEOUT,
  POLLING_AUTO_HEAL_KEY,
  enqueuePollingAutoHealJob,
  enqueueRefreshRepositoryJob,
  runJobWorker,
  startJobWorker,
  transferPersistedRefreshJobs,
} from "../src/server/job-worker.js"

const emptyTimingHistory = () =>
  Effect.succeed({
    items: [],
    choices: {
      agentBackends: [],
      models: [],
      hasUnknownModel: false,
    },
  })

const repository = makeRepositoryRecord({
  id: RepositoryId.make("repo-01J00000000000000000000000"),
  paused: true,
})

const otherRepository = makeRepositoryRecord({
  id: RepositoryId.make("repo-01J00000000000000000000001"),
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/gadgets",
  localPath: "/repos/acme/gadgets.git",
  paused: true,
})

const refreshPayload = {
  _tag: "refresh-repository" as const,
  repositoryId: RepositoryId.make(repository.id),
}

const rawJob = (
  payload: unknown,
  queue: string = ISSUE_REFRESH_QUEUE,
  key: string | null = null,
): RawJob => {
  const now = DateTime.makeUnsafe(0)
  return {
    jobId: makeJobId(),
    queue,
    key,
    payload,
    attempts: 1,
    maxAttempts: 2,
    availableAt: now,
    lockedUntil: now,
  }
}

const unused = () => Effect.die("not used")

const dbLayer = (
  repositories: readonly RepositoryRecord[] = [repository],
  notifyIssuesChanged: (repositoryId: string) => Effect.Effect<void> = () =>
    Effect.void,
) =>
  stubDbServiceLayer({
    notifyIssuesChanged,
    listRepositories: Effect.succeed(repositories),
  })

const keymaxxerLayer = (
  credentialedAccounts: ReadonlySet<string> = new Set([
    `${repository.projectPath}`,
    `${otherRepository.projectPath}`,
  ]),
  credentialedProvider = "github",
) =>
  Layer.succeed(KeymaxxerService, {
    initialize: Effect.void,
    findSecret: ({ account, provider }) =>
      Effect.succeed(
        provider === credentialedProvider && credentialedAccounts.has(account)
          ? `GITHUB_TOKEN_${account.replace("/", "_").toUpperCase()}`
          : null,
      ),
    findSecrets: () => Effect.die("not used"),
    hasSecret: () => Effect.die("not used"),
    addSecret: () => Effect.die("not used"),
    runWithSecrets: () => Effect.die("not used"),
  })

const defaultGitlabLayer = Layer.succeed(GitLabService, {
  verifyProject: (repository) => Effect.succeed(repository),
  getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
  listReadyIssues: () => Effect.succeed([]),
  hasAmbientCredentials: () => Effect.succeed(true),
  getOpenPullRequestNumber: () => Effect.succeed(1),
  findOpenPullRequestNumber: () => Effect.succeed(null),
  createDraftPullRequest: () => Effect.succeed(1),
  updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () =>
    Effect.succeed({
      _tag: "succeeded",
      terminalChecks: [],
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    }),
  getPrStatusCheckDiagnostics: () => Effect.succeed([]),
  markPullRequestReadyForReview: () => Effect.void,
  getPullRequestLifecycleStatus: () =>
    Effect.succeed({ _tag: "open" as const }),
  mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
  ensureIssueCompletedWithSummary: () => Effect.void,
  closeOpenPullRequestsForBranch: () => Effect.void,
  deleteBranch: () => Effect.void,
  listCiGateCatalog: () => Effect.succeed([]),
  observeCiGate: () =>
    Effect.succeed({ defaultBranch: "main", observations: [] }),
} satisfies GitLabServiceShape)

const defaultAzureDevOpsShape = {
  verifyProject: (repository) => Effect.succeed(repository),
  getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
  listReadyIssues: () => Effect.succeed([]),
  listCiGateCatalog: () => Effect.succeed([]),
  observeCiGate: () =>
    Effect.succeed({ defaultBranch: "refs/heads/main", observations: [] }),
  hasAmbientCredentials: () => Effect.succeed(true),
  getOpenPullRequestNumber: () => Effect.succeed(1),
  findOpenPullRequestNumber: () => Effect.succeed(null),
  createDraftPullRequest: () => Effect.succeed(1),
  ensurePullRequestLinkedToIssue: () => Effect.void,
  updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () =>
    Effect.succeed({
      _tag: "succeeded",
      terminalChecks: [],
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    }),
  getPrStatusCheckDiagnostics: () => Effect.succeed([]),
  markPullRequestReadyForReview: () => Effect.void,
  getPullRequestLifecycleStatus: () =>
    Effect.succeed({ _tag: "open" as const }),
  mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
  ensureIssueCompletedWithSummary: () => Effect.void,
  closeOpenPullRequestsForBranch: () => Effect.void,
  deleteBranch: () => Effect.void,
} satisfies AzureDevOpsServiceShape

const defaultAzureDevOpsLayer = Layer.succeed(
  AzureDevOpsService,
  defaultAzureDevOpsShape,
)

const defaultLinearLayer = Layer.succeed(
  LinearService,
  defaultLinearServiceShape,
)

const defaultGithubLayer = Layer.mergeAll(
  Layer.succeed(GitHubService, {
    readSpecBaseline: () => Effect.die("not used"),
    getOpenPullRequestNumber: () => Effect.succeed(1),
    findOpenPullRequestNumber: () => Effect.succeed(1),
    closeOpenPullRequestsAndDeleteBranch: () => Effect.void,
    createDraftPullRequest: () => Effect.succeed(1),
    updateOpenDraftPullRequestCopy: () => Effect.succeed(1),
    countOpenNonDraftPullRequests: () => Effect.succeed(0),
    getPullRequestCheckStatus: () =>
      Effect.succeed({
        _tag: "succeeded",
        terminalChecks: [],
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
      }),
    getPrStatusCheckDiagnostics: () => Effect.succeed([]),
    observeAutomatedReviewEvidence: () =>
      Effect.succeed({
        _tag: "ambiguous" as const,
        reason: "Automated review evidence observation is not configured",
      }),
    getPullRequestLifecycleStatus: () =>
      Effect.succeed({ _tag: "open" as const }),
    markPullRequestReadyForReview: () => Effect.void,
    mergePullRequest: () => Effect.succeed({ _tag: "merged" }),
    rerunWorkflowRun: () => Effect.void,
    uploadUserAttachment: () =>
      Effect.succeed(
        "https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001",
      ),
    ensureIssueCompletedWithSummary: () => Effect.void,
    listCiGateCatalog: () => Effect.succeed([]),
    observeCiGate: () =>
      Effect.succeed({ defaultBranch: "main", observations: [] }),
    getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
    listReadyIssues: () => Effect.succeed([]),
    observeSpecs: () => Effect.succeed([]),
    publishSpecFollowUps: () => Effect.die("not used"),
  } satisfies GitHubServiceShape),
  defaultGitlabLayer,
  defaultAzureDevOpsLayer,
  defaultLinearLayer,
)

const queueLayer = (
  jobs: RawJob[],
  onAcknowledge: (jobId: string) => Effect.Effect<unknown> = () => Effect.void,
  onFail: (jobId: string) => Effect.Effect<unknown> = () => Effect.void,
  onClaim?: (queue: string) => Effect.Effect<Option.Option<RawJob>, ClaimError>,
  runStep: (
    stepRunId: string,
  ) => Effect.Effect<{ readonly _tag: "noop" }> = () =>
    Effect.succeed({ _tag: "noop" as const }),
  onExtendVisibility: (
    jobId: string,
    timeout: Duration.Duration,
  ) => Effect.Effect<unknown, AcknowledgeError | JobNotFoundError> = () =>
    Effect.void,
  recoverOrphanedStepRuns: Effect.Effect<number> = Effect.succeed(0),
  onPostponeKeyed: (
    jobId: string,
    delay: Duration.Duration,
  ) => Effect.Effect<unknown> = () => Effect.void,
  interruptRunningStepRunsFromPriorWorker: Effect.Effect<number> = Effect.succeed(
    0,
  ),
  onPostpone: (
    jobId: string,
    availableAt: DateTime.Utc,
  ) => Effect.Effect<unknown> = () => Effect.void,
  wakePostponedStep: (input: {
    readonly workItemId: WorkItemId
    readonly postponedUntil: number
  }) => Effect.Effect<{
    readonly _tag: "woke" | "stale" | "not_due"
  }> = () => Effect.succeed({ _tag: "stale" as const }),
  wakeProviderRecovery: (input: {
    readonly workItemId: WorkItemId
    readonly generation: number
    readonly nextAttemptAt: number
  }) => Effect.Effect<{
    readonly _tag: "woke" | "stale" | "not_due" | "exhausted"
  }> = () => Effect.succeed({ _tag: "stale" as const }),
) =>
  Layer.mergeAll(
    defaultGithubLayer,
    Layer.succeed(
      QueueService,
      stubQueueService({
        reviveExhaustedKeyed: () => Effect.void,
        postponeKeyed: (jobId, delay) =>
          onPostponeKeyed(jobId, delay).pipe(Effect.asVoid),
        postpone: (jobId, availableAt) =>
          onPostpone(jobId, availableAt).pipe(Effect.asVoid),
        rawClaim: (queueName, visibilityTimeout) =>
          Effect.gen(function* () {
            expect(Duration.toMillis(visibilityTimeout ?? Duration.zero)).toBe(
              Duration.toMillis(JOB_VISIBILITY_TIMEOUT),
            )
            if (onClaim !== undefined) return yield* onClaim(queueName)
            const index = jobs.findIndex((job) => job.queue === queueName)
            if (index === -1) return Option.none()
            const [job] = jobs.splice(index, 1)
            return Option.some(job)
          }),
        acknowledge: (jobId) => onAcknowledge(jobId).pipe(Effect.asVoid),
        fail: (jobId, options) =>
          Effect.gen(function* () {
            expect(options?.retryable).toBe(false)
            yield* onFail(jobId)
          }),
        extendVisibility: (jobId, timeout) =>
          onExtendVisibility(jobId, timeout).pipe(Effect.asVoid),
        requeueByPayloadTag: () => Effect.succeed(0),
      }),
    ),
    Layer.succeed(WorkItemLifecycle, {
      maxDurations: {
        create_worktree: Duration.minutes(5),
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
      implementNow: unused,
      implementCiRepair: unused,
      unfinishedCiRepairWorkItem: unused,
      startCiRepair: unused,
      considerAutomaticCiRepair: () => Effect.succeed(null),
      considerSpecValidation: () => Effect.void,
      authorizeAsCiRepair: unused,
      implementWith: unused,
      updateWorkItemExecutionProfile: unused,
      implementLocally: unused,
      implementRemotely: unused,
      remoteExecutionProblem: unused,
      remoteUsage: unused,
      remoteStatistics: unused,
      implementAllWithAutoMerge: unused,
      queue: unused,
      recoverOrphanedStepRuns,
      interruptRunningStepRunsFromPriorWorker,
      runStep,
      wakePostponedStep,
      wakeProviderRecovery,
      retry: unused,
      resume: unused,
      pause: unused,
      interrupt: unused,
      start: unused,
      abandon: unused,
      reset: unused,
      getWorkItem: unused,
      listWorkItemsForIssue: unused,
      listWorkItemsForRepository: () => Effect.succeed([]),
      listCompletedWorkItems: () =>
        Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
      ownsSessionId: () => Effect.succeed(false),
      findWorkItemBySessionId: unused,
      countCommittedPullRequests: () => Effect.succeed(0),
      timingHistory: emptyTimingHistory,
      continueAfterHumanPrOutcome: unused,
      stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
      releaseWaitingForBlockers: () => Effect.succeed(0),
      releaseWaitingForCiRepair: () => Effect.succeed(0),
      completeParkedAttentionWhenIssueNoLongerRelevant: () => Effect.succeed(0),
    }),
  )

const startedAt = Date.parse("2026-12-24T00:00:00Z")

/** Real time for the database, not the virtual time a job is due at. */
const realSleep = (millis: number) =>
  TestClock.withLive(Effect.sleep(Duration.millis(millis)))

const runScoped = <A, E, R, LE>(
  effect: Effect.Effect<A, E, R | Scope.Scope>,
  layer: Layer.Layer<R, LE, never>,
): Effect.Effect<A> =>
  Effect.scoped(effect).pipe(Effect.provide(layer), Effect.orDie)

const readyRuntimeStatus = (): AgentBackendRuntimeStatus => ({
  backend: { id: "opencode", label: "OpenCode" },
  kind: "ready",
  reason: null,
  models: [
    {
      id: "opencode/deepseek-v4-flash-free",
      thinkingLevels: ["low", "high"],
    },
  ],
  provider: null,
  warnings: [],
})

const readyStatus = (): AgentBackendStatus =>
  toAgentBackendStatus(readyRuntimeStatus())

const stubActiveAgentBackend = (): ActiveAgentBackendShape => {
  const ready = readyRuntimeStatus()
  return {
    listStatuses: Effect.succeed([ready]),
    getBackendStatus: (backendId: AgentBackendId) =>
      Effect.succeed(backendId === ready.backend.id ? ready : null),
    getStatus: Effect.succeed(readyStatus()),
    setSelectedOrInUse: () => Effect.succeed([ready]),
    recheck: () => Effect.succeed(ready),
    inspectStartupBackend: () => Effect.succeed(ready),
    requireAgentTurnsAllowed: () => Effect.void,
    activate: () => Effect.succeed(ready),
    drop: () => Effect.void,
    preview: () =>
      Effect.succeed({
        backend: { id: "opencode", label: "OpenCode" },
        kind: "ready" as const,
        reason: null,
        models: readyStatus().models,
        provider: null,
        warnings: [],
      }),
    refreshCatalog: () =>
      Effect.succeed({
        backend: { id: "opencode", label: "OpenCode" },
        kind: "ready" as const,
        reason: null,
        models: readyStatus().models,
        provider: null,
        warnings: [],
      }),
    withConfigCoordination: (effect) => effect,
    getRegistration: () =>
      Effect.succeed({
        descriptor: { id: "opencode", label: "OpenCode" },
        capabilities: [
          { _tag: "SessionTelemetry", supported: true },
          { _tag: "KeymaxxerMcp", supported: true },
        ],
      }),
    getActiveRegistration: Effect.succeed({
      descriptor: { id: "opencode", label: "OpenCode" },
      capabilities: [
        { _tag: "SessionTelemetry", supported: true },
        { _tag: "KeymaxxerMcp", supported: true },
      ],
    }),
    startTurn: () => Effect.die("unused"),
    continueTurn: () => Effect.die("unused"),
    inspectBackend: () => Effect.die("unused"),
    getSessionTelemetry: (input) =>
      Effect.succeed(
        missingSessionTelemetry(input.sessionId ?? "", {
          id: "opencode",
          label: "OpenCode",
        }),
      ),
    getAgentTurnTail: () =>
      Effect.succeed({
        availability: "unsupported" as const,
        backend: { id: "opencode", label: "OpenCode" },
        items: [],
        jumpHint: false,
      }),
  }
}

describe("Job worker", () => {
  it.live("enqueues a validated Refresh Job on the issue-refresh queue", () =>
    Effect.gen(function* () {
      let enqueued:
        | {
            queue: string
            payload: Record<string, unknown>
            retryLimit: number | undefined
          }
        | undefined
      const queue = Layer.succeed(
        QueueService,
        stubQueueService({
          enqueue: (queueName, payload, options) =>
            Effect.sync(() => {
              enqueued = {
                queue: queueName,
                payload,
                retryLimit: options?.retryLimit,
              }
              return makeJobId()
            }),
        }),
      )

      yield* enqueueRefreshRepositoryJob(refreshPayload.repositoryId).pipe(
        Effect.provide(queue),
      )

      expect(enqueued).toEqual({
        queue: ISSUE_REFRESH_QUEUE,
        payload: refreshPayload,
        retryLimit: JOB_RECOVERY_RETRY_LIMIT,
      })
    }),
  )

  it.effect(
    "extends a Lifecycle Job lease and leaves a live no-op unacknowledged",
    () =>
      Effect.gen(function* () {
        const stepRunId = makeStepRunId()
        const payload = WorkItemStepJob.make({ stepRunId })
        const job = rawJob(payload, JOBS_QUEUE)
        const dispatched = yield* Deferred.make<string>()
        const extended = yield* Deferred.make<{
          readonly jobId: string
          readonly timeoutMs: number
        }>()
        const recovered = yield* Deferred.make<void>()
        const acknowledged: string[] = []

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({ idlePollInterval: Duration.seconds(1) }).pipe(
              Effect.forkScoped({ startImmediately: true }),
            )
            yield* Deferred.await(recovered)
            expect(yield* Deferred.await(dispatched)).toBe(stepRunId)
            expect(yield* Deferred.await(extended)).toEqual({
              jobId: job.jobId,
              timeoutMs: Duration.toMillis(Duration.hours(2)) + 60_000,
            })
            // The worker is idle again, so it has finished with this job.
            yield* TestClock.adjust("2 seconds")
            expect(acknowledged).toEqual([])
          }),
          Layer.mergeAll(
            queueLayer(
              [job],
              (jobId) =>
                Effect.sync(() => {
                  acknowledged.push(jobId)
                }),
              undefined,
              undefined,
              (receivedStepRunId) =>
                Deferred.succeed(dispatched, receivedStepRunId).pipe(
                  Effect.as({ _tag: "noop" as const }),
                ),
              (jobId, timeout) =>
                Deferred.succeed(extended, {
                  jobId,
                  timeoutMs: Duration.toMillis(timeout),
                }),
              Deferred.succeed(recovered, undefined).pipe(Effect.as(0)),
            ),
            dbLayer(),
            Layer.succeed(IssueReconciler, { reconcile: unused }),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live("dispatches and acknowledges a due GitHub throttle wake", () =>
    Effect.gen(function* () {
      const workItemId = WorkItemId.make("wi-01J00000000000000000000000")
      const postponedUntil = 60_000
      const job = rawJob(
        WorkItemWakeJob.make({ workItemId, postponedUntil }),
        JOBS_QUEUE,
      )
      const woken = yield* Deferred.make<{
        readonly workItemId: string
        readonly postponedUntil: number
      }>()
      const recovered = yield* Deferred.make<void>()
      const acknowledged: string[] = []

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* Deferred.await(woken)).toEqual({
            workItemId,
            postponedUntil,
          })
          expect(acknowledged).toEqual([job.jobId])
        }),
        Layer.mergeAll(
          queueLayer(
            [job],
            (jobId) =>
              Effect.sync(() => {
                acknowledged.push(jobId)
              }),
            undefined,
            undefined,
            undefined,
            undefined,
            Deferred.succeed(recovered, undefined).pipe(Effect.as(0)),
            undefined,
            undefined,
            undefined,
            ({
              workItemId: receivedWorkItemId,
              postponedUntil: receivedPostponedUntil,
            }) =>
              Deferred.succeed(woken, {
                workItemId: receivedWorkItemId,
                postponedUntil: receivedPostponedUntil,
              }).pipe(Effect.as({ _tag: "woke" as const })),
          ),
          dbLayer(),
          Layer.succeed(IssueReconciler, { reconcile: unused }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.effect("skips a stale Lifecycle Job and processes a later delivery", () =>
    Effect.gen(function* () {
      const staleStepRunId = makeStepRunId()
      const laterStepRunId = makeStepRunId()
      const staleJob = rawJob(
        WorkItemStepJob.make({ stepRunId: staleStepRunId }),
        JOBS_QUEUE,
      )
      const laterJob = rawJob(
        WorkItemStepJob.make({ stepRunId: laterStepRunId }),
        JOBS_QUEUE,
      )
      const processed = yield* Deferred.make<string>()
      const extendedJobIds: string[] = []
      const dispatchedStepRunIds: string[] = []

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* Deferred.await(processed)).toBe(laterStepRunId)
          expect(extendedJobIds).toEqual([staleJob.jobId, laterJob.jobId])
          expect(dispatchedStepRunIds).toEqual([laterStepRunId])
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [staleJob, laterJob],
            undefined,
            undefined,
            undefined,
            (stepRunId) =>
              Effect.gen(function* () {
                dispatchedStepRunIds.push(stepRunId)
                yield* Deferred.succeed(processed, stepRunId)
                return { _tag: "noop" as const }
              }),
            (jobId) =>
              Effect.gen(function* () {
                extendedJobIds.push(jobId)
                if (jobId === staleJob.jobId) {
                  return yield* new JobNotFoundError({ jobId })
                }
              }),
          ),
          dbLayer(),
          Layer.succeed(IssueReconciler, { reconcile: unused }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.effect(
    "keeps Issue refresh operational and logs context after a Lifecycle lease extension failure",
    () =>
      Effect.gen(function* () {
        const stepRunId = makeStepRunId()
        const lifecycleJob = rawJob(
          WorkItemStepJob.make({ stepRunId }),
          JOBS_QUEUE,
        )
        const refreshJob = rawJob(refreshPayload)
        const extensionAttempted = yield* Deferred.make<void>()
        const refreshAcknowledged = yield* Deferred.make<string>()
        const dispatchedStepRunIds: string[] = []
        const logs: unknown[] = []
        const logger = Logger.make(({ message }) => {
          logs.push(message)
        })

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
              Effect.forkScoped({ startImmediately: true }),
            )
            expect(yield* Deferred.await(refreshAcknowledged)).toBe(
              refreshJob.jobId,
            )
            expect(dispatchedStepRunIds).toEqual([])
            expect(logs).toContainEqual([
              "Lifecycle Job lease extension failed",
              expect.objectContaining({
                jobId: lifecycleJob.jobId,
                stepRunId,
                error: "temporary lease extension failure",
              }),
            ])
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [lifecycleJob, refreshJob],
              (jobId) => Deferred.succeed(refreshAcknowledged, jobId),
              undefined,
              undefined,
              (receivedStepRunId) =>
                Effect.sync(() => {
                  dispatchedStepRunIds.push(receivedStepRunId)
                  return { _tag: "noop" as const }
                }),
              (jobId) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(extensionAttempted, undefined)
                  return yield* new AcknowledgeError({
                    jobId,
                    message: "temporary lease extension failure",
                  })
                }),
            ),
            dbLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Deferred.await(extensionAttempted).pipe(
                  Effect.as({
                    fetched: 0,
                    inserted: 0,
                    updated: 0,
                    deleted: 0,
                    unchanged: 0,
                    competingObservations: [],
                  }),
                ),
            }),
            keymaxxerLayer(),
            Logger.layer([logger]),
          ),
        )
      }),
  )

  it.effect("rechecks orphan recovery while the worker is running", () =>
    Effect.gen(function* () {
      let recoveryCalls = 0
      const recover = Effect.sync(() => {
        recoveryCalls += 1
        return 0
      })

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({
            idlePollInterval: Duration.seconds(1),
            orphanRecoveryInterval: Duration.minutes(1),
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* TestClock.adjust("59 seconds")
          expect(recoveryCalls).toBe(1)
          // Idle polls are jittered, so the next one is up to 1.2 seconds away.
          yield* TestClock.adjust("3 seconds")
          expect(recoveryCalls).toBe(2)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [],
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            recover,
          ),
          dbLayer(),
          Layer.succeed(IssueReconciler, { reconcile: unused }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live("reconciles the Issue store and acknowledges after success", () =>
    Effect.gen(function* () {
      const jobs: RawJob[] = []
      let job: RawJob | undefined
      const acknowledged = yield* Deferred.make<string>()
      const queue = queueLayer(jobs, (jobId) =>
        Deferred.succeed(acknowledged, jobId),
      )
      const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
      let isBacklog = true
      const readyIssue = {
        title: "Execute queued Refresh Jobs in Harness",
        body: "Worker acceptance criteria",
        createdAt: new Date("2026-07-14T00:00:00.000Z"),
        state: "OPEN" as const,
        author: "test-operator",
        parent: null,
        parentPosition: null,
        hasChildren: false,
        hierarchySupported: true,
        blockedBy: [],
        closingPullRequests: [],
      }
      const github = Layer.succeed(GitHubService, {
        readSpecBaseline: () => Effect.die("not used"),
        getOpenPullRequestNumber: () => Effect.succeed(1),
        findOpenPullRequestNumber: () => Effect.succeed(1),
        closeOpenPullRequestsAndDeleteBranch: () => Effect.void,
        createDraftPullRequest: () => Effect.succeed(1),
        updateOpenDraftPullRequestCopy: () => Effect.succeed(1),
        countOpenNonDraftPullRequests: () => Effect.succeed(0),
        getPullRequestCheckStatus: () =>
          Effect.succeed({
            _tag: "succeeded",
            terminalChecks: [],
            mergeability: "mergeable",
            baseRefName: "main",
            headPushedAt: null,
            headSha: null,
            createdAt: null,
            isDraft: null,
          }),
        getPrStatusCheckDiagnostics: () => Effect.succeed([]),
        observeAutomatedReviewEvidence: () =>
          Effect.succeed({
            _tag: "ambiguous" as const,
            reason: "Automated review evidence observation is not configured",
          }),
        getPullRequestLifecycleStatus: () =>
          Effect.succeed({ _tag: "open" as const }),
        markPullRequestReadyForReview: () => Effect.void,
        mergePullRequest: () => Effect.succeed({ _tag: "merged" }),
        rerunWorkflowRun: () => Effect.void,
        uploadUserAttachment: () =>
          Effect.succeed(
            "https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001",
          ),
        ensureIssueCompletedWithSummary: () => Effect.void,
        listCiGateCatalog: () => Effect.succeed([]),
        observeCiGate: () =>
          Effect.succeed({ defaultBranch: "main", observations: [] }),
        getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
        observeSpecs: () => Effect.succeed([]),
        publishSpecFollowUps: () => Effect.die("not used"),
        listReadyIssues: () =>
          Effect.succeed([
            {
              ...readyIssue,
              number: 57,
              nativeId: "57",
              displayId: "57",
              url: "https://github.com/acme/widgets/issues/57",
              ...(isBacklog ? { isBacklog: true as const } : {}),
            },
            {
              ...readyIssue,
              number: 58,
              nativeId: "58",
              displayId: "58",
              url: "https://github.com/acme/widgets/issues/58",
            },
          ]),
      } satisfies GitHubServiceShape)
      const reconciler = IssueReconcilerLive.pipe(
        Layer.provideMerge(database),
        Layer.provideMerge(github),
        Layer.provideMerge(defaultGitlabLayer),
        Layer.provideMerge(defaultAzureDevOpsLayer),
        Layer.provideMerge(defaultLinearLayer),
      )
      const layer = Layer.mergeAll(
        database,
        reconciler,
        queue,
        keymaxxerLayer(),
        defaultGithubLayer,
      )

      yield* runScoped(
        Effect.gen(function* () {
          const db = yield* DbService
          const added = yield* db.addRepository({
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: true,
          })
          job = rawJob({
            _tag: "refresh-repository",
            repositoryId: RepositoryId.make(added.id),
          })
          jobs.push(job)

          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* Deferred.await(acknowledged)).toBe(job.jobId)

          const expectRelevantAndIntake = (numbers: number[]) =>
            Effect.gen(function* () {
              const issues = yield* db.listIssues(added.id)
              expect(issues.map(({ issueNumber }) => issueNumber)).toEqual(
                numbers,
              )
              expect(
                classifyIntakeCandidates(issues, [], added.issueTracker).map(
                  ({ issueNumber }) => issueNumber,
                ),
              ).toEqual(numbers)
            })
          yield* expectRelevantAndIntake([58])

          const reconciler = yield* IssueReconciler
          isBacklog = false
          yield* reconciler.reconcile(added)
          yield* expectRelevantAndIntake([57, 58])

          isBacklog = true
          yield* reconciler.reconcile(added)
          yield* expectRelevantAndIntake([58])
        }),
        layer,
      )
    }),
  )

  it.live("marks malformed and unknown payloads terminal", () =>
    Effect.gen(function* () {
      for (const { payload, queue } of [
        {
          payload: { _tag: "refresh-repository", repositoryId: "invalid" },
          queue: ISSUE_REFRESH_QUEUE,
        },
        {
          payload: { _tag: "unknown-job", repositoryId: repository.id },
          queue: ISSUE_REFRESH_QUEUE,
        },
        {
          payload: { _tag: "unknown-job", stepRunId: "srun-bad" },
          queue: JOBS_QUEUE,
        },
      ]) {
        const job = rawJob(payload, queue)
        const failed = yield* Deferred.make<string>()
        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
              Effect.forkScoped({ startImmediately: true }),
            )
            expect(yield* Deferred.await(failed)).toBe(job.jobId)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer([job], undefined, (jobId) =>
              Deferred.succeed(failed, jobId),
            ),
            dbLayer(),
            Layer.succeed(IssueReconciler, { reconcile: unused }),
            keymaxxerLayer(),
          ),
        )
      }
    }),
  )

  it.live(
    "publishes Issues-changed invalidation only after successful reconciliation",
    () =>
      Effect.gen(function* () {
        const successJob = rawJob(refreshPayload)
        const failureJob = rawJob(refreshPayload)
        const acknowledged = yield* Deferred.make<string>()
        const failed = yield* Deferred.make<string>()
        const notifications: string[] = []
        let calls = 0
        const reconciler = Layer.succeed(IssueReconciler, {
          reconcile: () =>
            Effect.gen(function* () {
              calls += 1
              if (calls === 1) {
                return {
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                }
              }
              return yield* new DatabaseError({
                message: "reconciliation failed",
              })
            }),
        } satisfies IssueReconcilerShape)

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
              Effect.forkScoped({ startImmediately: true }),
            )
            expect(yield* Deferred.await(acknowledged)).toBe(successJob.jobId)
            expect(notifications).toEqual([repository.id])
            expect(yield* Deferred.await(failed)).toBe(failureJob.jobId)
            expect(notifications).toEqual([repository.id])
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [successJob, failureJob],
              (jobId) => Deferred.succeed(acknowledged, jobId),
              (jobId) => Deferred.succeed(failed, jobId),
            ),
            dbLayer([repository], (repositoryId) =>
              Effect.sync(() => {
                notifications.push(repositoryId)
              }),
            ),
            reconciler,
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live("delivers only successful worker invalidations through GraphQL", () =>
    Effect.gen(function* () {
      const jobs: RawJob[] = []
      const acknowledged = yield* Deferred.make<string>()
      const failed = yield* Deferred.make<string>()
      let reconciliations = 0
      const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
      const queue = queueLayer(
        jobs,
        (jobId) => Deferred.succeed(acknowledged, jobId),
        (jobId) => Deferred.succeed(failed, jobId),
      )
      const reconciler = Layer.succeed(IssueReconciler, {
        reconcile: () =>
          Effect.gen(function* () {
            reconciliations += 1
            if (reconciliations === 2) {
              return yield* new DatabaseError({
                message: "reconciliation failed",
              })
            }
            return {
              fetched: 0,
              inserted: 0,
              updated: 0,
              deleted: 0,
              unchanged: 0,
              competingObservations: [],
            }
          }),
      } satisfies IssueReconcilerShape)
      const sessionStore = Layer.succeed(OpencodeSessionStore, {
        getSession: (id) =>
          Effect.succeed({
            id,
            availability: "missing" as const,
            model: null,
            tokens: null,
            cost: null,
            createdAt: null,
            updatedAt: null,
            diagnostic: null,
          }),
        getTail: () =>
          Effect.succeed({
            availability: "missing" as const,
            backend: { id: "opencode", label: "OpenCode" },
            items: [],
            jumpHint: false,
          }),
      })
      const localGit = Layer.succeed(LocalGit, {
        inspect: () =>
          Effect.die("local git not used in issue subscription test"),
      })
      const directoryPicker = Layer.succeed(DirectoryPicker, {
        available: Effect.succeed(false),
        pick: Effect.succeed(null),
      })
      const controller = new AbortController()
      // Scope finalizer always aborts the subscription and disposes the runtime
      // (JS try/finally + yield* does not run on Effect failure).
      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() =>
          ManagedRuntime.make(
            Layer.mergeAll(
              database,
              queue,
              reconciler,
              keymaxxerLayer(),
              Layer.succeed(ActiveAgentBackend, stubActiveAgentBackend()),
              sessionStore,
              defaultGithubLayer,
              defaultGitlabLayer,
              defaultAzureDevOpsLayer,
              defaultLinearLayer,
              localGit,
              directoryPicker,
            ),
          ),
        ),
        (managed) =>
          Effect.promise(() => {
            controller.abort()
            return managed.dispose()
          }),
      )

      const added = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* DbService
            return yield* db.addRepository({
              forge: repository.forge,
              forgeHost: repository.forgeHost,
              projectPath: repository.projectPath,
              localPath: repository.localPath,
              isBare: true,
            })
          }),
        ),
      )
      const successJob = rawJob({
        _tag: "refresh-repository",
        repositoryId: RepositoryId.make(added.id),
      })
      const failureJob = rawJob({
        _tag: "refresh-repository",
        repositoryId: RepositoryId.make(added.id),
      })
      jobs.push(successJob, failureJob)

      const response = yield* Effect.promise(() =>
        createGraphqlApi(runtime).fetch(
          new Request("http://127.0.0.1:6056/graphql", {
            method: "POST",
            headers: {
              accept: "text/event-stream",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              query: `subscription {
              issuesChanged(repositoryId: "${added.id}")
            }`,
            }),
            signal: controller.signal,
          }),
        ),
      )
      const reader = response.body?.getReader()
      if (reader === undefined) throw new Error("Subscription has no body")

      // Keep Promise/await in a plain async IIFE — not inside Effect.gen.
      const invalidation = (async () => {
        let event = ""
        const decoder = new TextDecoder()
        while (!event.includes('"data":{"issuesChanged":true}')) {
          const next = await reader.read()
          if (next.done) {
            throw new Error("Subscription ended before invalidation")
          }
          event += decoder.decode(next.value, { stream: true })
        }
        return event
      })()
      // Real time: the subscription is a real SSE response.
      yield* Effect.sleep("0 millis")
      yield* Effect.sync(() => runtime.runFork(runJobWorker()))

      expect(
        yield* Effect.promise(() =>
          runtime.runPromise(Deferred.await(acknowledged)),
        ),
      ).toBe(successJob.jobId)
      expect(yield* Effect.promise(() => invalidation)).toContain(
        '"data":{"issuesChanged":true}',
      )

      expect(
        yield* Effect.promise(() => runtime.runPromise(Deferred.await(failed))),
      ).toBe(failureJob.jobId)
      const secondEvent = reader
        .read()
        .then(({ value }) =>
          value === undefined ? "" : new TextDecoder().decode(value),
        )
        .catch(() => "")
      const unexpectedInvalidation = yield* Effect.race(
        Effect.promise(() =>
          secondEvent.then((chunk) =>
            chunk.includes('"data":{"issuesChanged":true}'),
          ),
        ),
        Effect.sleep("20 millis").pipe(Effect.as(false)),
      )
      expect(unexpectedInvalidation).toBe(false)
    }),
  )

  it.live("marks a caught Refresh Job failure terminal", () =>
    Effect.gen(function* () {
      const job = rawJob(refreshPayload)
      const failed = yield* Deferred.make<string>()
      const reconciler = Layer.succeed(IssueReconciler, {
        reconcile: () =>
          Effect.fail(new DatabaseError({ message: "reconciliation failed" })),
      } satisfies IssueReconcilerShape)

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* Deferred.await(failed)).toBe(job.jobId)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer([job], undefined, (jobId) =>
            Deferred.succeed(failed, jobId),
          ),
          dbLayer(),
          reconciler,
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live("postpones a throttled Refresh Job at its exact retry deadline", () =>
    Effect.gen(function* () {
      const job = rawJob(refreshPayload)
      const retryAt = startedAt + 120_000
      const postponed = yield* Deferred.make<{
        jobId: string
        availableAt: number
      }>()
      let acknowledged = false
      let failed = false

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          expect(yield* Deferred.await(postponed)).toEqual({
            jobId: job.jobId,
            availableAt: retryAt,
          })
          expect(acknowledged).toBe(false)
          expect(failed).toBe(false)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [job],
            () =>
              Effect.sync(() => {
                acknowledged = true
              }),
            () =>
              Effect.sync(() => {
                failed = true
              }),
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            (jobId, availableAt) =>
              Deferred.succeed(postponed, {
                jobId,
                availableAt: DateTime.toEpochMillis(availableAt),
              }),
          ),
          dbLayer(),
          Layer.succeed(IssueReconciler, {
            reconcile: () =>
              Effect.fail(
                new GitHubThrottledError({ retryAt, usedFallback: false }),
              ),
          }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live("executes duplicate Refresh Jobs serially across repositories", () =>
    Effect.gen(function* () {
      const jobs = [
        rawJob(refreshPayload),
        rawJob({
          _tag: "refresh-repository",
          repositoryId: RepositoryId.make(otherRepository.id),
        }),
      ]
      const firstStarted = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      let calls = 0
      let active = 0
      let maximumActive = 0
      const reconciler = Layer.succeed(IssueReconciler, {
        reconcile: () =>
          Effect.gen(function* () {
            calls += 1
            active += 1
            maximumActive = Math.max(maximumActive, active)
            if (calls === 1) {
              yield* Deferred.succeed(firstStarted, undefined)
              yield* Deferred.await(releaseFirst)
            } else {
              yield* Deferred.succeed(secondStarted, undefined)
            }
            active -= 1
            return {
              fetched: 0,
              inserted: 0,
              updated: 0,
              deleted: 0,
              unchanged: 0,
              competingObservations: [],
            }
          }),
      } satisfies IssueReconcilerShape)

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.await(firstStarted)
          expect(calls).toBe(1)
          yield* Deferred.succeed(releaseFirst, undefined)
          yield* Deferred.await(secondStarted)
          expect(maximumActive).toBe(1)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(jobs),
          dbLayer([repository, otherRepository]),
          reconciler,
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live("runs Work Item lifecycle jobs while Issue refresh is active", () =>
    Effect.gen(function* () {
      const refreshJob = rawJob(refreshPayload)
      const stepRunId = makeStepRunId()
      const lifecycleJob = rawJob(
        WorkItemStepJob.make({ stepRunId }),
        JOBS_QUEUE,
      )
      const jobs = [refreshJob, lifecycleJob]
      const refreshStarted = yield* Deferred.make<void>()
      const releaseRefresh = yield* Deferred.make<void>()
      const lifecycleDispatched = yield* Deferred.make<string>()
      const lifecycleLeaseExtended = yield* Deferred.make<string>()
      let refreshActiveDuringLifecycle = false

      const reconciler = Layer.succeed(IssueReconciler, {
        reconcile: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(refreshStarted, undefined)
            yield* Deferred.await(releaseRefresh)
            return {
              fetched: 0,
              inserted: 0,
              updated: 0,
              deleted: 0,
              unchanged: 0,
              competingObservations: [],
            }
          }),
      } satisfies IssueReconcilerShape)

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.await(refreshStarted)
          expect(yield* Deferred.await(lifecycleDispatched)).toBe(stepRunId)
          expect(refreshActiveDuringLifecycle).toBe(true)
          expect(yield* Deferred.await(lifecycleLeaseExtended)).toBe(
            lifecycleJob.jobId,
          )
          yield* Deferred.succeed(releaseRefresh, undefined)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            jobs,
            undefined,
            undefined,
            undefined,
            (receivedStepRunId) =>
              Effect.gen(function* () {
                refreshActiveDuringLifecycle = true
                yield* Deferred.succeed(lifecycleDispatched, receivedStepRunId)
                return { _tag: "noop" as const }
              }),
            (jobId) => Deferred.succeed(lifecycleLeaseExtended, jobId),
          ),
          dbLayer(),
          reconciler,
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live(
    "runs multiple lifecycle jobs concurrently up to Config capacity",
    () =>
      Effect.gen(function* () {
        const firstStepRunId = makeStepRunId()
        const secondStepRunId = makeStepRunId()
        const jobs = [
          rawJob(
            WorkItemStepJob.make({ stepRunId: firstStepRunId }),
            JOBS_QUEUE,
          ),
          rawJob(
            WorkItemStepJob.make({ stepRunId: secondStepRunId }),
            JOBS_QUEUE,
          ),
        ]
        const firstStarted = yield* Deferred.make<void>()
        const secondStarted = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let active = 0
        let maximumActive = 0
        const seen = new Set<string>()

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
              Effect.forkScoped({ startImmediately: true }),
            )
            yield* Deferred.await(firstStarted)
            yield* Deferred.await(secondStarted)
            expect(maximumActive).toBe(2)
            expect(seen).toEqual(new Set([firstStepRunId, secondStepRunId]))
            yield* Deferred.succeed(release, undefined)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(jobs, undefined, undefined, undefined, (stepRunId) =>
              Effect.gen(function* () {
                seen.add(stepRunId)
                active += 1
                maximumActive = Math.max(maximumActive, active)
                if (stepRunId === firstStepRunId) {
                  yield* Deferred.succeed(firstStarted, undefined)
                } else {
                  yield* Deferred.succeed(secondStarted, undefined)
                }
                yield* Deferred.await(release)
                active -= 1
                return { _tag: "noop" as const }
              }),
            ),
            dbLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.succeed({
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                }),
            } satisfies IssueReconcilerShape),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live("recovers after a queue infrastructure error", () =>
    Effect.gen(function* () {
      const job = rawJob(refreshPayload)
      const acknowledged = yield* Deferred.make<void>()
      let refreshClaims = 0
      const claim = (queueName: string) => {
        if (queueName !== ISSUE_REFRESH_QUEUE) {
          return Effect.succeed(Option.none())
        }
        refreshClaims += 1
        return refreshClaims === 1
          ? Effect.fail(
              new ClaimError({
                queue: ISSUE_REFRESH_QUEUE,
                message: "temporarily down",
              }),
            )
          : Effect.succeed(
              refreshClaims === 2 ? Option.some(job) : Option.none(),
            )
      }

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.await(acknowledged)
          expect(refreshClaims).toBe(2)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [],
            () => Deferred.succeed(acknowledged, undefined),
            undefined,
            claim,
          ),
          dbLayer(),
          Layer.succeed(IssueReconciler, {
            reconcile: () =>
              Effect.succeed({
                fetched: 0,
                inserted: 0,
                updated: 0,
                deleted: 0,
                unchanged: 0,
                competingObservations: [],
              }),
          }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live(
    "scope disposal interrupts an active Job without queue finalization",
    () =>
      Effect.gen(function* () {
        const job = rawJob(refreshPayload)
        const started = yield* Deferred.make<void>()
        const interrupted = yield* Deferred.make<void>()
        let finalized = false
        const reconciler = Layer.succeed(IssueReconciler, {
          reconcile: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
              ),
            ),
        } satisfies IssueReconcilerShape)

        yield* runScoped(
          Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* runJobWorker({ idlePollInterval: Duration.zero }).pipe(
                  Effect.forkScoped({ startImmediately: true }),
                )
                yield* Deferred.await(started)
              }),
            )
            yield* Deferred.await(interrupted)
            expect(finalized).toBe(false)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [job],
              () => Effect.sync(() => (finalized = true)),
              () => Effect.sync(() => (finalized = true)),
            ),
            dbLayer(),
            reconciler,
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live(
    "transfers persisted Refresh Jobs into the issue-refresh queue once",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        const layer = Layer.mergeAll(database, queue)

        yield* Effect.gen(function* () {
          const service = yield* QueueService
          const retainedId = yield* service.enqueue(
            JOBS_QUEUE,
            {
              _tag: "refresh-repository",
              repositoryId: RepositoryId.make(repository.id),
            },
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )
          const lifecycleId = yield* service.enqueue(
            JOBS_QUEUE,
            WorkItemStepJob.make({ stepRunId: makeStepRunId() }),
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )

          const moved = yield* transferPersistedRefreshJobs
          expect(moved).toBe(1)
          const movedAgain = yield* transferPersistedRefreshJobs
          expect(movedAgain).toBe(0)

          const fromLifecycle = yield* service.rawClaim(JOBS_QUEUE)
          expect(Option.isSome(fromLifecycle)).toBe(true)
          if (Option.isSome(fromLifecycle)) {
            expect(fromLifecycle.value.jobId).toBe(lifecycleId)
            expect(fromLifecycle.value.payload).toMatchObject({
              _tag: "work-item-step",
            })
          }

          const fromRefresh = yield* service.rawClaim(ISSUE_REFRESH_QUEUE)
          expect(Option.isSome(fromRefresh)).toBe(true)
          if (Option.isSome(fromRefresh)) {
            expect(fromRefresh.value.jobId).toBe(retainedId)
            expect(fromRefresh.value.payload).toEqual({
              _tag: "refresh-repository",
              repositoryId: repository.id,
            })
          }

          const noDuplicate = yield* service.rawClaim(ISSUE_REFRESH_QUEUE)
          expect(Option.isNone(noDuplicate)).toBe(true)
        }).pipe(Effect.provide(layer), Effect.orDie)
      }),
  )

  it.live(
    "checks high-priority Refresh Jobs before scheduled Issue polls",
    () =>
      Effect.gen(function* () {
        const claimOrder: string[] = []
        const repositoryOrder: string[] = []
        const githubOperationOrigins: string[] = []
        const manualJob = rawJob(refreshPayload, ISSUE_REFRESH_QUEUE)
        const scheduledJob = rawJob(
          {
            _tag: "refresh-repository",
            repositoryId: RepositoryId.make(otherRepository.id),
          },
          ISSUE_POLL_QUEUE,
          otherRepository.id,
        )
        const jobs = [scheduledJob, manualJob]
        const done = yield* Deferred.make<void>()

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(120)),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            yield* Deferred.await(done)
            expect(repositoryOrder).toEqual([repository.id, otherRepository.id])
            expect(githubOperationOrigins).toEqual(["operator", "polling"])
            const refreshClaims = claimOrder.filter(
              (queueName) =>
                queueName === ISSUE_REFRESH_QUEUE ||
                queueName === ISSUE_POLL_QUEUE,
            )
            expect(refreshClaims[0]).toBe(ISSUE_REFRESH_QUEUE)
            expect(refreshClaims).toContain(ISSUE_POLL_QUEUE)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              jobs,
              undefined,
              undefined,
              (queueName) =>
                Effect.sync(() => {
                  claimOrder.push(queueName)
                  const index = jobs.findIndex((job) => job.queue === queueName)
                  if (index === -1) return Option.none()
                  const [job] = jobs.splice(index, 1)
                  return Option.some(job)
                }),
              undefined,
              undefined,
              undefined,
              () => Deferred.succeed(done, undefined),
            ),
            dbLayer([repository, otherRepository]),
            Layer.succeed(IssueReconciler, {
              reconcile: (repo, options) =>
                Effect.sync(() => {
                  repositoryOrder.push(repo.id)
                  githubOperationOrigins.push(
                    options?.githubOperation?.origin ?? "missing",
                  )
                  return {
                    fetched: 0,
                    inserted: 0,
                    updated: 0,
                    deleted: 0,
                    unchanged: 0,
                    competingObservations: [],
                  }
                }),
            }),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live("postpones a successful scheduled poll by the sampled cadence", () =>
    Effect.gen(function* () {
      const job = rawJob(refreshPayload, ISSUE_POLL_QUEUE, repository.id)
      const postponed = yield* Deferred.make<{
        jobId: string
        delayMs: number
      }>()
      const notifications: string[] = []

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({
            idlePollInterval: Duration.zero,
            samplePollingDelay: Effect.succeed(Duration.seconds(137)),
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          expect(yield* Deferred.await(postponed)).toEqual({
            jobId: job.jobId,
            delayMs: 137_000,
          })
          expect(notifications).toEqual([repository.id])
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [job],
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            (jobId, delay) =>
              Deferred.succeed(postponed, {
                jobId,
                delayMs: Duration.toMillis(delay),
              }),
          ),
          dbLayer([repository], (repositoryId) =>
            Effect.sync(() => {
              notifications.push(repositoryId)
            }),
          ),
          Layer.succeed(IssueReconciler, {
            reconcile: () =>
              Effect.succeed({
                fetched: 0,
                inserted: 0,
                updated: 0,
                deleted: 0,
                unchanged: 0,
                competingObservations: [],
              }),
          }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live("postpones a failed scheduled poll without publishing success", () =>
    Effect.gen(function* () {
      // Unique Repository id so process-local consecutive-failure counts start
      // at 0; keep default projectPath so keymaxxerLayer credentials match.
      const failingRepo = makeRepositoryRecord({
        id: RepositoryId.make("repo-01J0000000000000000000000A"),
        paused: true,
      })
      const job = rawJob(
        {
          _tag: "refresh-repository" as const,
          repositoryId: failingRepo.id,
        },
        ISSUE_POLL_QUEUE,
        failingRepo.id,
      )
      const postponed = yield* Deferred.make<{
        jobId: string
        delayMs: number
      }>()
      const notifications: string[] = []
      let failed = false

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({
            idlePollInterval: Duration.zero,
            // Success path samples cadence; failure must ignore this and back off.
            samplePollingDelay: Effect.succeed(Duration.seconds(120)),
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          expect(yield* Deferred.await(postponed)).toEqual({
            jobId: job.jobId,
            // First consecutive failure: absolute 60s backoff, not the healthy
            // cadence and not the sample delay.
            delayMs: 60_000,
          })
          expect(notifications).toEqual([])
          expect(failed).toBe(false)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [job],
            undefined,
            () =>
              Effect.sync(() => {
                failed = true
              }),
            undefined,
            undefined,
            undefined,
            undefined,
            (jobId, delay) =>
              Deferred.succeed(postponed, {
                jobId,
                delayMs: Duration.toMillis(delay),
              }),
          ),
          dbLayer([failingRepo], (repositoryId) =>
            Effect.sync(() => {
              notifications.push(repositoryId)
            }),
          ),
          Layer.succeed(IssueReconciler, {
            reconcile: () =>
              Effect.fail(new DatabaseError({ message: "scheduled fail" })),
          }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live(
    "backs off successive scheduled poll failures and resets after success",
    () =>
      Effect.gen(function* () {
        // Unique id; default projectPath stays credentialed via keymaxxerLayer.
        const backoffRepo = makeRepositoryRecord({
          id: RepositoryId.make("repo-01J0000000000000000000000B"),
          paused: true,
        })
        const failPayload = {
          _tag: "refresh-repository" as const,
          repositoryId: backoffRepo.id,
        }
        const firstJob = rawJob(failPayload, ISSUE_POLL_QUEUE, backoffRepo.id)
        const secondJob = rawJob(failPayload, ISSUE_POLL_QUEUE, backoffRepo.id)
        const successJob = rawJob(failPayload, ISSUE_POLL_QUEUE, backoffRepo.id)
        const delays: number[] = []
        const done = yield* Deferred.make<void>()
        let reconcileCalls = 0

        // Sequential claims across high-priority probe + poll queue.
        const pendingJobs = [firstJob, secondJob, successJob]

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(137)),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            yield* Deferred.await(done)
            expect(delays).toEqual([60_000, 120_000, 137_000])
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [],
              undefined,
              undefined,
              (queueName) =>
                Effect.sync(() => {
                  if (queueName !== ISSUE_POLL_QUEUE) return Option.none()
                  const next = pendingJobs.shift()
                  return next === undefined ? Option.none() : Option.some(next)
                }),
              undefined,
              undefined,
              undefined,
              (_jobId, delay) =>
                Effect.gen(function* () {
                  delays.push(Duration.toMillis(delay))
                  if (delays.length === 3) {
                    yield* Deferred.succeed(done, undefined)
                  }
                }),
            ),
            dbLayer([backoffRepo]),
            Layer.succeed(IssueReconciler, {
              reconcile: () => {
                reconcileCalls += 1
                if (reconcileCalls <= 2) {
                  return Effect.fail(
                    new DatabaseError({ message: "scheduled fail" }),
                  )
                }
                return Effect.succeed({
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                })
              },
            }),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live(
    "postpones a throttled scheduled poll at its retry deadline without cadence sampling",
    () =>
      Effect.gen(function* () {
        const job = rawJob(refreshPayload, ISSUE_POLL_QUEUE, repository.id)
        const retryAt = startedAt + 120_000
        const postponed = yield* Deferred.make<{
          jobId: string
          availableAt: number
        }>()
        let acknowledged = false
        let failed = false

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.die(
                "Throttle must not sample cadence",
              ),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            expect(yield* Deferred.await(postponed)).toEqual({
              jobId: job.jobId,
              availableAt: retryAt,
            })
            expect(acknowledged).toBe(false)
            expect(failed).toBe(false)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [job],
              () =>
                Effect.sync(() => {
                  acknowledged = true
                }),
              () =>
                Effect.sync(() => {
                  failed = true
                }),
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              (jobId, availableAt) =>
                Deferred.succeed(postponed, {
                  jobId,
                  availableAt: DateTime.toEpochMillis(availableAt),
                }),
            ),
            dbLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.fail(
                  new GitHubThrottledError({ retryAt, usedFallback: false }),
                ),
            }),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live(
    "finalizes a scheduled poll without recurrence when the Repository is missing",
    () =>
      Effect.gen(function* () {
        const job = rawJob(refreshPayload, ISSUE_POLL_QUEUE, repository.id)
        const acknowledged = yield* Deferred.make<string>()
        let postponed = false

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(120)),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            expect(yield* Deferred.await(acknowledged)).toBe(job.jobId)
            expect(postponed).toBe(false)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [job],
              (jobId) => Deferred.succeed(acknowledged, jobId),
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              () =>
                Effect.sync(() => {
                  postponed = true
                }),
            ),
            dbLayer([]),
            Layer.succeed(IssueReconciler, { reconcile: unused }),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live(
    "finalizes a scheduled poll without recurrence when uncredentialed",
    () =>
      Effect.gen(function* () {
        const job = rawJob(refreshPayload, ISSUE_POLL_QUEUE, repository.id)
        const acknowledged = yield* Deferred.make<string>()
        let savedMiss = false
        let postponed = false

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(120)),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            expect(yield* Deferred.await(acknowledged)).toBe(job.jobId)
            expect(savedMiss).toBe(true)
            expect(postponed).toBe(false)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              [job],
              (jobId) => Deferred.succeed(acknowledged, jobId),
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              () =>
                Effect.sync(() => {
                  postponed = true
                }),
            ),
            stubDbServiceLayer({
              listRepositories: Effect.succeed([repository]),
              saveRepositoryCredential: (saved, details) =>
                Effect.sync(() => {
                  expect(saved.id).toBe(repository.id)
                  expect(details).toEqual({
                    configured: false,
                    secretName: null,
                  })
                  savedMiss = true
                }),
            }),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.fail(new DatabaseError({ message: "no credential" })),
            }),
            keymaxxerLayer(new Set()),
          ),
        )
      }),
  )

  it.live(
    "does not alter a scheduled entry when a manual Refresh Job runs",
    () =>
      Effect.gen(function* () {
        const scheduledJob = rawJob(
          refreshPayload,
          ISSUE_POLL_QUEUE,
          repository.id,
        )
        const manualJob = rawJob(refreshPayload)
        const jobs = [manualJob]
        const acknowledged = yield* Deferred.make<string>()
        let postponed = false

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(120)),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            expect(yield* Deferred.await(acknowledged)).toBe(manualJob.jobId)
            expect(postponed).toBe(false)
            expect(jobs).toEqual([])
            // Scheduled job remains unclaimed in its queue (not in the jobs list
            // because we only enqueued the manual job).
            expect(scheduledJob.queue).toBe(ISSUE_POLL_QUEUE)
          }),
          Layer.mergeAll(
            defaultGithubLayer,
            queueLayer(
              jobs,
              (jobId) => Deferred.succeed(acknowledged, jobId),
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              () =>
                Effect.sync(() => {
                  postponed = true
                }),
            ),
            dbLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.succeed({
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                }),
            }),
            keymaxxerLayer(),
          ),
        )
      }),
  )

  it.live("polls a Paused Repository on the scheduled cadence", () =>
    Effect.gen(function* () {
      const paused = makeRepositoryRecord({
        id: repository.id,
        paused: true,
      })
      const job = rawJob(refreshPayload, ISSUE_POLL_QUEUE, paused.id)
      const postponed = yield* Deferred.make<string>()

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({
            idlePollInterval: Duration.zero,
            samplePollingDelay: Effect.succeed(Duration.seconds(125)),
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          expect(yield* Deferred.await(postponed)).toBe(job.jobId)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [job],
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            (jobId) => Deferred.succeed(postponed, jobId),
          ),
          dbLayer([paused]),
          Layer.succeed(IssueReconciler, {
            reconcile: (repo) =>
              Effect.sync(() => {
                expect(repo.paused).toBe(true)
                return {
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                }
              }),
          }),
          keymaxxerLayer(),
        ),
      )
    }),
  )

  it.live("polls a credentialed GitLab Repository while Paused", () =>
    Effect.gen(function* () {
      const pausedGitlab = makeRepositoryRecord({
        id: repository.id,
        forge: "gitlab",
        forgeHost: "git.drupalcode.org",
        projectPath: "project/oauth_client",
        paused: true,
      })
      const job = rawJob(refreshPayload, ISSUE_POLL_QUEUE, pausedGitlab.id)
      const postponed = yield* Deferred.make<string>()

      yield* runScoped(
        Effect.gen(function* () {
          yield* runJobWorker({
            idlePollInterval: Duration.zero,
            samplePollingDelay: Effect.succeed(Duration.seconds(125)),
          }).pipe(Effect.forkScoped({ startImmediately: true }))
          expect(yield* Deferred.await(postponed)).toBe(job.jobId)
        }),
        Layer.mergeAll(
          defaultGithubLayer,
          queueLayer(
            [job],
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            (jobId) => Deferred.succeed(postponed, jobId),
          ),
          dbLayer([pausedGitlab]),
          Layer.succeed(IssueReconciler, {
            reconcile: (repo) =>
              Effect.sync(() => {
                expect(repo.forge).toBe("gitlab")
                expect(repo.paused).toBe(true)
                return {
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                }
              }),
          }),
          // GitHub has no credential, proving GitLab ambient auth owns this
          // Repository's polling eligibility.
          keymaxxerLayer(new Set()),
        ),
      )
    }),
  )

  it.live(
    "polls a credentialed Azure DevOps Repository while Paused, via the explicit Azure DevOps branch",
    () =>
      Effect.gen(function* () {
        const pausedAzureDevOps = makeRepositoryRecord({
          id: repository.id,
          forge: "azure-devops",
          forgeHost: "dev.azure.com",
          projectPath: "acme/widgets",
          paused: true,
        })
        const job = rawJob(
          refreshPayload,
          ISSUE_POLL_QUEUE,
          pausedAzureDevOps.id,
        )
        const postponed = yield* Deferred.make<string>()

        yield* runScoped(
          Effect.gen(function* () {
            yield* runJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(125)),
            }).pipe(Effect.forkScoped({ startImmediately: true }))
            expect(yield* Deferred.await(postponed)).toBe(job.jobId)
          }),
          Layer.mergeAll(
            Layer.succeed(GitHubService, {} as GitHubServiceShape),
            defaultGitlabLayer,
            Layer.succeed(AzureDevOpsService, {
              ...defaultAzureDevOpsShape,
            }),
            defaultLinearLayer,
            queueLayer(
              [job],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              (jobId) => Deferred.succeed(postponed, jobId),
            ),
            dbLayer([pausedAzureDevOps]),
            Layer.succeed(IssueReconciler, {
              reconcile: (repo) =>
                Effect.sync(() => {
                  expect(repo.forge).toBe("azure-devops")
                  expect(repo.paused).toBe(true)
                  return {
                    fetched: 0,
                    inserted: 0,
                    updated: 0,
                    deleted: 0,
                    unchanged: 0,
                    competingObservations: [],
                  }
                }),
            }),
            // No GitHub credential and no GitLab-owning path is exercised
            // (`Layer.succeed(GitHubService, {} as GitHubServiceShape)` dies
            // if ever called) — proving the explicit `azure-devops` branch,
            // not a GitHub fallback, gates this Repository's polling
            // eligibility.
            keymaxxerLayer(new Set(["acme/widgets"]), "azure-devops"),
          ),
        )
      }),
  )

  it.effect(
    "durably postpones manual and repeated scheduled throttled polls across worker restarts",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        const reconciliations: string[] = []
        const firstThrottle = yield* Deferred.make<number>()
        const secondThrottle = yield* Deferred.make<number>()
        const manualThrottle = yield* Deferred.make<number>()
        let completedAt = 0
        let throttleManualRefresh = false
        const reconciler = Layer.succeed(IssueReconciler, {
          reconcile: (repo) =>
            Effect.gen(function* () {
              reconciliations.push(repo.id)
              if (throttleManualRefresh) {
                throttleManualRefresh = false
                const retryAt = (yield* Clock.currentTimeMillis) + 1_000
                yield* Deferred.succeed(manualThrottle, retryAt)
                return yield* new GitHubThrottledError({
                  retryAt,
                  usedFallback: false,
                })
              }
              if (reconciliations.length <= 2) {
                const retryAt = (yield* Clock.currentTimeMillis) + 150_000
                yield* Deferred.succeed(
                  reconciliations.length === 1 ? firstThrottle : secondThrottle,
                  retryAt,
                )
                return yield* new GitHubThrottledError({
                  retryAt,
                  usedFallback: false,
                })
              }
              completedAt = yield* Clock.currentTimeMillis
              return {
                fetched: 0,
                inserted: 0,
                updated: 0,
                deleted: 0,
                unchanged: 0,
                competingObservations: [],
              }
            }),
        } satisfies IssueReconcilerShape)
        const lifecycle = Layer.succeed(WorkItemLifecycle, {
          maxDurations: {
            create_worktree: Duration.minutes(5),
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
          implementNow: unused,
          implementCiRepair: unused,
          unfinishedCiRepairWorkItem: unused,
          startCiRepair: unused,
          considerAutomaticCiRepair: () => Effect.succeed(null),
          considerSpecValidation: () => Effect.void,
          authorizeAsCiRepair: unused,
          implementWith: unused,
          updateWorkItemExecutionProfile: unused,
          implementLocally: unused,
          implementRemotely: unused,
          remoteExecutionProblem: unused,
          remoteUsage: unused,
          remoteStatistics: unused,
          implementAllWithAutoMerge: unused,
          queue: unused,
          recoverOrphanedStepRuns: Effect.succeed(0),
          interruptRunningStepRunsFromPriorWorker: Effect.succeed(0),
          runStep: () => Effect.succeed({ _tag: "noop" as const }),
          wakePostponedStep: () => Effect.succeed({ _tag: "stale" as const }),
          wakeProviderRecovery: () =>
            Effect.succeed({ _tag: "stale" as const }),
          retry: unused,
          resume: unused,
          pause: unused,
          interrupt: unused,
          start: unused,
          abandon: unused,
          reset: unused,
          getWorkItem: unused,
          listWorkItemsForIssue: unused,
          listWorkItemsForRepository: () => Effect.succeed([]),
          listCompletedWorkItems: () =>
            Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
          ownsSessionId: () => Effect.succeed(false),
          findWorkItemBySessionId: unused,
          countCommittedPullRequests: () => Effect.succeed(0),
          timingHistory: emptyTimingHistory,
          continueAfterHumanPrOutcome: unused,
          stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
          releaseWaitingForBlockers: () => Effect.succeed(0),
          releaseWaitingForCiRepair: () => Effect.succeed(0),
          completeParkedAttentionWhenIssueNoLongerRelevant: () =>
            Effect.succeed(0),
        })

        yield* TestClock.setTime(startedAt)
        yield* Effect.gen(function* () {
          const db = yield* DbService
          const service = yield* QueueService
          const added = yield* db.addRepository({
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: true,
          })
          yield* service.ensureKeyed(
            ISSUE_POLL_QUEUE,
            added.id,
            {
              _tag: "refresh-repository",
              repositoryId: RepositoryId.make(added.id),
            },
            Duration.zero,
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )

          const waitForPostponedEntry = (retryAt: number) =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 100; attempt += 1) {
                const [entry] = yield* service.listKeyed(ISSUE_POLL_QUEUE)
                if (
                  entry !== undefined &&
                  entry.attempts === 0 &&
                  DateTime.toEpochMillis(entry.availableAt) === retryAt
                ) {
                  return entry
                }
                yield* realSleep(5)
              }
              return yield* Effect.die(
                "Scheduled poll was not durably postponed",
              )
            })

          const waitForManualPostpone = () =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 100; attempt += 1) {
                const stats = yield* service.getStats(ISSUE_REFRESH_QUEUE)
                if (
                  stats.pending === 1 &&
                  stats.processing === 0 &&
                  stats.deadLetter === 0
                ) {
                  return
                }
                yield* realSleep(5)
              }
              return yield* Effect.die(
                "Manual Refresh Job was not durably postponed",
              )
            })

          const firstRetryAt = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* runJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(67)),
              }).pipe(Effect.forkScoped({ startImmediately: true }))
              const retryAt = yield* Deferred.await(firstThrottle)
              const entry = yield* waitForPostponedEntry(retryAt)
              expect(entry.key).toBe(added.id)
              expect(entry.attempts).toBe(0)
              return retryAt
            }),
          )

          const afterFirstThrottle = yield* waitForPostponedEntry(firstRetryAt)
          expect(afterFirstThrottle.key).toBe(added.id)
          expect(afterFirstThrottle.attempts).toBe(0)

          const secondRetryAt = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* runJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(67)),
              }).pipe(Effect.forkScoped({ startImmediately: true }))
              yield* TestClock.setTime(firstRetryAt - 1)
              yield* realSleep(25)
              expect(reconciliations).toEqual([added.id])
              yield* TestClock.setTime(firstRetryAt)
              const retryAt = yield* Deferred.await(secondThrottle)
              const entry = yield* waitForPostponedEntry(retryAt)
              expect(entry.key).toBe(added.id)
              expect(entry.attempts).toBe(0)
              return retryAt
            }),
          )

          const afterSecondThrottle =
            yield* waitForPostponedEntry(secondRetryAt)
          expect(afterSecondThrottle.key).toBe(added.id)
          expect(afterSecondThrottle.attempts).toBe(0)

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* runJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(67)),
              }).pipe(Effect.forkScoped({ startImmediately: true }))
              yield* TestClock.setTime(secondRetryAt - 1)
              yield* realSleep(25)
              expect(reconciliations).toEqual([added.id, added.id])
              yield* TestClock.setTime(secondRetryAt)
              while (reconciliations.length < 3) {
                yield* realSleep(5)
              }
            }),
          )

          expect(reconciliations).toEqual([added.id, added.id, added.id])
          expect(completedAt).toBe(secondRetryAt)

          const keyed = yield* service.listKeyed(ISSUE_POLL_QUEUE)
          expect(keyed).toHaveLength(1)
          const [scheduledEntry] = keyed
          if (scheduledEntry === undefined) {
            return yield* Effect.die("Scheduled poll entry disappeared")
          }
          expect(scheduledEntry.key).toBe(added.id)
          expect(scheduledEntry.attempts).toBe(0)
          const nextAvailableAt = DateTime.toEpochMillis(
            scheduledEntry.availableAt,
          )
          expect(nextAvailableAt).toBe(completedAt + 67_000)

          yield* service.enqueue(ISSUE_REFRESH_QUEUE, {
            _tag: "refresh-repository",
            repositoryId: RepositoryId.make(added.id),
          })
          throttleManualRefresh = true

          const manualRetryAt = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* runJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(67)),
              }).pipe(Effect.forkScoped({ startImmediately: true }))
              const retryAt = yield* Deferred.await(manualThrottle)
              yield* waitForManualPostpone()
              return retryAt
            }),
          )

          yield* TestClock.setTime(manualRetryAt - 1)
          expect(yield* service.rawClaim(ISSUE_REFRESH_QUEUE)).toEqual(
            Option.none(),
          )

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* runJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(67)),
              }).pipe(Effect.forkScoped({ startImmediately: true }))
              yield* realSleep(25)
              expect(reconciliations).toEqual([
                added.id,
                added.id,
                added.id,
                added.id,
              ])
            }),
          )
          expect(yield* service.getStats(ISSUE_REFRESH_QUEUE)).toEqual({
            pending: 1,
            processing: 0,
            deadLetter: 0,
          })
          yield* TestClock.setTime(manualRetryAt)
          expect(
            Option.isSome(yield* service.rawClaim(ISSUE_REFRESH_QUEUE)),
          ).toBe(true)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              defaultGithubLayer,
              database,
              queue,
              reconciler,
              keymaxxerLayer(),
              lifecycle,
            ),
          ),
          Effect.orDie,
        )
      }),
  )

  it.live(
    "startup interrupts Step Runs left running by a prior worker process",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        let priorWorkerInterruptCalls = 0
        const lifecycle = Layer.succeed(WorkItemLifecycle, {
          maxDurations: {
            create_worktree: Duration.minutes(5),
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
          implementNow: unused,
          implementCiRepair: unused,
          unfinishedCiRepairWorkItem: unused,
          startCiRepair: unused,
          considerAutomaticCiRepair: () => Effect.succeed(null),
          considerSpecValidation: () => Effect.void,
          authorizeAsCiRepair: unused,
          implementWith: unused,
          updateWorkItemExecutionProfile: unused,
          implementLocally: unused,
          implementRemotely: unused,
          remoteExecutionProblem: unused,
          remoteUsage: unused,
          remoteStatistics: unused,
          implementAllWithAutoMerge: unused,
          queue: unused,
          recoverOrphanedStepRuns: Effect.succeed(0),
          interruptRunningStepRunsFromPriorWorker: Effect.sync(() => {
            priorWorkerInterruptCalls += 1
            return 1
          }),
          runStep: () => Effect.succeed({ _tag: "noop" as const }),
          wakePostponedStep: () => Effect.succeed({ _tag: "stale" as const }),
          wakeProviderRecovery: () =>
            Effect.succeed({ _tag: "stale" as const }),
          retry: unused,
          resume: unused,
          pause: unused,
          interrupt: unused,
          start: unused,
          abandon: unused,
          reset: unused,
          getWorkItem: unused,
          listWorkItemsForIssue: unused,
          listWorkItemsForRepository: () => Effect.succeed([]),
          listCompletedWorkItems: () =>
            Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
          ownsSessionId: () => Effect.succeed(false),
          findWorkItemBySessionId: unused,
          countCommittedPullRequests: () => Effect.succeed(0),
          timingHistory: emptyTimingHistory,
          continueAfterHumanPrOutcome: unused,
          stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
          releaseWaitingForBlockers: () => Effect.succeed(0),
          releaseWaitingForCiRepair: () => Effect.succeed(0),
          completeParkedAttentionWhenIssueNoLongerRelevant: () =>
            Effect.succeed(0),
        })

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startJobWorker({
              idlePollInterval: Duration.zero,
              samplePollingDelay: Effect.succeed(Duration.seconds(120)),
            })
            expect(priorWorkerInterruptCalls).toBe(1)
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              defaultGithubLayer,
              database,
              queue,
              Layer.succeed(IssueReconciler, {
                reconcile: () => Effect.die("not used"),
              }),
              keymaxxerLayer(),
              lifecycle,
            ),
          ),
          Effect.orDie,
        )
      }),
  )

  it.live(
    "startup enqueues one Polling Auto-heal Job without awaiting repair",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        const lifecycle = Layer.succeed(WorkItemLifecycle, {
          maxDurations: {
            create_worktree: Duration.minutes(5),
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
          implementNow: unused,
          implementCiRepair: unused,
          unfinishedCiRepairWorkItem: unused,
          startCiRepair: unused,
          considerAutomaticCiRepair: () => Effect.succeed(null),
          considerSpecValidation: () => Effect.void,
          authorizeAsCiRepair: unused,
          implementWith: unused,
          updateWorkItemExecutionProfile: unused,
          implementLocally: unused,
          implementRemotely: unused,
          remoteExecutionProblem: unused,
          remoteUsage: unused,
          remoteStatistics: unused,
          implementAllWithAutoMerge: unused,
          queue: unused,
          recoverOrphanedStepRuns: Effect.succeed(0),
          interruptRunningStepRunsFromPriorWorker: Effect.succeed(0),
          runStep: () => Effect.succeed({ _tag: "noop" as const }),
          wakePostponedStep: () => Effect.succeed({ _tag: "stale" as const }),
          wakeProviderRecovery: () =>
            Effect.succeed({ _tag: "stale" as const }),
          retry: unused,
          resume: unused,
          pause: unused,
          interrupt: unused,
          start: unused,
          abandon: unused,
          reset: unused,
          getWorkItem: unused,
          listWorkItemsForIssue: unused,
          listWorkItemsForRepository: () => Effect.succeed([]),
          listCompletedWorkItems: () =>
            Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
          ownsSessionId: () => Effect.succeed(false),
          findWorkItemBySessionId: unused,
          countCommittedPullRequests: () => Effect.succeed(0),
          timingHistory: emptyTimingHistory,
          continueAfterHumanPrOutcome: unused,
          stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
          releaseWaitingForBlockers: () => Effect.succeed(0),
          releaseWaitingForCiRepair: () => Effect.succeed(0),
          completeParkedAttentionWhenIssueNoLongerRelevant: () =>
            Effect.succeed(0),
        })
        // Block Keymaxxer so auto-heal cannot finish during startup.
        const blockedKeymaxxer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.never,
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => Effect.die("not used"),
        })

        yield* Effect.gen(function* () {
          const db = yield* DbService
          const service = yield* QueueService
          // Ensure auto-heal must consult Keymaxxer (and therefore blocks).
          yield* db.addRepository({
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: true,
          })
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* startJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(120)),
              })
              // startJobWorker returns after durable enqueue + forking workers,
              // without waiting for auto-heal to finish (blocked on Keymaxxer).
              const autoHeal = yield* service.listKeyed(ISSUE_REFRESH_QUEUE)
              expect(autoHeal).toHaveLength(1)
              expect(autoHeal[0]?.key).toBe(POLLING_AUTO_HEAL_KEY)
              expect(autoHeal[0]?.payload).toEqual({
                _tag: "polling-auto-heal",
              })
              // Repair has not completed: no schedules yet.
              expect(yield* service.listKeyed(ISSUE_POLL_QUEUE)).toEqual([])
            }),
          )
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              defaultGithubLayer,
              database,
              queue,
              Layer.succeed(IssueReconciler, {
                reconcile: () => Effect.die("not used"),
              }),
              blockedKeymaxxer,
              lifecycle,
            ),
          ),
          Effect.orDie,
        )
      }),
  )

  it.live(
    "repeated startup scheduling does not create unbounded Auto-heal Jobs",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))

        yield* Effect.gen(function* () {
          const service = yield* QueueService
          const first = yield* enqueuePollingAutoHealJob
          const second = yield* enqueuePollingAutoHealJob
          const third = yield* enqueuePollingAutoHealJob
          expect(first.created).toBe(true)
          expect(second.created).toBe(false)
          expect(third.created).toBe(false)
          expect(second.jobId).toBe(first.jobId)
          expect(third.jobId).toBe(first.jobId)
          const keyed = yield* service.listKeyed(ISSUE_REFRESH_QUEUE)
          expect(keyed).toHaveLength(1)
          expect(keyed[0]?.key).toBe(POLLING_AUTO_HEAL_KEY)
        }).pipe(Effect.provide(Layer.mergeAll(database, queue)), Effect.orDie)
      }),
  )

  it.effect(
    "auto-heal repairs missing schedules, orphans, due times, and first refreshes",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        const reconciliations: string[] = []
        const reconciler = Layer.succeed(IssueReconciler, {
          reconcile: (repo) =>
            Effect.sync(() => {
              reconciliations.push(repo.id)
              return {
                fetched: 0,
                inserted: 0,
                updated: 0,
                deleted: 0,
                unchanged: 0,
                competingObservations: [],
              }
            }),
        } satisfies IssueReconcilerShape)
        const lifecycle = Layer.succeed(WorkItemLifecycle, {
          maxDurations: {
            create_worktree: Duration.minutes(5),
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
          implementNow: unused,
          implementCiRepair: unused,
          unfinishedCiRepairWorkItem: unused,
          startCiRepair: unused,
          considerAutomaticCiRepair: () => Effect.succeed(null),
          considerSpecValidation: () => Effect.void,
          authorizeAsCiRepair: unused,
          implementWith: unused,
          updateWorkItemExecutionProfile: unused,
          implementLocally: unused,
          implementRemotely: unused,
          remoteExecutionProblem: unused,
          remoteUsage: unused,
          remoteStatistics: unused,
          implementAllWithAutoMerge: unused,
          queue: unused,
          recoverOrphanedStepRuns: Effect.succeed(0),
          interruptRunningStepRunsFromPriorWorker: Effect.succeed(0),
          runStep: () => Effect.succeed({ _tag: "noop" as const }),
          wakePostponedStep: () => Effect.succeed({ _tag: "stale" as const }),
          wakeProviderRecovery: () =>
            Effect.succeed({ _tag: "stale" as const }),
          retry: unused,
          resume: unused,
          pause: unused,
          interrupt: unused,
          start: unused,
          abandon: unused,
          reset: unused,
          getWorkItem: unused,
          listWorkItemsForIssue: unused,
          listWorkItemsForRepository: () => Effect.succeed([]),
          listCompletedWorkItems: () =>
            Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
          ownsSessionId: () => Effect.succeed(false),
          findWorkItemBySessionId: unused,
          countCommittedPullRequests: () => Effect.succeed(0),
          timingHistory: emptyTimingHistory,
          continueAfterHumanPrOutcome: unused,
          stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
          releaseWaitingForBlockers: () => Effect.succeed(0),
          releaseWaitingForCiRepair: () => Effect.succeed(0),
          completeParkedAttentionWhenIssueNoLongerRelevant: () =>
            Effect.succeed(0),
        })

        yield* TestClock.setTime(startedAt)
        yield* Effect.gen(function* () {
          const db = yield* DbService
          const service = yield* QueueService
          const credentialed = yield* db.addRepository({
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: true,
          })
          const uncredentialed = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "other/uncredentialed",
            localPath: "/repos/other/uncredentialed.git",
            isBare: true,
          })
          const preserved = yield* service.ensureKeyed(
            ISSUE_POLL_QUEUE,
            credentialed.id,
            {
              _tag: "refresh-repository",
              repositoryId: RepositoryId.make(credentialed.id),
            },
            Duration.millis(90_000),
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )
          const preservedBefore = yield* service.listKeyed(ISSUE_POLL_QUEUE)
          const preservedAvailableAt = DateTime.toEpochMillis(
            preservedBefore.find((entry) => entry.key === credentialed.id)!
              .availableAt,
          )
          yield* service.ensureKeyed(
            ISSUE_POLL_QUEUE,
            uncredentialed.id,
            {
              _tag: "refresh-repository",
              repositoryId: RepositoryId.make(uncredentialed.id),
            },
            Duration.seconds(30),
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )
          yield* service.ensureKeyed(
            ISSUE_POLL_QUEUE,
            "repo-deleted-orphan",
            {
              _tag: "refresh-repository",
              repositoryId: RepositoryId.make(
                "repo-01J00000000000000000000099",
              ),
            },
            Duration.seconds(30),
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )

          const missing = yield* db.addRepository({
            forge: otherRepository.forge,
            forgeHost: otherRepository.forgeHost,
            projectPath: otherRepository.projectPath,
            localPath: otherRepository.localPath,
            isBare: true,
          })

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* startJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(142)),
              })
              // Wait until auto-heal finishes and the missing repo's first refresh runs.
              while (
                !(
                  reconciliations.includes(missing.id) &&
                  (yield* service.listKeyed(ISSUE_REFRESH_QUEUE)).every(
                    (entry) => entry.key !== POLLING_AUTO_HEAL_KEY,
                  )
                )
              ) {
                yield* realSleep(5)
              }
            }),
          )

          const schedules = yield* service.listKeyed(ISSUE_POLL_QUEUE)
          expect(schedules.map((entry) => entry.key).sort()).toEqual(
            [credentialed.id, missing.id].sort(),
          )
          const preservedEntry = schedules.find(
            (entry) => entry.key === credentialed.id,
          )
          expect(preservedEntry?.jobId).toBe(preserved.jobId)
          expect(DateTime.toEpochMillis(preservedEntry!.availableAt)).toBe(
            preservedAvailableAt,
          )

          const missingEntry = schedules.find(
            (entry) => entry.key === missing.id,
          )
          expect(missingEntry).toBeDefined()
          expect(DateTime.toEpochMillis(missingEntry!.availableAt)).toBe(
            startedAt + 142_000,
          )

          // Manual first refresh for the repaired Repository was accepted and run.
          expect(reconciliations).toContain(missing.id)
          // Existing correct schedule was not reset into an immediate poll.
          expect(reconciliations).not.toContain(credentialed.id)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              defaultGithubLayer,
              database,
              queue,
              reconciler,
              keymaxxerLayer(
                new Set([
                  `${repository.projectPath}`,
                  `${otherRepository.projectPath}`,
                ]),
              ),
              lifecycle,
            ),
          ),
          Effect.orDie,
        )
      }),
  )

  it.effect(
    "auto-heal treats KeymaxxerError as ambient and does not ERROR-loop",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        let findSecretCalls = 0
        const keymaxxer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.gen(function* () {
              findSecretCalls += 1
              return yield* new KeymaxxerError({
                operation: "findSecret",
                message: "Keymaxxer list failed",
              })
            }),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => Effect.die("not used"),
        })
        const lifecycle = Layer.succeed(WorkItemLifecycle, {
          maxDurations: {
            create_worktree: Duration.minutes(5),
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
          implementNow: unused,
          implementCiRepair: unused,
          unfinishedCiRepairWorkItem: unused,
          startCiRepair: unused,
          considerAutomaticCiRepair: () => Effect.succeed(null),
          considerSpecValidation: () => Effect.void,
          authorizeAsCiRepair: unused,
          implementWith: unused,
          updateWorkItemExecutionProfile: unused,
          implementLocally: unused,
          implementRemotely: unused,
          remoteExecutionProblem: unused,
          remoteUsage: unused,
          remoteStatistics: unused,
          implementAllWithAutoMerge: unused,
          queue: unused,
          recoverOrphanedStepRuns: Effect.succeed(0),
          interruptRunningStepRunsFromPriorWorker: Effect.succeed(0),
          runStep: () => Effect.succeed({ _tag: "noop" as const }),
          wakePostponedStep: () => Effect.succeed({ _tag: "stale" as const }),
          wakeProviderRecovery: () =>
            Effect.succeed({ _tag: "stale" as const }),
          retry: unused,
          resume: unused,
          pause: unused,
          interrupt: unused,
          start: unused,
          abandon: unused,
          reset: unused,
          getWorkItem: unused,
          listWorkItemsForIssue: unused,
          listWorkItemsForRepository: () => Effect.succeed([]),
          listCompletedWorkItems: () =>
            Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
          ownsSessionId: () => Effect.succeed(false),
          findWorkItemBySessionId: unused,
          countCommittedPullRequests: () => Effect.succeed(0),
          timingHistory: emptyTimingHistory,
          continueAfterHumanPrOutcome: unused,
          stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
          releaseWaitingForBlockers: () => Effect.succeed(0),
          releaseWaitingForCiRepair: () => Effect.succeed(0),
          completeParkedAttentionWhenIssueNoLongerRelevant: () =>
            Effect.succeed(0),
        })

        yield* Effect.gen(function* () {
          const db = yield* DbService
          const service = yield* QueueService
          const added = yield* db.addRepository({
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: true,
          })

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* startJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(120)),
                sampleAutoHealBackoff: Effect.succeed(Duration.zero),
              })
              while ((yield* service.listKeyed(ISSUE_POLL_QUEUE)).length < 1) {
                yield* realSleep(5)
              }
            }),
          )

          const schedules = yield* service.listKeyed(ISSUE_POLL_QUEUE)
          expect(schedules).toHaveLength(1)
          expect(schedules[0]?.key).toBe(added.id)
          expect(findSecretCalls).toBe(1)
          const autoHeal = yield* service.listKeyed(ISSUE_REFRESH_QUEUE)
          expect(
            autoHeal.filter((entry) => entry.key === POLLING_AUTO_HEAL_KEY),
          ).toHaveLength(0)
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              defaultGithubLayer,
              database,
              queue,
              Layer.succeed(IssueReconciler, {
                reconcile: () =>
                  Effect.succeed({
                    fetched: 0,
                    inserted: 0,
                    updated: 0,
                    deleted: 0,
                    unchanged: 0,
                    competingObservations: [],
                  }),
              }),
              keymaxxer,
              lifecycle,
            ),
          ),
          Effect.orDie,
        )
      }),
  )

  it.effect(
    "successful auto-heal does not disturb queued manual Refresh Jobs",
    () =>
      Effect.gen(function* () {
        const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
        const queue = SqliteQueueServiceLive.pipe(Layer.provideMerge(database))
        const reconciliations: string[] = []
        const reconciler = Layer.succeed(IssueReconciler, {
          reconcile: (repo) =>
            Effect.sync(() => {
              reconciliations.push(repo.id)
              return {
                fetched: 0,
                inserted: 0,
                updated: 0,
                deleted: 0,
                unchanged: 0,
                competingObservations: [],
              }
            }),
        } satisfies IssueReconcilerShape)
        const lifecycle = Layer.succeed(WorkItemLifecycle, {
          maxDurations: {
            create_worktree: Duration.minutes(5),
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
          implementNow: unused,
          implementCiRepair: unused,
          unfinishedCiRepairWorkItem: unused,
          startCiRepair: unused,
          considerAutomaticCiRepair: () => Effect.succeed(null),
          considerSpecValidation: () => Effect.void,
          authorizeAsCiRepair: unused,
          implementWith: unused,
          updateWorkItemExecutionProfile: unused,
          implementLocally: unused,
          implementRemotely: unused,
          remoteExecutionProblem: unused,
          remoteUsage: unused,
          remoteStatistics: unused,
          implementAllWithAutoMerge: unused,
          queue: unused,
          recoverOrphanedStepRuns: Effect.succeed(0),
          interruptRunningStepRunsFromPriorWorker: Effect.succeed(0),
          runStep: () => Effect.succeed({ _tag: "noop" as const }),
          wakePostponedStep: () => Effect.succeed({ _tag: "stale" as const }),
          wakeProviderRecovery: () =>
            Effect.succeed({ _tag: "stale" as const }),
          retry: unused,
          resume: unused,
          pause: unused,
          interrupt: unused,
          start: unused,
          abandon: unused,
          reset: unused,
          getWorkItem: unused,
          listWorkItemsForIssue: unused,
          listWorkItemsForRepository: () => Effect.succeed([]),
          listCompletedWorkItems: () =>
            Effect.succeed({ items: [], page: 1, pageSize: 20, totalCount: 0 }),
          ownsSessionId: () => Effect.succeed(false),
          findWorkItemBySessionId: unused,
          countCommittedPullRequests: () => Effect.succeed(0),
          timingHistory: emptyTimingHistory,
          continueAfterHumanPrOutcome: unused,
          stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
          releaseWaitingForBlockers: () => Effect.succeed(0),
          releaseWaitingForCiRepair: () => Effect.succeed(0),
          completeParkedAttentionWhenIssueNoLongerRelevant: () =>
            Effect.succeed(0),
        })

        yield* Effect.gen(function* () {
          const db = yield* DbService
          const service = yield* QueueService
          const added = yield* db.addRepository({
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: true,
          })
          const manualId = yield* service.enqueue(
            ISSUE_REFRESH_QUEUE,
            {
              _tag: "refresh-repository",
              repositoryId: RepositoryId.make(added.id),
            },
            { retryLimit: JOB_RECOVERY_RETRY_LIMIT },
          )

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* startJobWorker({
                idlePollInterval: Duration.zero,
                samplePollingDelay: Effect.succeed(Duration.seconds(120)),
              })
              while (!reconciliations.includes(added.id)) {
                yield* realSleep(5)
              }
              // Allow the worker to drain high-priority work.
              yield* realSleep(50)
            }),
          )

          expect(
            reconciliations.filter((id) => id === added.id).length,
          ).toBeGreaterThanOrEqual(1)
          // Manual job identity was accepted before auto-heal; after drain it is gone.
          const remaining = yield* service.rawClaim(ISSUE_REFRESH_QUEUE)
          expect(Option.isNone(remaining)).toBe(true)
          // The schedule exists and auto-heal is finalized.
          const schedules = yield* service.listKeyed(ISSUE_POLL_QUEUE)
          expect(schedules.map((entry) => entry.key)).toEqual([added.id])
          const autoHeal = yield* service.listKeyed(ISSUE_REFRESH_QUEUE)
          expect(
            autoHeal.filter((entry) => entry.key === POLLING_AUTO_HEAL_KEY),
          ).toHaveLength(0)
          void manualId
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              defaultGithubLayer,
              database,
              queue,
              reconciler,
              keymaxxerLayer(),
              lifecycle,
            ),
          ),
          Effect.orDie,
        )
      }),
  )
})
