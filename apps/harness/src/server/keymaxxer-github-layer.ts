import {
  Cache,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
} from "effect"
import { identity } from "effect/Function"
import { DbService } from "@ready-for-agent/db-service"
import {
  PublishedSpecFollowUps,
  SpecBaselineResult,
  SpecCloseResult,
  SpecConversation,
} from "@ready-for-agent/forge-contract"
import {
  GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
  GITHUB_HELPER_PERMISSION_EXIT_CODE,
  GITHUB_HELPER_THROTTLED_EXIT_CODE,
  GITHUB_HELPER_TLS_TRUST_EXIT_CODE,
  GitHubCiRepairRun,
  type GitHubHelperOperation,
  type GitHubOperationOptions,
  type GitHubRepository,
  GitHubRepositoryUnavailableError,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceError,
  type GitHubServiceShape,
  GitHubSpecObservation,
  GitHubThrottledError,
  GitHubTlsTrustError,
  INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE,
  formatGitHubHelperShellCommand,
  formatTlsTrustRemediation,
  isGitHubUserAttachmentUrl,
  parseGitHubHelperControl,
  resolveGitHubHelperChildSpawn,
} from "@ready-for-agent/github-service"
import {
  KeymaxxerService,
  findGitHubToken,
  githubCredentialLabel,
} from "@ready-for-agent/keymaxxer-service"
import {
  type ForgeHelperInvocation,
  SerializedCiGateCatalog,
  SerializedCiGateObservation,
  SerializedMergePullRequestResult,
  SerializedPrStatusCheckDiagnostics,
  SerializedPullRequestCheckStatus,
  SerializedPullRequestLifecycleStatus,
  encodeArgument,
  makeRequestError,
  parseSerializedIssues,
  prepareForgeHelper,
} from "./forge-helper-schemas.js"
import {
  GitHubCredentialRecovery,
  recordGitHubAuthentication,
} from "./github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  type GitHubOperationOrigin,
} from "./github-operation-coordinator.js"

/** Cache namespace for one Repository's Keymaxxer credential path. */
const authenticatedUserCacheKey = (repository: GitHubRepository): string =>
  [
    repository.forge.toLowerCase(),
    repository.forgeHost.toLowerCase(),
    repository.projectPath.toLowerCase(),
  ].join("\0")

/** GitHub-only helper wire format (no GitLab counterpart). */
const SerializedAutomatedReviewEvidenceObservation = Schema.Union([
  Schema.TaggedStruct("none", {
    reason: Schema.Literals(["green-no-review-evidence"]),
  }),
  Schema.TaggedStruct("positive", {
    kind: Schema.Literals([
      "executed_reviewer_job",
      "review_comment",
      "pull_request_review",
    ]),
    detail: Schema.String,
  }),
  // Must stay aligned with AutomatedReviewEvidenceObservation in github-service
  // (#980 incomplete body-parse). Missing this variant makes live incomplete
  // helper stdout fail decode and fall back to ambiguous Investigate turns.
  Schema.TaggedStruct("incomplete", {
    signature: Schema.Literals([INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE]),
    workflowRunId: Schema.NullOr(
      Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
    ),
    workflowName: Schema.NullOr(Schema.String),
    detail: Schema.String,
  }),
  Schema.TaggedStruct("ambiguous", {
    reason: Schema.String,
  }),
])

/** Must stay aligned with AutomatedReviewFeedback in github-service. */
const SerializedAutomatedReviewFeedback = Schema.Union([
  Schema.TaggedStruct("available", {
    pullRequestNumber: Schema.Int,
    headSha: Schema.String,
    title: Schema.String,
    body: Schema.String,
    entries: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals([
          "pull_request_comment",
          "formal_review",
          "inline_comment",
        ]),
        author: Schema.String,
        commit: Schema.NullOr(Schema.String),
        workflowRunId: Schema.NullOr(Schema.Int),
        updatedAt: Schema.NullOr(Schema.String),
        state: Schema.NullOr(Schema.String),
        path: Schema.NullOr(Schema.String),
        line: Schema.NullOr(Schema.Int),
        body: Schema.String,
      }),
    ),
  }),
  Schema.TaggedStruct("superseded", {}),
  Schema.TaggedStruct("unavailable", { reason: Schema.String }),
])

/**
 * Helper output is an untrusted credential boundary. Do not copy it into
 * request errors: those errors can be returned via GraphQL and logged by the
 * caller. The optional detail parameter preserves the shared parser callback
 * shape while deliberately discarding any helper-supplied text.
 */
const requestError = (
  repository: GitHubRepository,
  operation: string,
  _detail?: string,
) => makeRequestError(GitHubRequestError)(repository, operation)

const permissionError = (
  repository: GitHubRepository,
  operation: string,
  detail?: string,
) =>
  new GitHubRequestError({
    message: requestError(repository, operation, detail).message,
    statusCode: 403,
    retryable: false,
  })

const repositoryUnavailable = (repository: GitHubRepository) =>
  new GitHubRepositoryUnavailableError(repository)

const pullRequestArgs = (branch: string, number?: number) =>
  number === undefined
    ? [encodeArgument(branch)]
    : [encodeArgument(branch), encodeArgument(String(number))]

const parseIssues = parseSerializedIssues(requestError)

/** Decode a positive integer from helper stdout (trimmed). */
const decodePositiveInt = (
  stdout: string,
  repository: GitHubRepository,
  describe: string,
): Effect.Effect<number, GitHubRequestError> => {
  const number = Number(stdout.trim())
  if (!Number.isSafeInteger(number) || number <= 0) {
    return Effect.fail(requestError(repository, describe))
  }
  return Effect.succeed(number)
}

/**
 * Decode a non-negative integer from helper stdout.
 * Empty body on exit 0 must not become `Number("") === 0`.
 */
const decodeNonNegativeInt = (
  stdout: string,
  repository: GitHubRepository,
  describe: string,
): Effect.Effect<number, GitHubRequestError> => {
  const trimmed = stdout.trim()
  if (trimmed === "") {
    return Effect.fail(requestError(repository, describe, "empty stdout"))
  }
  const count = Number(trimmed)
  if (!Number.isSafeInteger(count) || count < 0) {
    return Effect.fail(requestError(repository, describe))
  }
  return Effect.succeed(count)
}

/** Decode a positive integer, or null when stdout is empty / `"null"`. */
const decodeNullableInt = (
  stdout: string,
  repository: GitHubRepository,
  describe: string,
): Effect.Effect<number | null, GitHubRequestError> => {
  const trimmed = stdout.trim()
  if (trimmed === "" || trimmed === "null") {
    return Effect.succeed(null)
  }
  const number = Number(trimmed)
  if (!Number.isSafeInteger(number) || number <= 0) {
    return Effect.fail(requestError(repository, describe))
  }
  return Effect.succeed(number)
}

const decodeVoid = (_stdout: string): Effect.Effect<void, never> => Effect.void

const decodeNonEmptyTrimmed = (
  stdout: string,
  repository: GitHubRepository,
  describe: string,
  emptyDetail: string,
): Effect.Effect<string, GitHubRequestError> => {
  const value = stdout.trim()
  if (value === "") {
    return Effect.fail(requestError(repository, describe, emptyDetail))
  }
  return Effect.succeed(value)
}

const decodeJson =
  <A, I>(
    schema: Schema.Codec<A, I>,
    repository: GitHubRepository,
    describe: string,
  ) =>
  (stdout: string): Effect.Effect<A, GitHubRequestError> =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(stdout).pipe(
      Effect.mapError(() => requestError(repository, describe)),
    )

export const keymaxxerGitHubLayer = (options: {
  readonly workspaceRoot: string
}): Layer.Layer<
  GitHubService,
  never,
  | KeymaxxerService
  | GitHubOperationCoordinator
  | GitHubCredentialRecovery
  | DbService
> =>
  Layer.effect(
    GitHubService,
    Effect.gen(function* () {
      const keymaxxer = yield* KeymaxxerService
      const coordinator = yield* GitHubOperationCoordinator
      const recovery = yield* GitHubCredentialRecovery
      const db = yield* DbService
      const layerScope = yield* Effect.scope
      const runGitHubBin = Effect.fn("KeymaxxerGitHub.runHelper")(
        (
          tokenName: string,
          operation: GitHubHelperOperation,
          { args, ...timing }: ForgeHelperInvocation,
        ) => {
          const command = formatGitHubHelperShellCommand(
            resolveGitHubHelperChildSpawn({ operation, args }),
          )
          return keymaxxer.runWithSecrets({
            command: `GITHUB_TOKEN="$${tokenName}" ${command}`,
            cwd: options.workspaceRoot,
            secrets: [tokenName],
            ...timing,
          })
        },
      )

      let invalidateAuthenticatedUser = (
        _repository: GitHubRepository,
      ): Effect.Effect<void> => Effect.void
      /**
       * Shared Keymaxxer helper invocation: token lookup, repository arg
       * encoding, exit-code mapping, stdout decode, and KeymaxxerError →
       * requestError. Each service method supplies only operation, args, and
       * a decoder.
       */
      const callHelper = <A>(input: {
        readonly operation: GitHubHelperOperation
        readonly repository: GitHubRepository
        readonly describe: string
        readonly args?: readonly string[]
        readonly origin?: GitHubOperationOrigin
        readonly refreshDeadlineMs?: number
        readonly decode: (
          stdout: string,
        ) => Effect.Effect<A, GitHubRequestError>
      }): Effect.Effect<A, GitHubServiceError> =>
        coordinator
          .execute({
            origin: input.origin ?? "lifecycle",
            operation: Effect.gen(function* () {
              const { projectPath } = input.repository
              const tokenName = yield* findGitHubToken(
                keymaxxer,
                projectPath,
              ).pipe(
                Effect.mapError(
                  (error) =>
                    new GitHubRequestError({
                      message: error.message,
                      requestNotSent: true,
                      credentialProjectPath: projectPath,
                    }),
                ),
              )
              if (tokenName === null) {
                return yield* new GitHubRequestError({
                  message: `Missing Keymaxxer secret ${githubCredentialLabel(projectPath)}.`,
                  retryable: false,
                  requestNotSent: true,
                  credentialProjectPath: projectPath,
                })
              }
              const invocation = yield* prepareForgeHelper(input)
              if (invocation === null)
                return yield* requestError(input.repository, input.describe)
              const result = yield* runGitHubBin(
                tokenName,
                input.operation,
                invocation,
              )
              if (result.exitCode === 2) {
                return yield* repositoryUnavailable(input.repository)
              }
              if (result.exitCode === GITHUB_HELPER_THROTTLED_EXIT_CODE) {
                const control = parseGitHubHelperControl(result.stderr)
                if (control?.kind !== "github-throttled") {
                  return yield* requestError(input.repository, input.describe)
                }
                return yield* coordinator.reportThrottle(
                  new GitHubThrottledError({
                    retryAt: control.retryAt,
                    usedFallback: control.usedFallback,
                  }),
                )
              }
              if (result.exitCode === GITHUB_HELPER_AUTHENTICATION_EXIT_CODE) {
                // The login probe uses this helper too; a repeat failure for
                // its pending account is coalesced into the same recovery loop.
                yield* recovery.reportFailure({
                  account: input.repository.projectPath,
                  probe: fetchAuthenticatedUserLogin(
                    input.repository,
                    "polling",
                  ).pipe(
                    Effect.andThen(Cache.invalidateAll(authenticatedUserCache)),
                  ),
                })
                return yield* new GitHubRequestError({
                  message: `GitHub rejected Keymaxxer secret ${githubCredentialLabel(projectPath)}.`,
                  statusCode: 401,
                  authenticationSource: "keymaxxer",
                  credentialProjectPath: projectPath,
                })
              }
              if (
                result.exitCode !== 0 &&
                (input.operation === "read-ci-repair-run" ||
                  input.operation === "rerun-failed-jobs")
              ) {
                const control = parseGitHubHelperControl(result.stderr)
                if (control?.kind === "github-ci-repair-rejection") {
                  const scope =
                    input.operation === "rerun-failed-jobs" ? "write" : "read"
                  const detail =
                    control.reason === "active"
                      ? "GitHub reports that the workflow is still in progress."
                      : control.reason === "expired"
                        ? "GitHub reports that this run is too old to retry."
                        : control.reason === "permission" ||
                            control.statusCode === 403
                          ? `Check Actions ${scope} permission and access to this repository.`
                          : control.statusCode === 404
                            ? `The workflow run was not found. Check whether it still exists and the token has Actions ${scope} access.`
                            : "Check the workflow run in GitHub Actions for retry eligibility."
                  return yield* new GitHubRequestError({
                    message: `GitHub rejected ${input.describe} for ${input.repository.projectPath}. ${detail}`,
                    statusCode: control.statusCode,
                    retryable: control.statusCode >= 500,
                  })
                }
              }
              if (result.exitCode === GITHUB_HELPER_PERMISSION_EXIT_CODE) {
                return yield* permissionError(input.repository, input.describe)
              }
              if (result.exitCode === GITHUB_HELPER_TLS_TRUST_EXIT_CODE) {
                const control = parseGitHubHelperControl(result.stderr)
                if (control?.kind !== "github-tls-trust") {
                  return yield* requestError(input.repository, input.describe)
                }
                const operationMessage = requestError(
                  input.repository,
                  input.describe,
                ).message
                return yield* new GitHubTlsTrustError({
                  message: formatTlsTrustRemediation({
                    host: control.host,
                    code: control.code,
                    operationMessage,
                  }),
                  host: control.host,
                  code: control.code,
                })
              }
              if (result.exitCode !== 0) {
                return yield* requestError(input.repository, input.describe)
              }
              const control = parseGitHubHelperControl(result.stderr)
              if (control?.kind !== "success") {
                return yield* requestError(input.repository, input.describe)
              }
              const value = yield* input.decode(result.stdout)
              if (control.throttle !== null) {
                coordinator.reportThrottle(
                  new GitHubThrottledError({
                    retryAt: control.throttle.retryAt,
                    usedFallback: control.throttle.usedFallback,
                  }),
                )
              }
              return value
            }).pipe(
              Effect.catchTag("KeymaxxerError", () =>
                Effect.fail(
                  new GitHubRequestError({
                    message: `Keymaxxer could not run ${input.describe} with ${githubCredentialLabel(input.repository.projectPath)}.`,
                    credentialProjectPath: input.repository.projectPath,
                  }),
                ),
              ),
              recordGitHubAuthentication(db, input.repository.projectPath),
              // Allow the refresh deadline to stop a lookup inside the permit.
              input.refreshDeadlineMs !== undefined
                ? Effect.interruptible
                : identity,
            ),
          })
          .pipe(
            Effect.tapError((error) =>
              error._tag === "GitHubRequestError" &&
              error.credentialProjectPath !== undefined
                ? Effect.andThen(
                    Effect.logWarning(error.message),
                    invalidateAuthenticatedUser(input.repository),
                  )
                : Effect.void,
            ),
          )

      const fetchAuthenticatedUserLogin = (
        repository: GitHubRepository,
        origin: GitHubOperationOrigin,
      ): Effect.Effect<string, GitHubServiceError> =>
        callHelper({
          operation: "get-authenticated-user-login",
          repository,
          describe: "resolve authenticated GitHub user",
          origin,
          decode: (stdout) =>
            decodeNonEmptyTrimmed(
              stdout,
              repository,
              "resolve authenticated GitHub user",
              "empty login",
            ),
        })

      const authenticatedUserLookupsByCacheKey = new Map<
        string,
        {
          readonly repository: GitHubRepository
          readonly origin: GitHubOperationOrigin
        }
      >()
      const authenticatedUserCache = yield* Cache.makeWith(
        (key: string) => {
          const lookup = authenticatedUserLookupsByCacheKey.get(key)
          if (lookup === undefined) {
            return Effect.fail(
              requestError(
                { forge: "github", forgeHost: "", projectPath: "" },
                "resolve authenticated GitHub user",
                "missing identity cache key",
              ),
            )
          }
          return fetchAuthenticatedUserLogin(lookup.repository, lookup.origin)
        },
        {
          capacity: 256,
          timeToLive: (exit) =>
            Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
        },
      )

      invalidateAuthenticatedUser = (repository) => {
        const key = authenticatedUserCacheKey(repository)
        authenticatedUserLookupsByCacheKey.delete(key)
        return Cache.invalidate(authenticatedUserCache, key)
      }

      const getAuthenticatedUserLogin = Effect.fn(
        "KeymaxxerGitHub.getAuthenticatedUserLogin",
      )(function* (
        repository: GitHubRepository,
        operationOptions?: GitHubOperationOptions,
      ) {
        const key = authenticatedUserCacheKey(repository)
        authenticatedUserLookupsByCacheKey.set(key, {
          repository,
          origin: operationOptions?.origin ?? "polling",
        })
        const cached = yield* Cache.getSuccess(authenticatedUserCache, key)
        if (Option.isSome(cached)) return cached.value

        // Cache owns the lookup for the application scope, so a canceled
        // caller cannot tear down a concurrent reconciliation's identity work.
        const lookup = yield* Cache.get(authenticatedUserCache, key).pipe(
          Effect.forkIn(layerScope),
        )
        return yield* Fiber.join(lookup)
      })

      const service: GitHubServiceShape = {
        getAuthenticatedUserLogin,
        getOpenPullRequestNumber: Effect.fn(
          "KeymaxxerGitHub.getOpenPullRequestNumber",
        )((repository, headRefName) =>
          callHelper({
            operation: "get-open-pr-number",
            repository,
            describe: "get open pull request number",
            args: [encodeArgument(headRefName)],
            decode: (stdout) =>
              decodePositiveInt(
                stdout,
                repository,
                "decode open pull request number",
              ),
          }),
        ),
        findOpenPullRequestNumber: Effect.fn(
          "KeymaxxerGitHub.findOpenPullRequestNumber",
        )((repository, headRefName) =>
          callHelper({
            operation: "find-open-pr-number",
            repository,
            describe: "find open pull request number",
            args: [encodeArgument(headRefName)],
            decode: (stdout) =>
              decodeNullableInt(
                stdout,
                repository,
                "decode open pull request number",
              ),
          }),
        ),
        closeOpenPullRequestsAndDeleteBranch: Effect.fn(
          "KeymaxxerGitHub.closeOpenPullRequestsAndDeleteBranch",
        )((repository, headRefName) =>
          callHelper({
            operation: "close-open-pull-requests-and-delete-branch",
            repository,
            describe: "close open pull requests and delete remote branch",
            args: [encodeArgument(headRefName)],
            origin: "operator",
            decode: decodeVoid,
          }),
        ),
        createDraftPullRequest: Effect.fn(
          "KeymaxxerGitHub.createDraftPullRequest",
        )((repository, input) =>
          callHelper({
            operation: "create-draft-pull-request",
            repository,
            describe: "create draft pull request",
            args: [
              encodeArgument(
                JSON.stringify({
                  headRefName: input.headRefName,
                  title: input.title,
                  body: input.body,
                  ...(input.baseRefName === undefined
                    ? {}
                    : { baseRefName: input.baseRefName }),
                }),
              ),
            ],
            decode: (stdout) =>
              decodePositiveInt(
                stdout,
                repository,
                "decode created draft pull request number",
              ),
          }),
        ),
        updateOpenDraftPullRequestCopy: Effect.fn(
          "KeymaxxerGitHub.updateOpenDraftPullRequestCopy",
        )((repository, headRefName, input) =>
          callHelper({
            operation: "update-open-draft-pull-request-copy",
            repository,
            describe: "update open draft pull request copy",
            args: [
              encodeArgument(
                JSON.stringify({
                  headRefName,
                  title: input.title,
                  body: input.body,
                }),
              ),
            ],
            decode: (stdout) =>
              decodeNullableInt(
                stdout,
                repository,
                "decode updated draft pull request number",
              ),
          }),
        ),
        countOpenNonDraftPullRequests: Effect.fn(
          "KeymaxxerGitHub.countOpenNonDraftPullRequests",
        )((repository, options) =>
          callHelper({
            operation: "count-open-non-draft-pull-requests",
            repository,
            describe: "count open non-draft pull requests",
            origin: "background",
            ...options,
            decode: (stdout) =>
              decodeNonNegativeInt(
                stdout,
                repository,
                "decode open non-draft pull request count",
              ),
          }),
        ),
        getPullRequestCheckStatus: Effect.fn(
          "KeymaxxerGitHub.getPullRequestCheckStatus",
        )((repository, headRefName, pullRequestNumber) =>
          callHelper({
            operation: "get-pr-check-status",
            repository,
            describe: "get pull request check status",
            args: pullRequestArgs(headRefName, pullRequestNumber),
            decode: decodeJson(
              SerializedPullRequestCheckStatus,
              repository,
              "decode pull request check status",
            ),
          }),
        ),
        getPrStatusCheckDiagnostics: Effect.fn(
          "KeymaxxerGitHub.getPrStatusCheckDiagnostics",
        )((repository, checks, options = {}) => {
          const checksArg = encodeArgument(
            JSON.stringify(
              checks.map((check) => ({
                externalId: check.externalId,
                name: check.name,
              })),
            ),
          )
          const logDirectory =
            typeof options.logDirectory === "string" &&
            options.logDirectory.trim() !== ""
              ? encodeArgument(options.logDirectory)
              : ""
          return callHelper({
            operation: "get-pr-status-check-diagnostics",
            repository,
            describe: "get PR Status Check diagnostics",
            args: logDirectory === "" ? [checksArg] : [checksArg, logDirectory],
            decode: decodeJson(
              SerializedPrStatusCheckDiagnostics,
              repository,
              "decode PR Status Check diagnostics",
            ),
          })
        }),
        observeAutomatedReviewEvidence: Effect.fn(
          "KeymaxxerGitHub.observeAutomatedReviewEvidence",
        )((repository, headRefName, checks) =>
          callHelper({
            operation: "observe-automated-review-evidence",
            repository,
            describe: "observe automated review evidence",
            args: [
              encodeArgument(headRefName),
              encodeArgument(
                JSON.stringify(
                  checks.map((check) => ({
                    externalId: check.externalId,
                    name: check.name,
                  })),
                ),
              ),
            ],
            decode: decodeJson(
              SerializedAutomatedReviewEvidenceObservation,
              repository,
              "decode automated review evidence",
            ),
          }),
        ),
        readAutomatedReviewFeedback: (repository, request) =>
          callHelper({
            operation: "read-automated-review-feedback",
            repository,
            describe: "read automated review feedback",
            args: [encodeArgument(JSON.stringify(request))],
            decode: decodeJson(
              SerializedAutomatedReviewFeedback,
              repository,
              "decode automated review feedback",
            ),
          }),
        getPullRequestLifecycleStatus: Effect.fn(
          "KeymaxxerGitHub.getPullRequestLifecycleStatus",
        )((repository, headRefName, pullRequestNumber) =>
          callHelper({
            operation: "get-pr-lifecycle-status",
            repository,
            describe: "get pull request lifecycle status",
            args: pullRequestArgs(headRefName, pullRequestNumber),
            decode: decodeJson(
              SerializedPullRequestLifecycleStatus,
              repository,
              "decode pull request lifecycle status",
            ),
          }),
        ),
        markPullRequestReadyForReview: Effect.fn(
          "KeymaxxerGitHub.markPullRequestReadyForReview",
        )((repository, headRefName, pullRequestNumber) =>
          callHelper({
            operation: "mark-pr-ready-for-review",
            repository,
            describe: "mark pull request ready for review",
            args: pullRequestArgs(headRefName, pullRequestNumber),
            decode: decodeVoid,
          }),
        ),
        mergePullRequest: Effect.fn("KeymaxxerGitHub.mergePullRequest")(
          (repository, headRefName, options) =>
            callHelper({
              operation: "merge-pull-request",
              repository,
              describe: "merge pull request",
              args: [
                encodeArgument(headRefName),
                ...(options !== undefined
                  ? [encodeArgument(JSON.stringify(options))]
                  : []),
              ],
              decode: decodeJson(
                SerializedMergePullRequestResult,
                repository,
                "decode merge pull request result",
              ),
            }),
        ),
        rerunWorkflowRun: Effect.fn("KeymaxxerGitHub.rerunWorkflowRun")(
          (repository, workflowRunId) =>
            callHelper({
              operation: "rerun-workflow-run",
              repository,
              describe: "rerun workflow run",
              args: [encodeArgument(String(workflowRunId))],
              decode: decodeVoid,
            }),
        ),
        uploadUserAttachment: Effect.fn("KeymaxxerGitHub.uploadUserAttachment")(
          (repository, input) =>
            callHelper({
              operation: "upload-user-attachment",
              repository,
              describe: "upload user attachment",
              args: [
                encodeArgument(
                  JSON.stringify({
                    name: input.name,
                    contentType: input.contentType,
                    filePath: input.filePath,
                  }),
                ),
              ],
              decode: (stdout) => {
                const url = stdout.trim()
                if (!isGitHubUserAttachmentUrl(url)) {
                  return Effect.fail(
                    requestError(repository, "decode user attachment URL"),
                  )
                }
                return Effect.succeed(url)
              },
            }),
        ),
        ensureIssueCompletedWithSummary: Effect.fn(
          "KeymaxxerGitHub.ensureIssueCompletedWithSummary",
        )((repository, issueNumber, workItemId, summaryMarkdown) =>
          callHelper({
            operation: "ensure-issue-completed-with-summary",
            repository,
            describe: "complete Issue with summary",
            args: [
              encodeArgument(String(issueNumber)),
              encodeArgument(workItemId),
              encodeArgument(summaryMarkdown),
            ],
            decode: decodeVoid,
          }),
        ),
        ensureIssueComment: (repository, issueNumber, marker, markdown) =>
          callHelper({
            operation: "ensure-issue-comment",
            repository,
            describe: "post marked Issue comment",
            args: [
              encodeArgument(String(issueNumber)),
              encodeArgument(marker),
              encodeArgument(markdown),
            ],
            decode: decodeVoid,
          }),
        advanceTodoIssueToInProgress: (repository, issueNumber) =>
          callHelper({
            operation: "advance-todo-issue-to-in-progress",
            repository,
            describe: "set native issue status to In progress",
            args: [encodeArgument(String(issueNumber))],
            decode: decodeVoid,
          }),
        closePassingSpec: Effect.fn("KeymaxxerGitHub.closePassingSpec")(
          (repository, issueNumber, verdictId, summary, guard) =>
            callHelper({
              operation: "close-passing-spec",
              repository,
              describe: "publish and close passing Spec",
              args: [
                encodeArgument(String(issueNumber)),
                encodeArgument(verdictId),
                encodeArgument(summary),
                encodeArgument(JSON.stringify(guard)),
              ],
              decode: decodeJson(
                SpecCloseResult,
                repository,
                "decode Spec close-out",
              ),
            }),
        ),
        listReadyIssues: Effect.fn("KeymaxxerGitHub.listReadyIssues")(
          (repository, operationOptions?: GitHubOperationOptions) =>
            callHelper({
              operation: "list-ready-issues",
              repository,
              describe: "list Ready-labeled Issues",
              origin: operationOptions?.origin ?? "polling",
              decode: (stdout) => parseIssues(stdout, repository),
            }),
        ),
        observeSpecs: Effect.fn("KeymaxxerGitHub.observeSpecs")(
          (repository, operationOptions?: GitHubOperationOptions) =>
            callHelper({
              operation: "observe-specs",
              repository,
              describe: "observe GitHub Specs",
              origin: operationOptions?.origin ?? "polling",
              decode: decodeJson(
                Schema.Array(GitHubSpecObservation),
                repository,
                "decode GitHub Spec observations",
              ),
            }),
        ),
        readSpecBaseline: Effect.fn("KeymaxxerGitHub.readSpecBaseline")(
          (repository, issueNumber, options) =>
            callHelper({
              operation: "read-spec-baseline",
              repository,
              describe: "read Spec baseline",
              args: [
                encodeArgument(String(issueNumber)),
                ...(options?.includeReopening ? [encodeArgument("true")] : []),
              ],
              decode: decodeJson(
                SpecBaselineResult,
                repository,
                "decode Spec baseline",
              ),
            }),
        ),
        readSpecConversation: (repository, issue) =>
          callHelper({
            operation: "read-spec-conversation",
            repository,
            describe: "read GitHub Issue conversation",
            args: [encodeArgument(JSON.stringify(issue))],
            decode: decodeJson(
              SpecConversation,
              repository,
              "decode Issue conversation",
            ),
          }),
        publishSpecFollowUps: (repository, input) =>
          callHelper({
            operation: "publish-spec-follow-ups",
            repository,
            describe: "publish GitHub Spec follow-ups",
            args: [encodeArgument(JSON.stringify(input))],
            decode: decodeJson(
              PublishedSpecFollowUps,
              repository,
              "decode GitHub Spec follow-up links",
            ),
          }),
        readSpecReopenEventId: (repository, issueNumber) =>
          callHelper({
            operation: "read-spec-reopen-event-id",
            repository,
            describe: "read Spec reopening history",
            args: [encodeArgument(String(issueNumber))],
            decode: decodeJson(
              Schema.NullOr(Schema.NonEmptyString),
              repository,
              "decode Spec reopening event",
            ),
          }),
        listCiGateCatalog: Effect.fn("KeymaxxerGitHub.listCiGateCatalog")(
          (repository, operationOptions?: GitHubOperationOptions) =>
            callHelper({
              operation: "list-ci-gate-catalog",
              repository,
              describe: "list CI Gate Definitions",
              origin: operationOptions?.origin ?? "operator",
              decode: decodeJson(
                SerializedCiGateCatalog,
                repository,
                "decode CI Gate catalog",
              ),
            }),
        ),
        observeCiGate: Effect.fn("KeymaxxerGitHub.observeCiGate")(
          (repository, input, operationOptions?: GitHubOperationOptions) =>
            callHelper({
              operation: "observe-ci-gate",
              repository,
              describe: "observe CI Gate Definitions",
              origin: operationOptions?.origin ?? "polling",
              args: [
                encodeArgument(
                  JSON.stringify({
                    definitionIdentities: input.definitionIdentities,
                    lastRunIdentities: input.lastRunIdentities,
                    originalFailedRunIdentities:
                      input.originalFailedRunIdentities,
                  }),
                ),
              ],
              decode: decodeJson(
                SerializedCiGateObservation,
                repository,
                "decode CI Gate observation",
              ),
            }),
        ),
      }

      return Object.assign(service, {
        readCiRepairRun: Effect.fn("KeymaxxerGitHub.readCiRepairRun")(
          (repository: GitHubRepository, runId: number, attempt: number) =>
            callHelper({
              operation: "read-ci-repair-run",
              repository,
              describe: "read CI repair run",
              args: [
                encodeArgument(String(runId)),
                encodeArgument(String(attempt)),
              ],
              decode: decodeJson(
                GitHubCiRepairRun,
                repository,
                "decode CI repair run",
              ),
            }),
        ),
        rerunFailedJobs: Effect.fn("KeymaxxerGitHub.rerunFailedJobs")(
          (repository: GitHubRepository, runId: number) =>
            callHelper({
              operation: "rerun-failed-jobs",
              repository,
              describe: "retry failed CI jobs",
              args: [encodeArgument(String(runId))],
              decode: decodeVoid,
            }),
        ),
      })
    }),
  )
