import { Clock, Effect, Result } from "effect"
import {
  DbService,
  type RepositoryId,
  RepositoryNotFoundError,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import type { GitHubOperationOrigin } from "@ready-for-agent/github-service"
import { observeRepositoryCiGate } from "@ready-for-agent/graphql-api"
import { IssueReconciler } from "@ready-for-agent/issue-reconciler"
import {
  WorkItemLifecycle,
  forgeObservation,
  syncNeedsHumanMergeHandoffs,
} from "@ready-for-agent/work-item-lifecycle"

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

export const refreshRepository = Effect.fn("refreshRepository")(function* ({
  repositoryId,
  githubOperationOrigin,
}: {
  readonly repositoryId: RepositoryId
  readonly githubOperationOrigin: GitHubOperationOrigin
}) {
  const db = yield* DbService
  const repositories = yield* db.listRepositories
  const repository = repositories.find(({ id }) => id === repositoryId)

  if (repository === undefined) {
    return yield* new RepositoryNotFoundError({ repositoryId })
  }

  const result = yield* Effect.result(
    refreshLoadedRepository({
      repository,
      githubOperationOrigin,
    }),
  )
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
  }: {
    readonly repository: RepositoryRecord
    readonly githubOperationOrigin: GitHubOperationOrigin
  }) {
    const db = yield* DbService
    const reconciler = yield* IssueReconciler
    const lifecycle = yield* WorkItemLifecycle

    const issueResult = yield* Effect.result(
      Effect.gen(function* () {
        const summary = yield* reconciler.reconcile(repository, {
          githubOperation: { origin: githubOperationOrigin },
        })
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
        return summary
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
    return issueResult.success
  },
)
