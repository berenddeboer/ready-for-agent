import {
  Cache,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
} from "effect"
import { identity } from "effect/Function"
import { ChildProcessSpawner } from "effect/process"
import { DbService } from "@ready-for-agent/db-service"
import {
  GITHUB_HOST,
  type GitHubIssueDiscoveryOptions,
  type GitHubOperationOptions,
  type GitHubRepository,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceError,
  type GitHubServiceShape,
  type GitHubThrottledError,
  githubCliLoginError,
  githubCliLoginRemedy,
  isGitHubThrottledError,
  makeGitHubServiceFromToken,
  makeWorkflowRunPageCache,
  resolveGitHubCliToken,
} from "@ready-for-agent/github-service"
import {
  GitHubCredentialRecovery,
  recordGitHubAuthentication,
} from "./github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  type GitHubOperationOrigin,
} from "./github-operation-coordinator.js"

/** How long to use a token before asking `gh` for it again. */
const TOKEN_REUSE = Duration.minutes(1)
/** Unit key for the process-wide GitHub CLI token cache. */
const TOKEN_CACHE_KEY = true as const

const ciRepairUnavailable = Effect.fail(
  new GitHubRequestError({
    message: "GitHub failed-job retry is unavailable on this connection.",
  }),
)

const isUnauthorizedRequest = (error: GitHubServiceError): boolean =>
  error._tag === "GitHubRequestError" && error.statusCode === 401

const shouldRefreshCachedToken = (error: GitHubServiceError): boolean =>
  isUnauthorizedRequest(error) ||
  error._tag === "GitHubRepositoryUnavailableError"

/**
 * Identity is scoped to a Repository credential path, rather than to the
 * process-wide ambient token cache. This prevents similarly timed
 * reconciliation of different Repositories from accidentally sharing an
 * Operator Forge User result.
 */
const repositoryKey = (repository: {
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
}): string =>
  [
    repository.forge.toLowerCase(),
    repository.forgeHost.toLowerCase(),
    repository.projectPath.toLowerCase(),
  ].join("\0")

export const ambientGitHubLayer = (options: {
  readonly workspaceRoot: string
  readonly resolveToken?: () => Promise<string>
  readonly makeService?: (
    token: string,
    observeThrottle: (throttle: GitHubThrottledError) => void,
  ) => GitHubServiceShape
}): Layer.Layer<
  GitHubService,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | GitHubOperationCoordinator
  | GitHubCredentialRecovery
  | DbService
> =>
  Layer.effect(
    GitHubService,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const coordinator = yield* GitHubOperationCoordinator
      const recovery = yield* GitHubCredentialRecovery
      const db = yield* DbService
      const layerScope = yield* Effect.scope
      const clock = yield* Clock.Clock
      // Each operation builds its own service, so the pages must outlive them.
      const workflowRunPages = makeWorkflowRunPageCache()
      const makeService =
        options.makeService ??
        ((
          token: string,
          observeThrottle: (throttle: GitHubThrottledError) => void,
        ) =>
          makeGitHubServiceFromToken(
            token,
            undefined,
            undefined,
            observeThrottle,
            () => clock.currentTimeMillisUnsafe(),
            workflowRunPages,
          ))

      const injectedResolveToken = options.resolveToken
      const resolveToken = Effect.fn("AmbientGitHub.resolveToken")(() =>
        injectedResolveToken === undefined
          ? resolveGitHubCliToken(GITHUB_HOST, {
              cwd: options.workspaceRoot,
            }).pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                spawner,
              ),
            )
          : Effect.tryPromise({
              try: injectedResolveToken,
              catch: (cause) =>
                githubCliLoginError(
                  `The GitHub CLI has no login for ${GITHUB_HOST}. ${githubCliLoginRemedy()}`,
                  cause,
                ),
            }),
      )

      // Ambient authentication has one process-wide credential. A 401 or a
      // repository-unavailable (wrong-account token that still authenticates)
      // means every Repository-scoped identity derived from it is stale, even
      // when a different Repository observed the failure.
      let invalidateAuthenticatedUsers: Effect.Effect<void> = Effect.void

      // Single-flight success cache: concurrent callers share one lookup;
      // failures expire immediately (TTL zero, not reused); success lives for a
      // minute, so `gh auth switch` takes effect, or until a 401 or
      // repository-unavailable invalidate. Cache.get is forked into the
      // layer scope so canceling one requester cannot abort a shared in-flight
      // lookup for joiners. The join stays interruptible: Effect 4 closes a
      // ManagedRuntime's fiber scope before this layer scope, and the GitHub
      // permit is uninterruptible, so an uninterruptible join would deadlock
      // shutdown on the scope-owned lookup. Nested consumers must build this
      // layer with Layer.buildWithScope (not a short-lived Effect.provide) so
      // that scope stays open.
      let latestToken: string | undefined
      const tokenCache = yield* Cache.makeWith(
        (_key: typeof TOKEN_CACHE_KEY) =>
          resolveToken().pipe(
            Effect.tap((token) => {
              const replaced =
                latestToken !== undefined && latestToken !== token
              latestToken = token
              return replaced ? invalidateAuthenticatedUsers : Effect.void
            }),
          ),
        {
          capacity: 1,
          timeToLive: (exit) =>
            Exit.isSuccess(exit) ? TOKEN_REUSE : Duration.zero,
        },
      )

      const acquireToken = Effect.fn("AmbientGitHub.acquireToken")(
        function* () {
          const fiber = yield* Cache.get(tokenCache, TOKEN_CACHE_KEY).pipe(
            Effect.forkIn(layerScope),
          )
          return yield* Fiber.join(fiber).pipe(Effect.interruptible)
        },
      )

      const coordinated = <A>(
        origin: GitHubOperationOrigin,
        operation: Effect.Effect<A, GitHubServiceError>,
        refreshDeadlineMs?: number,
      ) =>
        coordinator.execute({
          origin,
          operation: operation.pipe(
            Effect.catchIf(isGitHubThrottledError, (throttle) =>
              Effect.fail(coordinator.reportThrottle(throttle)),
            ),
            recordGitHubAuthentication(db),
            // A refresh deadline covers everything holding the permit,
            // including an authentication write waiting on SQLite.
            refreshDeadlineMs !== undefined ? Effect.interruptible : identity,
          ),
        })

      const reportAuthenticationFailure = (repository: GitHubRepository) =>
        recovery.reportFailure(
          coordinated(
            "polling",
            Effect.gen(function* () {
              // Bypass both caches: a probe must check the current CLI token
              // with GitHub even if a previously cached login exists.
              const token = yield* resolveToken().pipe(Effect.interruptible)
              yield* Cache.invalidate(tokenCache, TOKEN_CACHE_KEY)
              yield* invalidateAuthenticatedUsers
              yield* makeService(
                token,
                coordinator.reportThrottle,
              ).getAuthenticatedUserLogin(repository, { origin: "polling" })
            }),
          ),
        )

      const run = Effect.fn("AmbientGitHub.runAuthenticated")(function* <A>(
        repository: GitHubRepository,
        operation: (
          service: GitHubServiceShape,
        ) => Effect.Effect<A, GitHubServiceError>,
      ) {
        const token = yield* acquireToken().pipe(
          Effect.tapError(() => reportAuthenticationFailure(repository)),
        )
        const first = yield* Effect.result(
          operation(makeService(token, coordinator.reportThrottle)),
        )
        if (
          first._tag !== "Failure" ||
          !shouldRefreshCachedToken(first.failure)
        ) {
          return yield* Effect.fromResult(first)
        }

        // Only drop the cache entry if it still holds the token that failed —
        // concurrent refresh triggers share one lookup instead of stomping a
        // newer token.
        yield* invalidateAuthenticatedUsers
        yield* Cache.invalidateWhen(
          tokenCache,
          TOKEN_CACHE_KEY,
          (cached) => cached === token,
        )
        const refreshed = yield* acquireToken().pipe(
          Effect.tapError(() => reportAuthenticationFailure(repository)),
        )
        // A wrong-account token is not expired. Retry the operation only when
        // `gh auth token` actually returned a different credential; a genuine
        // missing repository keeps the original failure.
        if (
          first.failure._tag === "GitHubRepositoryUnavailableError" &&
          refreshed === token
        ) {
          return yield* Effect.fromResult(first)
        }
        return yield* operation(
          makeService(refreshed, coordinator.reportThrottle),
        ).pipe(
          Effect.tapError((error) =>
            isUnauthorizedRequest(error)
              ? reportAuthenticationFailure(repository)
              : Effect.void,
          ),
        )
      })

      const authenticated = <A>(
        origin: GitHubOperationOrigin,
        repository: Parameters<
          GitHubServiceShape["getAuthenticatedUserLogin"]
        >[0],
        operation: (
          service: GitHubServiceShape,
        ) => Effect.Effect<A, GitHubServiceError>,
      ): Effect.Effect<A, GitHubServiceError> =>
        coordinated(origin, run(repository, operation))

      const authenticatedUserLookupsByCacheKey = new Map<
        string,
        {
          readonly repository: Parameters<
            GitHubServiceShape["getAuthenticatedUserLogin"]
          >[0]
          readonly origin: GitHubOperationOrigin
        }
      >()
      const authenticatedUserCache = yield* Cache.makeWith(
        (key: string) => {
          const lookup = authenticatedUserLookupsByCacheKey.get(key)
          if (lookup === undefined) {
            return Effect.fail(
              new GitHubRequestError({
                message: "Missing Repository identity cache key",
              }),
            )
          }
          return authenticated(lookup.origin, lookup.repository, (service) =>
            service.getAuthenticatedUserLogin(lookup.repository, {
              origin: lookup.origin,
            }),
          )
        },
        {
          capacity: 256,
          timeToLive: (exit) =>
            Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
        },
      )

      invalidateAuthenticatedUsers = Cache.invalidateAll(authenticatedUserCache)

      const getAuthenticatedUserLogin = Effect.fn(
        "AmbientGitHub.getAuthenticatedUserLogin",
      )(function* (
        repository: Parameters<
          GitHubServiceShape["getAuthenticatedUserLogin"]
        >[0],
        operationOptions?: GitHubOperationOptions,
      ) {
        const key = repositoryKey(repository)
        authenticatedUserLookupsByCacheKey.set(key, {
          repository,
          origin: operationOptions?.origin ?? "polling",
        })
        const cached = yield* Cache.getSuccess(authenticatedUserCache, key)
        if (Option.isSome(cached)) return cached.value

        // Cache owns the lookup for the application scope, so a canceled
        // caller cannot tear down a concurrent reconciliation's identity work.
        // The join is interruptible for the same shutdown reason as token
        // acquisition above.
        const lookup = yield* Cache.get(authenticatedUserCache, key).pipe(
          Effect.forkIn(layerScope),
        )
        return yield* Fiber.join(lookup).pipe(Effect.interruptible)
      })

      const service = {
        countOpenNonDraftPullRequests: Effect.fn(
          "AmbientGitHub.countOpenNonDraftPullRequests",
        )((repository, options) =>
          coordinated(
            "background",
            run(repository, (service) =>
              service.countOpenNonDraftPullRequests(repository),
            ),
            options?.refreshDeadlineMs,
          ),
        ),
        getAuthenticatedUserLogin,
        getOpenPullRequestNumber: Effect.fn(
          "AmbientGitHub.getOpenPullRequestNumber",
        )((repository, headRefName) =>
          authenticated("lifecycle", repository, (service) =>
            service.getOpenPullRequestNumber(repository, headRefName),
          ),
        ),
        findOpenPullRequestNumber: Effect.fn(
          "AmbientGitHub.findOpenPullRequestNumber",
        )((repository, headRefName) =>
          authenticated("lifecycle", repository, (service) =>
            service.findOpenPullRequestNumber(repository, headRefName),
          ),
        ),
        closeOpenPullRequestsAndDeleteBranch: Effect.fn(
          "AmbientGitHub.closeOpenPullRequestsAndDeleteBranch",
        )((repository, headRefName) =>
          authenticated("operator", repository, (service) =>
            service.closeOpenPullRequestsAndDeleteBranch(
              repository,
              headRefName,
            ),
          ),
        ),
        createDraftPullRequest: Effect.fn(
          "AmbientGitHub.createDraftPullRequest",
        )((repository, input) =>
          authenticated("lifecycle", repository, (service) =>
            service.createDraftPullRequest(repository, input),
          ),
        ),
        updateOpenDraftPullRequestCopy: Effect.fn(
          "AmbientGitHub.updateOpenDraftPullRequestCopy",
        )((repository, headRefName, input) =>
          authenticated("lifecycle", repository, (service) =>
            service.updateOpenDraftPullRequestCopy(
              repository,
              headRefName,
              input,
            ),
          ),
        ),
        getPullRequestCheckStatus: Effect.fn(
          "AmbientGitHub.getPullRequestCheckStatus",
        )((repository, headRefName, pullRequestNumber) =>
          authenticated("lifecycle", repository, (service) =>
            service.getPullRequestCheckStatus(
              repository,
              headRefName,
              pullRequestNumber,
            ),
          ),
        ),
        getPrStatusCheckDiagnostics: Effect.fn(
          "AmbientGitHub.getPrStatusCheckDiagnostics",
        )((repository, checks, requestOptions) =>
          authenticated("lifecycle", repository, (service) =>
            service.getPrStatusCheckDiagnostics(
              repository,
              checks,
              requestOptions,
            ),
          ),
        ),
        observeAutomatedReviewEvidence: Effect.fn(
          "AmbientGitHub.observeAutomatedReviewEvidence",
        )((repository, headRefName, checks) =>
          authenticated("lifecycle", repository, (service) =>
            service.observeAutomatedReviewEvidence(
              repository,
              headRefName,
              checks,
            ),
          ),
        ),
        readAutomatedReviewFeedback: (repository, request) =>
          authenticated(
            "lifecycle",
            repository,
            (service) =>
              service.readAutomatedReviewFeedback?.(repository, request) ??
              Effect.fail(
                new GitHubRequestError({
                  message:
                    "Automated review feedback is unavailable on this connection.",
                }),
              ),
          ),
        getPullRequestLifecycleStatus: Effect.fn(
          "AmbientGitHub.getPullRequestLifecycleStatus",
        )((repository, headRefName, pullRequestNumber) =>
          authenticated("lifecycle", repository, (service) =>
            service.getPullRequestLifecycleStatus(
              repository,
              headRefName,
              pullRequestNumber,
            ),
          ),
        ),
        markPullRequestReadyForReview: Effect.fn(
          "AmbientGitHub.markPullRequestReadyForReview",
        )((repository, headRefName, pullRequestNumber) =>
          authenticated("lifecycle", repository, (service) =>
            service.markPullRequestReadyForReview(
              repository,
              headRefName,
              pullRequestNumber,
            ),
          ),
        ),
        mergePullRequest: Effect.fn("AmbientGitHub.mergePullRequest")(
          (repository, headRefName, options) =>
            authenticated("lifecycle", repository, (service) =>
              service.mergePullRequest(repository, headRefName, options),
            ),
        ),
        rerunWorkflowRun: Effect.fn("AmbientGitHub.rerunWorkflowRun")(
          (repository, workflowRunId) =>
            authenticated("lifecycle", repository, (service) =>
              service.rerunWorkflowRun(repository, workflowRunId),
            ),
        ),
        uploadUserAttachment: Effect.fn("AmbientGitHub.uploadUserAttachment")(
          (repository, input) =>
            authenticated("lifecycle", repository, (service) =>
              service.uploadUserAttachment(repository, input),
            ),
        ),
        ensureIssueCompletedWithSummary: Effect.fn(
          "AmbientGitHub.ensureIssueCompletedWithSummary",
        )((repository, issueNumber, workItemId, summaryMarkdown) =>
          authenticated("lifecycle", repository, (service) =>
            service.ensureIssueCompletedWithSummary(
              repository,
              issueNumber,
              workItemId,
              summaryMarkdown,
            ),
          ),
        ),
        ensureIssueComment: (repository, issueNumber, marker, markdown) =>
          authenticated(
            "lifecycle",
            repository,
            (service) =>
              service.ensureIssueComment?.(
                repository,
                issueNumber,
                marker,
                markdown,
              ) ??
              Effect.fail(
                new GitHubRequestError({
                  message: "GitHub Issue comment publication is not configured",
                }),
              ),
          ),
        advanceTodoIssueToInProgress: (repository, issueNumber) =>
          authenticated(
            "lifecycle",
            repository,
            (service) =>
              service.advanceTodoIssueToInProgress?.(repository, issueNumber) ??
              Effect.fail(
                new GitHubRequestError({
                  message: "GitHub issue status updates are not configured",
                }),
              ),
          ),
        closePassingSpec: Effect.fn("AmbientGitHub.closePassingSpec")(
          (repository, issueNumber, verdictId, summary, guard) =>
            authenticated(
              "lifecycle",
              repository,
              (service) =>
                service.closePassingSpec?.(
                  repository,
                  issueNumber,
                  verdictId,
                  summary,
                  guard,
                ) ??
                Effect.fail(
                  new GitHubRequestError({
                    message:
                      "GitHub Spec close-out is unavailable on this connection.",
                  }),
                ),
            ),
        ),
        listReadyIssues: Effect.fn("AmbientGitHub.listReadyIssues")(
          (repository, operationOptions?: GitHubIssueDiscoveryOptions) =>
            authenticated(
              operationOptions?.origin ?? "polling",
              repository,
              (service) =>
                service.listReadyIssues(repository, operationOptions),
            ),
        ),
        observeSpecs: Effect.fn("AmbientGitHub.observeSpecs")(
          (repository, operationOptions?: GitHubOperationOptions) =>
            authenticated(
              operationOptions?.origin ?? "polling",
              repository,
              (service) => service.observeSpecs(repository, operationOptions),
            ),
        ),
        readSpecBaseline: Effect.fn("AmbientGitHub.readSpecBaseline")(
          (repository, issueNumber, options) =>
            authenticated("lifecycle", repository, (service) =>
              service.readSpecBaseline(repository, issueNumber, options),
            ),
        ),
        publishSpecFollowUps: (repository, input) =>
          authenticated("lifecycle", repository, (service) =>
            service.publishSpecFollowUps(repository, input),
          ),
        readSpecConversation: (repository, issue) =>
          authenticated(
            "lifecycle",
            repository,
            (service) =>
              service.readSpecConversation?.(repository, issue) ??
              Effect.fail(
                new GitHubRequestError({
                  message: "Issue conversation is unavailable",
                }),
              ),
          ),
        readSpecReopenEventId: (repository, issueNumber) =>
          authenticated(
            "lifecycle",
            repository,
            (service) =>
              service.readSpecReopenEventId?.(repository, issueNumber) ??
              Effect.fail(
                new GitHubRequestError({
                  message:
                    "GitHub Spec reopening history is unavailable on this connection.",
                }),
              ),
          ),
        listCiGateCatalog: Effect.fn("AmbientGitHub.listCiGateCatalog")(
          (repository, operationOptions?: GitHubOperationOptions) =>
            authenticated(
              operationOptions?.origin ?? "operator",
              repository,
              (service) =>
                service.listCiGateCatalog(repository, operationOptions),
            ),
        ),
        observeCiGate: Effect.fn("AmbientGitHub.observeCiGate")(
          (repository, input, operationOptions?: GitHubOperationOptions) =>
            authenticated(
              operationOptions?.origin ?? "polling",
              repository,
              (service) =>
                service.observeCiGate(repository, input, operationOptions),
            ),
        ),
      } satisfies GitHubServiceShape
      return Object.assign(service, {
        readCiRepairRun: Effect.fn("AmbientGitHub.readCiRepairRun")(
          (repository: GitHubRepository, runId: number, attempt: number) =>
            authenticated(
              "lifecycle",
              repository,
              (live) =>
                live.readCiRepairRun?.(repository, runId, attempt) ??
                ciRepairUnavailable,
            ),
        ),
        rerunFailedJobs: Effect.fn("AmbientGitHub.rerunFailedJobs")(
          (repository: GitHubRepository, runId: number) =>
            authenticated(
              "lifecycle",
              repository,
              (live) =>
                live.rerunFailedJobs?.(repository, runId) ??
                ciRepairUnavailable,
            ),
        ),
      })
    }),
  )
