import { Clock, Effect, Result } from "effect"
import {
  DbService,
  type RepositoryId,
  RepositoryNotFoundError,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import type { GitHubOperationOrigin } from "@ready-for-agent/github-service"
import { observeRepositoryCiGate } from "@ready-for-agent/graphql-api"
import {
  IssueReconciler,
  type ReconciliationSummary,
} from "@ready-for-agent/issue-reconciler"
import {
  WorkItemLifecycle,
  type WorkItemRecord,
  forgeObservation,
  syncNeedsHumanMergeHandoffs,
} from "@ready-for-agent/work-item-lifecycle"
import type { IssueDiscoveryCadence } from "./issue-discovery-cadence.js"

const countTimeoutMs = 10_000

const refreshPullRequestCount = Effect.fn("refreshPullRequestCount")(function* (
  repository: RepositoryRecord,
) {
  if (repository.forge === "azure-devops") return
  const db = yield* DbService
  const attempt = yield* db.beginPullRequestCount(repository)
  if (!attempt) return

  const forge = yield* forgeObservation(repository)
  // Nearby Issue polls must not shorten a healthy lookup's budget (ADR 0088).
  const refreshDeadlineMs = (yield* Clock.currentTimeMillis) + countTimeoutMs
  const count = yield* forge
    .countOpenNonDraftPullRequests(repository, { refreshDeadlineMs })
    .pipe(Effect.timeout(countTimeoutMs))
  yield* db.savePullRequestCount(attempt, count)
})

/** Parked on the operator, so a later Issue discovery holds nothing up. */
const isParked = Effect.fn("isParked")(function* (workItem: WorkItemRecord) {
  if (workItem.waitingForBlockers || workItem.waitingForCiRepair) return false
  if (
    workItem.paused ||
    workItem.state === "needs_human" ||
    workItem.state === "failed"
  ) {
    return true
  }
  const latestStatus = workItem.stepRuns.at(-1)?.status
  if (latestStatus !== "failed" && latestStatus !== "interrupted") return false
  // Waiting for Provider also ends in a failed step, but restarts by itself.
  const db = yield* DbService
  const recovery = yield* db.getProviderRecoveryEpisode(workItem.id)
  return recovery?.status !== "scheduled"
})

/** Work and notifications that depend on current Issues. */
const needsCurrentIssues = Effect.fn("needsCurrentIssues")(function* (
  repositoryId: RepositoryId,
) {
  const db = yield* DbService
  if (yield* db.notifiesAboutAvailableWork(repositoryId)) return true
  const lifecycle = yield* WorkItemLifecycle
  const workItems = yield* lifecycle.listWorkItemsForRepository(
    repositoryId,
    "unfinished",
  )
  for (const workItem of workItems) {
    if (!(yield* isParked(workItem))) return true
  }
  return false
})

export const refreshRepository = Effect.fn("refreshRepository")(function* ({
  repositoryId,
  githubOperationOrigin,
  cadence,
}: {
  readonly repositoryId: RepositoryId
  readonly githubOperationOrigin: GitHubOperationOrigin
  /** Omitted means every refresh discovers Issues. */
  readonly cadence?: IssueDiscoveryCadence
}) {
  const db = yield* DbService
  const repositories = yield* db.listRepositories
  const repository = repositories.find(({ id }) => id === repositoryId)

  if (repository === undefined) {
    return yield* new RepositoryNotFoundError({ repositoryId })
  }

  const scheduled = githubOperationOrigin === "polling"
  const plan =
    cadence === undefined || !scheduled
      ? "normal"
      : yield* cadence.plan(
          repository,
          needsCurrentIssues(repositoryId).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not check for active work", {
                repositoryId,
                error,
              }).pipe(Effect.as(true)),
            ),
          ),
        )
  const result = yield* Effect.result(
    refreshLoadedRepository({
      repository,
      githubOperationOrigin,
      discoverIssues: plan !== "skip",
      onReconciled: (summary) => {
        if (cadence === undefined) return Effect.void
        const changed = summary.inserted + summary.updated + summary.deleted > 0
        if (changed) return cadence.recordChanged(repository)
        return plan === "reduced"
          ? cadence.recordUnchanged(repository)
          : Effect.void
      },
    }),
  )
  // Failure backoff and provider deadlines decide when to try everything again.
  if (scheduled && Result.isFailure(result)) {
    yield* cadence?.recordFailure(repositoryId) ?? Effect.void
  }
  if (plan === "skip") return yield* Effect.fromResult(result)
  // The polling worker owns this child until it settles or the worker
  // stops. It can finalize this job and claim the next one immediately.
  yield* refreshPullRequestCount(repository).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not refresh open PR count", {
        repositoryId: repository.id,
        cause,
      }),
    ),
    Effect.forkChild({ startImmediately: true }),
  )
  return yield* Effect.fromResult(result)
})

export const refreshLoadedRepository = Effect.fn("refreshLoadedRepository")(
  function* ({
    repository,
    githubOperationOrigin,
    discoverIssues = true,
    onReconciled = () => Effect.void,
  }: {
    readonly repository: RepositoryRecord
    readonly githubOperationOrigin: GitHubOperationOrigin
    /** False leaves only merge handoffs and the CI Gate. */
    readonly discoverIssues?: boolean
    /** Runs before pages are told to read the new Issues. */
    readonly onReconciled?: (
      summary: ReconciliationSummary,
    ) => Effect.Effect<void>
  }) {
    const db = yield* DbService
    const reconciler = yield* IssueReconciler
    const lifecycle = yield* WorkItemLifecycle

    const issueResult = yield* Effect.result(
      Effect.gen(function* () {
        if (!discoverIssues) {
          yield* syncNeedsHumanMergeHandoffs(repository.id)
          return
        }
        const summary = yield* reconciler.reconcile(repository, {
          githubOperation: { origin: githubOperationOrigin },
        })
        yield* onReconciled(summary)
        for (const observation of summary.linearSpecObservations ?? []) {
          yield* lifecycle.considerSpecValidation(repository, {
            ...observation,
            tracker: "linear",
          })
        }
        for (const observation of summary.githubSpecObservations ?? []) {
          yield* lifecycle.considerSpecValidation(repository, {
            ...observation,
            tracker: "github",
          })
        }
        yield* lifecycle.stopForCompetingIssueClosingPullRequests(
          repository.id,
          summary.competingObservations,
        )
        yield* syncNeedsHumanMergeHandoffs(repository.id)
        yield* lifecycle.completeParkedAttentionWhenIssueNoLongerRelevant(
          repository.id,
        )
        // Issue store is current: lift or fail Waiting for blockers Work Items.
        // Lifecycle owns Work Item mutations; reconciler only updates Issues.
        yield* lifecycle.releaseWaitingForBlockers(repository.id)
        yield* db.notifyIssuesChanged(repository.id)
      }),
    )
    const ciResult = yield* Effect.result(
      observeRepositoryCiGate({
        repository,
        origin: githubOperationOrigin,
      }),
    )
    if (Result.isFailure(ciResult)) {
      yield* Effect.logWarning(
        "CI Gate observation failed during Repository refresh",
        {
          repositoryId: repository.id,
          error: ciResult.failure,
        },
      )
    }
    if (Result.isFailure(issueResult)) {
      return yield* Effect.fail(issueResult.failure)
    }
    if (Result.isFailure(ciResult)) {
      return yield* Effect.fail(ciResult.failure)
    }
  },
)
