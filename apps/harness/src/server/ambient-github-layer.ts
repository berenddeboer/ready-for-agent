import { createHash } from "node:crypto"
import { Cache, Duration, Effect, Exit, Fiber, Layer, Option } from "effect"
import { identity } from "effect/Function"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { DbService } from "@ready-for-agent/db-service"
import { extractErrorCode } from "@ready-for-agent/forge-contract"
import {
  GITHUB_CLI_AUTHENTICATION_ERROR_MESSAGE,
  type GitHubOperationOptions,
  type GitHubRepository,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceError,
  type GitHubServiceShape,
  type GitHubThrottledError,
  isGitHubThrottledError,
  makeGitHubServiceFromToken,
} from "@ready-for-agent/github-service"
import {
  GitHubCredentialRecovery,
  recordGitHubAuthentication,
} from "./github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  type GitHubOperationOrigin,
} from "./github-operation-coordinator.js"

/** Unit key for the process-wide ambient GitHub CLI token cache. */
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

const authenticationError = (cause: unknown) => {
  const code = extractErrorCode(cause)
  return new GitHubRequestError({
    message: GITHUB_CLI_AUTHENTICATION_ERROR_MESSAGE,
    cause,
    ...(code !== undefined ? { code } : {}),
  })
}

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
          ))

      const resolveGhToken = Effect.fn("AmbientGitHub.resolveGhToken")(
        function* () {
          const output = yield* spawner
            .string(
              ChildProcess.make("gh", ["auth", "token"], {
                cwd: options.workspaceRoot,
                stdin: "ignore",
                stderr: "inherit",
              }),
            )
            .pipe(Effect.timeout(Duration.seconds(60)))
          const token = output.trim()
          if (token === "") {
            return yield* authenticationError(
              "GitHub CLI did not return an authentication token",
            )
          }
          return token
        },
        Effect.mapError(authenticationError),
      )

      const injectedResolveToken = options.resolveToken
      const resolveToken =
        injectedResolveToken === undefined
          ? resolveGhToken
          : Effect.fn("AmbientGitHub.resolveInjectedToken")(function* () {
              return yield* Effect.tryPromise({
                try: injectedResolveToken,
                catch: authenticationError,
              })
            })

      // Single-flight success cache: concurrent callers share one lookup;
      // failures expire immediately (TTL zero, not reused); success lives until
      // a 401 or repository-unavailable invalidate. Cache.get is forked into the
      // layer scope so canceling one requester cannot abort a shared in-flight
      // lookup for joiners. The join stays interruptible: Effect 4 closes a
      // ManagedRuntime's fiber scope before this layer scope, and the GitHub
      // permit is uninterruptible, so an uninterruptible join would deadlock
      // shutdown on the scope-owned lookup. Nested consumers must build this
      // layer with Layer.buildWithScope (not a short-lived Effect.provide) so
      // that scope stays open.
      // Compare across failed reacquisitions without retaining an evicted secret.
      let countGeneration = 0
      let lastIdentity: string | undefined
      const observeToken = (token: string) => {
        const identity = createHash("sha256").update(token).digest("hex")
        if (lastIdentity !== undefined && identity !== lastIdentity)
          countGeneration++
        lastIdentity = identity
      }
      const tokenCache = yield* Cache.makeWith(
        (_key: typeof TOKEN_CACHE_KEY) =>
          resolveToken().pipe(
            Effect.tap((token) => Effect.sync(() => observeToken(token))),
          ),
        {
          capacity: 1,
          timeToLive: (exit) =>
            Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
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

      // Ambient authentication has one process-wide credential. A 401 or a
      // repository-unavailable (wrong-account token that still authenticates)
      // means every Repository-scoped identity derived from it is stale, even
      // when a different Repository observed the failure.
      let invalidateAuthenticatedUsers: Effect.Effect<void> = Effect.void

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
            recordGitHubAuthentication(db, "ambient"),
            // A refresh deadline covers everything holding the permit,
            // including an authentication write waiting on SQLite.
            refreshDeadlineMs !== undefined ? Effect.interruptible : identity,
          ),
        })

      const reportAuthenticationFailure = (repository: GitHubRepository) =>
        recovery.reportFailure({
          account: null,
          probe: coordinated(
            "polling",
            Effect.gen(function* () {
              // Bypass both caches: a probe must check the current CLI token
              // with GitHub even if a previously cached login exists.
              const token = yield* resolveToken().pipe(Effect.interruptible)
              // A changed CLI token retires the previous identity even if
              // GitHub rejects or throttles the probe.
              observeToken(token)
              yield* Cache.invalidate(tokenCache, TOKEN_CACHE_KEY)
              yield* invalidateAuthenticatedUsers
              yield* makeService(
                token,
                coordinator.reportThrottle,
              ).getAuthenticatedUserLogin(repository, { origin: "polling" })
            }),
          ),
        })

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
              authenticationError("Missing Repository identity cache key"),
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

      // Share only in-flight work. The API owns the 90-second success cache;
      // an authoritative read after completion must still go to GitHub.
      type PendingCount = {
        fiber: Fiber.Fiber<number, GitHubServiceError>
        waiters: number
      }
      const pendingCounts = new Map<string, PendingCount>()
      const countOpenNonDraftPullRequests = Effect.fn(
        "AmbientGitHub.countOpenNonDraftPullRequests",
      )(function* (repository: GitHubRepository) {
        const key = repositoryKey(repository)
        return yield* Effect.acquireUseRelease(
          Effect.gen(function* () {
            const pending = pendingCounts.get(key)
            if (pending) {
              pending.waiters++
              return pending
            }
            const fiber = yield* authenticated(
              "background",
              repository,
              (service) => service.countOpenNonDraftPullRequests(repository),
            ).pipe(Effect.forkIn(layerScope))
            const request = { fiber, waiters: 1 }
            pendingCounts.set(key, request)
            fiber.addObserver(() => {
              if (pendingCounts.get(key) === request) pendingCounts.delete(key)
            })
            return request
          }),
          (request) => Fiber.join(request.fiber).pipe(Effect.interruptible),
          (request) =>
            Effect.suspend(() => {
              if (--request.waiters > 0) return Effect.void
              if (pendingCounts.get(key) === request) pendingCounts.delete(key)
              return Fiber.interrupt(request.fiber)
            }),
        )
      })

      const service = {
        countOpenNonDraftPullRequests: (repository, options) =>
          options !== undefined
            ? coordinated(
                "background",
                run(repository, (service) =>
                  service.countOpenNonDraftPullRequests(repository),
                ),
                options.refreshDeadlineMs,
              )
            : countOpenNonDraftPullRequests(repository),
        resetPullRequestCount: (repository: GitHubRepository) => {
          pendingCounts.delete(repositoryKey(repository))
        },
        pullRequestCountGeneration: () => countGeneration,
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
          (repository, operationOptions?: GitHubOperationOptions) =>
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
