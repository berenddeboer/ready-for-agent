import { Context, type Effect, Schema } from "effect"
import type {
  CiGateCatalogEntry,
  CiGateObservation,
  CreateDraftPullRequestInput,
  ForgeCombinedRemoteCleanup,
  ForgeIssueOperations,
  ForgeObservation,
  ForgeOperationOptions,
  ForgeOperationOrigin,
  ForgePullRequestMutations,
  MergePullRequestOptions,
  MergePullRequestResult,
  ObserveCiGateInput,
  PrStatusCheckDiagnostic,
  PrStatusCheckDiagnosticsOptions,
  PrStatusCheckDiagnosticsRequest,
  PublishedSpecFollowUps,
  PullRequestCheckStatus,
  PullRequestLifecycleStatus,
  ReadyLabeledIssue,
  SpecBaselineReadOptions,
  SpecBaselineResult,
  SpecCloseGuard,
  SpecCloseResult,
  SpecConversation,
  SpecFollowUpPublication,
  UpdateDraftPullRequestCopyInput,
} from "@ready-for-agent/forge-contract"
import type {
  AutomatedReviewEvidenceCheck,
  AutomatedReviewEvidenceObservation,
} from "./automated-review-evidence.js"
import type {
  AutomatedReviewFeedback,
  AutomatedReviewFeedbackRequest,
} from "./automated-review-feedback.js"
import type { GitHubServiceError } from "./errors.js"
import type {
  GitHubRepository,
  GitHubSpecObservation,
  UploadUserAttachmentInput,
} from "./types.js"

/**
 * Semantic source used by the harness to order GitHub API operations.
 *
 * This is deliberately a closed set: callers express why the operation is
 * happening, while the harness owns scheduling policy and numeric priorities.
 */
export type GitHubOperationOrigin = ForgeOperationOrigin

export type GitHubOperationOptions = ForgeOperationOptions

export interface GitHubIssueDiscoveryOptions
  extends Partial<GitHubOperationOptions> {
  /** Issues of active Work Items, read even when they are no longer open. */
  readonly trackedIssueNumbers?: readonly number[]
}

export const GitHubCiRepairRun = Schema.Struct({
  attempt: Schema.Number.pipe(
    Schema.check(Schema.isInt(), Schema.isGreaterThan(0)),
  ),
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  failedJobs: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      name: Schema.String,
      conclusion: Schema.String,
    }),
  ),
})
export type GitHubCiRepairRun = typeof GitHubCiRepairRun.Type

export interface GitHubServiceShape
  extends ForgeIssueOperations<GitHubServiceError>,
    ForgeObservation<GitHubServiceError>,
    ForgePullRequestMutations<GitHubServiceError>,
    ForgeCombinedRemoteCleanup<GitHubServiceError> {
  /**
   * Login of the authenticated principal for this Repository's credential
   * (Operator GitHub User). Same token path as other GitHub API calls.
   */
  readonly getAuthenticatedUserLogin: (
    repository: GitHubRepository,
    options?: GitHubOperationOptions,
  ) => Effect.Effect<string, GitHubServiceError>
  /**
   * Every Issue that can be Relevant, not every Ready-labeled one: open
   * Ready-labeled Issues, the Ready-labeled direct children of supported open
   * roots, and Ready-labeled `trackedIssueNumbers`.
   */
  readonly listReadyIssues: (
    repository: GitHubRepository,
    options?: GitHubIssueDiscoveryOptions,
  ) => Effect.Effect<readonly ReadyLabeledIssue[], GitHubServiceError>
  /** Move an open Issue from native Todo to In progress, if available. */
  readonly advanceTodoIssueToInProgress?: (
    repository: GitHubRepository,
    issueNumber: number,
  ) => Effect.Effect<void, GitHubServiceError>
  /** Read the original Issue hierarchy for scheduling, not delivery evidence. */
  readonly observeSpecs: (
    repository: GitHubRepository,
    options?: GitHubOperationOptions,
  ) => Effect.Effect<readonly GitHubSpecObservation[], GitHubServiceError>
  readonly readSpecBaseline: (
    repository: GitHubRepository,
    issueNumber: number,
    options?: SpecBaselineReadOptions,
  ) => Effect.Effect<SpecBaselineResult, GitHubServiceError>
  readonly readSpecConversation?: (
    repository: GitHubRepository,
    issue: number | string,
  ) => Effect.Effect<SpecConversation, GitHubServiceError>
  readonly publishSpecFollowUps: (
    repository: GitHubRepository,
    input: SpecFollowUpPublication,
  ) => Effect.Effect<PublishedSpecFollowUps, GitHubServiceError>
  /** Latest native reopening event, independent of approved Spec text. */
  readonly readSpecReopenEventId?: (
    repository: GitHubRepository,
    issueNumber: number,
  ) => Effect.Effect<string | null, GitHubServiceError>
  /**
   * Live catalog of active GitHub Actions workflows as CI Gate Definitions.
   * Disabled, deleted, and inactive workflows are omitted.
   */
  readonly listCiGateCatalog: (
    repository: GitHubRepository,
    options?: GitHubOperationOptions,
  ) => Effect.Effect<readonly CiGateCatalogEntry[], GitHubServiceError>
  /**
   * Observe selected CI Gate Definitions on the Repository's current default
   * branch. Returns provider-ordered runs with raw GitHub status/conclusion.
   * Pull Request validation executions are omitted.
   */
  readonly observeCiGate: (
    repository: GitHubRepository,
    input: ObserveCiGateInput,
    options?: GitHubOperationOptions,
  ) => Effect.Effect<CiGateObservation, GitHubServiceError>
  readonly getPullRequestCheckStatus: (
    repository: GitHubRepository,
    headRefName: string,
    pullRequestNumber?: number,
  ) => Effect.Effect<PullRequestCheckStatus, GitHubServiceError>
  /**
   * Load harness diagnostics (job metadata + bounded log excerpt) for red
   * PR Status Checks. Prefer Actions job logs for `actions-job:<id>` ids;
   * Checks API 403 is expected for fine-grained PATs and is not treated as
   * a hard failure when an Actions identity is available.
   */
  readonly getPrStatusCheckDiagnostics: (
    repository: GitHubRepository,
    checks: readonly PrStatusCheckDiagnosticsRequest[],
    options?: PrStatusCheckDiagnosticsOptions,
  ) => Effect.Effect<readonly PrStatusCheckDiagnostic[], GitHubServiceError>
  /**
   * Observe whether a green-only Status Check Handoff has positive or
   * ambiguous automated-review evidence. Used by Investigate to skip an
   * Agent Turn when harness-owned GitHub data proves there is none.
   */
  readonly observeAutomatedReviewEvidence: (
    repository: GitHubRepository,
    headRefName: string,
    checks: readonly AutomatedReviewEvidenceCheck[],
  ) => Effect.Effect<AutomatedReviewEvidenceObservation, GitHubServiceError>
  /** Automated review text to hand a remote agent in its prompt. */
  readonly readAutomatedReviewFeedback?: (
    repository: GitHubRepository,
    request: AutomatedReviewFeedbackRequest,
  ) => Effect.Effect<AutomatedReviewFeedback, GitHubServiceError>
  readonly getPullRequestLifecycleStatus: (
    repository: GitHubRepository,
    headRefName: string,
    pullRequestNumber?: number,
  ) => Effect.Effect<PullRequestLifecycleStatus, GitHubServiceError>
  readonly getOpenPullRequestNumber: (
    repository: GitHubRepository,
    headRefName: string,
  ) => Effect.Effect<number, GitHubServiceError>
  /**
   * Soft lookup of an open pull request for the exact head branch.
   * Returns null when no open PR exists (does not fail).
   */
  readonly findOpenPullRequestNumber: (
    repository: GitHubRepository,
    headRefName: string,
  ) => Effect.Effect<number | null, GitHubServiceError>
  /**
   * Create a draft pull request for head against the Repository default base
   * (or an explicit base). Returns the new PR number. Does not push the head
   * branch; the caller must ensure the remote head exists.
   */
  readonly createDraftPullRequest: (
    repository: GitHubRepository,
    input: CreateDraftPullRequestInput,
  ) => Effect.Effect<number, GitHubServiceError>
  /**
   * When an open draft PR exists for the exact head branch, set its title and
   * body to the provided values. Ready (non-draft) open PRs are left unchanged.
   * Returns the open PR number when one exists, otherwise null.
   */
  readonly updateOpenDraftPullRequestCopy: (
    repository: GitHubRepository,
    headRefName: string,
    input: UpdateDraftPullRequestCopyInput,
  ) => Effect.Effect<number | null, GitHubServiceError>
  readonly markPullRequestReadyForReview: (
    repository: GitHubRepository,
    headRefName: string,
    pullRequestNumber?: number,
  ) => Effect.Effect<void, GitHubServiceError>
  readonly mergePullRequest: (
    repository: GitHubRepository,
    headRefName: string,
    options?: MergePullRequestOptions,
  ) => Effect.Effect<MergePullRequestResult, GitHubServiceError>
  /**
   * Rerun an entire GitHub Actions workflow run (not failed-jobs-only).
   * Used by Investigate PR Status Checks for terminal incomplete automated
   * reviews after a durable rerun permit is reserved.
   */
  readonly rerunWorkflowRun: (
    repository: GitHubRepository,
    workflowRunId: number,
  ) => Effect.Effect<void, GitHubServiceError>
  /** CI Repair retry is intentionally separate from whole-run PR reruns. */
  readonly readCiRepairRun?: (
    repository: GitHubRepository,
    workflowRunId: number,
    originalAttempt: number,
  ) => Effect.Effect<GitHubCiRepairRun, GitHubServiceError>
  readonly rerunFailedJobs?: (
    repository: GitHubRepository,
    workflowRunId: number,
  ) => Effect.Effect<void, GitHubServiceError>
  /**
   * Upload a local file as a GitHub user attachment and return the
   * `https://github.com/user-attachments/assets/…` CDN URL. A pull request
   * does not need to exist. Uses the same credential path as other mutations.
   */
  readonly uploadUserAttachment: (
    repository: GitHubRepository,
    input: UploadUserAttachmentInput,
  ) => Effect.Effect<string, GitHubServiceError>
  /**
   * Ensure a No-Change Outcome summary is posted once (hidden Work Item marker)
   * and the Issue is closed with state reason COMPLETED. Idempotent across
   * retries and already-closed Issues.
   */
  readonly ensureIssueCompletedWithSummary: (
    repository: GitHubRepository,
    issueNumber: number,
    workItemId: string,
    summaryMarkdown: string,
  ) => Effect.Effect<void, GitHubServiceError>
  /** Post a marked comment once, without changing the Issue state. */
  readonly ensureIssueComment?: (
    repository: GitHubRepository,
    issueNumber: number,
    marker: string,
    markdown: string,
  ) => Effect.Effect<void, GitHubServiceError>
  /** Close a marked parent only while its validated hierarchy is still current. */
  readonly closePassingSpec?: (
    repository: GitHubRepository,
    issueNumber: number,
    verdictId: string,
    summaryMarkdown: string,
    guard: SpecCloseGuard,
  ) => Effect.Effect<SpecCloseResult, GitHubServiceError>
  /**
   * Close every currently-open pull request for the exact head branch, then
   * remove that remote branch. The operation re-lists open pull requests on
   * every invocation, so a retry after a partial completion only closes the
   * remaining PRs. An absent branch is the successful postcondition.
   */
  readonly closeOpenPullRequestsAndDeleteBranch: (
    repository: GitHubRepository,
    headRefName: string,
  ) => Effect.Effect<void, GitHubServiceError>
}

export class GitHubService extends Context.Service<
  GitHubService,
  GitHubServiceShape
>()("@ready-for-agent/github-service/GitHubService") {}
