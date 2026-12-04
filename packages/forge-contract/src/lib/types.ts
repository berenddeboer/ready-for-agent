/**
 * Forge-neutral CI Gate catalog entry. GitHub maps an active Actions
 * workflow (identity is the workflow id). GitLab maps one synthesized
 * Project pipeline (identity is the numeric project id). Azure DevOps
 * maps an enabled build pipeline associated with the Git Repository
 * (identity is the build definition id).
 */
export interface CiGateCatalogEntry {
  readonly identity: string
  readonly displayLabel: string
  readonly kind: string
  readonly diagnosticMetadata: string | null
}

/**
 * One default-branch CI execution in Forge-neutral form. Provider-specific
 * status/conclusion stay raw; callers must not sort by opaque run identity.
 */
export interface CiGateObservedRun {
  readonly runIdentity: string
  readonly htmlUrl: string | null
  readonly headSha: string | null
  readonly headRef: string | null
  readonly event: string
  readonly createdAt: Date
  readonly updatedAt: Date | null
  readonly startedAt: Date | null
  readonly rawStatus: string | null
  readonly rawConclusion: string | null
  /**
   * Forge run order. A lexicographically larger key is newer. Adapters
   * assign it; callers compare keys and must not sort by run identity.
   * Absent on observations recorded before order keys existed.
   */
  readonly orderKey?: string
  /**
   * GitHub: a job in this still-running run has already failed. Other
   * Forges leave this unset and keep using terminal runs.
   */
  readonly earlyJobFailure?: boolean
  readonly failedJob?: {
    readonly name: string | null
    readonly htmlUrl: string | null
  }
}

export type CiGateDefinitionObservation =
  | {
      readonly identity: string
      readonly kind: "observed"
      readonly runs: readonly CiGateObservedRun[]
      /** Display evidence for an original failure, independent of run ordering and latch decisions. */
      readonly originalFailedJob?: CiGateFailedJobEvidence
      /**
       * True when this request's provider page was short, so no older runs
       * remain in the queried window. Absent means the caller may infer it
       * from a short run list.
       */
      readonly historyExhausted?: boolean
    }
  | {
      readonly identity: string
      readonly kind: "unavailable"
      readonly reason: "permission" | "not_found" | "error"
      readonly message: string
    }

export interface CiGateFailedJobEvidence {
  readonly runIdentity: string
  readonly job: NonNullable<CiGateObservedRun["failedJob"]>
}

/**
 * Ordered observations for selected CI Gate Definitions on the current
 * default branch. `runs` are in provider order (GitHub: newest first).
 */
export interface CiGateObservation {
  readonly defaultBranch: string
  readonly observations: readonly CiGateDefinitionObservation[]
}

/**
 * One comparable run bound. Catch-up uses created time as a stable window
 * and order key as the canonical edge, with the boundary run included.
 */
export interface CiGateHistoryBound {
  readonly runIdentity: string
  readonly orderKey: string
  readonly createdAt: Date
}

/**
 * Newest-page live observation, or one older page inside a fixed gap.
 * Omitted scope means latest: one newest page, never a scan to a cursor.
 * `lastRunIdentities` is not a paging cursor.
 */
export type CiGateObservationScope =
  | { readonly kind: "latest" }
  | {
      readonly kind: "catch_up"
      readonly definitionIdentity: string
      /** Include this run and older. Adapters must not use a shifting page offset. */
      readonly notNewerThan: CiGateHistoryBound
      /** When set, a run at or older than this bound ends the useful window. */
      readonly stopAt: CiGateHistoryBound | null
      /**
       * One pending run newer than the history page. Adapters refresh it with
       * a single-run request and must not replace the history page with it.
       * A revisit miss leaves the page intact.
       */
      readonly revisit?: CiGateHistoryBound | null
    }

export interface ObserveCiGateInput {
  readonly definitionIdentities: readonly string[]
  /**
   * Retained newest-run identities. Not a paging cursor: live observation
   * fetches one newest page, and catch-up uses `scope` bounds.
   */
  readonly lastRunIdentities: { readonly [definitionIdentity: string]: string }
  /** Original incident attempts whose job details are still missing. */
  readonly originalFailedRunIdentities?: Readonly<Record<string, string>>
  readonly scope?: CiGateObservationScope
}

export type TerminalPrStatusCheckOutcome = "green" | "red"

/**
 * One green or red PR Status Check execution observed on a pull request head.
 */
export interface TerminalPrStatusCheck {
  readonly externalId: string
  readonly name: string
  readonly outcome: TerminalPrStatusCheckOutcome
}

/**
 * Where a stored PR Status Check external id came from (prefix of the id).
 * Watch emits `actions-job:<id>` for Checks runs and Actions jobs,
 * `status:<id>` for commit statuses, `gitlab-job:<id>` for GitLab
 * head-pipeline jobs, `azure-policy:<id>` for Azure DevOps branch policy
 * evaluations (including build validation), and `azure-status:<id>` for
 * Azure DevOps pull request statuses.
 */
export type PrStatusCheckDiagnosticSource =
  | "actions-job"
  | "status"
  | "gitlab-job"
  | "azure-policy"
  | "azure-status"
  | "unknown"

export type PrStatusCheckLogFetch =
  | {
      readonly _tag: "ok"
      readonly excerpt: string
      readonly localPath: string | null
    }
  | {
      readonly _tag: "unavailable"
      readonly reason: string
    }

/**
 * Harness-owned evidence for one red PR Status Check handed to Investigate.
 */
export interface PrStatusCheckDiagnostic {
  readonly externalId: string
  readonly name: string
  readonly source: PrStatusCheckDiagnosticSource
  readonly htmlUrl: string | null
  readonly logFetch: PrStatusCheckLogFetch
}

export interface PrStatusCheckDiagnosticsRequest {
  readonly externalId: string
  readonly name: string
}

export interface PrStatusCheckDiagnosticsOptions {
  /**
   * When set, successful log downloads are written under this directory and
   * `logFetch.localPath` points at the file.
   */
  readonly logDirectory?: string
  /** Max characters kept in `logFetch.excerpt` (tail of the log). */
  readonly maxExcerptChars?: number
}

export type PullRequestMergeability = "mergeable" | "conflicting" | "unknown"

export type PullRequestCheckStatus = (
  | {
      /** An execution has started and has not finished. */
      readonly _tag: "pending"
      readonly terminalChecks: readonly TerminalPrStatusCheck[]
    }
  | {
      /**
       * A required status context has not reported an execution (GitHub
       * EXPECTED). Distinct from a started Pending execution.
       */
      readonly _tag: "expected"
      readonly terminalChecks: readonly TerminalPrStatusCheck[]
    }
  | { readonly _tag: "no_checks" }
  | {
      readonly _tag: "succeeded"
      readonly terminalChecks: readonly TerminalPrStatusCheck[]
    }
  | {
      readonly _tag: "failed"
      readonly terminalChecks: readonly TerminalPrStatusCheck[]
    }
  | { readonly _tag: "closed" }
) & {
  readonly mergeability: PullRequestMergeability
  readonly baseRefName: string | null
  /**
   * When the current PR head commit was pushed, or null when GitHub omitted a
   * valid head-commit push time matching the current head.
   */
  readonly headPushedAt: Date | null
  /**
   * Current PR head commit OID, or null when GitHub omitted a valid head SHA.
   * Used to scope automated-review rerun budgets and Check-Start timing.
   */
  readonly headSha: string | null
  /**
   * When the pull request was created, or null when GitHub omitted a valid
   * creation time.
   */
  readonly createdAt: Date | null
  /**
   * Whether the pull request is a draft, or null when GitHub omitted the field.
   */
  readonly isDraft: boolean | null
}

/**
 * Identity a Repository uses to talk to its Forge. Shared by GitHub, GitLab,
 * and Azure DevOps service methods.
 */
export interface ForgeRepository {
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
}

/**
 * How Issue reconciliation scopes Ready-labeled Issues by author. `includeAll`
 * is the Include all Issue Authors setting; otherwise identity is the Operator
 * Forge User resolved for this attempt.
 */
export type IssueAuthorScope =
  | { readonly includeAll: true }
  | { readonly includeAll: false; readonly operatorLogin: string }

export type GitHubIssueState = "OPEN" | "CLOSED"

export interface GitHubIssueReference {
  readonly number: number
  readonly url: string
  readonly nativeId: string
  readonly displayId: string
}

export type GitHubPullRequestLifecycleState = "OPEN" | "MERGED" | "CLOSED"

/**
 * Lifecycle state of the pull request on a head ref, or not found.
 * Distinct from check rollup: used to detect human merge/close outcomes.
 */
export type PullRequestLifecycleStatus =
  | { readonly _tag: "open" }
  | { readonly _tag: "merged"; readonly number?: number }
  | { readonly _tag: "closed" }
  | { readonly _tag: "not_found" }

export type MergeRevalidationReason =
  | "head_changed"
  | "checks_not_green"
  | "mergeability_changed"

/**
 * Options for a Forge merge mutation. Always after the Check-Start Deadline
 * accepts an absent/`no_checks` aggregate; EXPECTED, pending, and failed still
 * block. Classify and omitted options stay fail-closed on `no_checks`.
 */
export type MergePullRequestOptions = {
  readonly pullRequestNumber?: number
  readonly acceptNoChecks?: boolean
}

/**
 * Input for creating a draft pull/merge request. The caller must already
 * have pushed `headRefName`. `baseRefName` is optional; each Forge uses its
 * default branch when omitted.
 */
export interface CreateDraftPullRequestInput {
  readonly headRefName: string
  readonly title: string
  readonly body: string
  readonly baseRefName?: string
}

/**
 * Title and body applied to an existing open draft pull/merge request.
 * Non-draft open PRs/MRs are left unchanged.
 */
export interface UpdateDraftPullRequestCopyInput {
  readonly title: string
  readonly body: string
}

/** Domain result of a merge attempt; request/response failures remain errors. */
export type MergePullRequestResult =
  | { readonly _tag: "merged"; readonly number?: number }
  | {
      readonly _tag: "revalidation"
      readonly reason: MergeRevalidationReason
      readonly message: string
    }
  | {
      readonly _tag: "needs_human"
      readonly reason:
        | "closed_unmerged"
        | "merge_rejected"
        | "missing_successful_checks"
      readonly message: string
    }

export interface GitHubPullRequestReference {
  readonly number: number
  readonly repository: string
  readonly state: GitHubPullRequestLifecycleState
  readonly isDraft: boolean
  readonly sourceBranch?: string | null
  readonly sourceRepository?: string | null
}

export interface GitHubIssueParent extends GitHubIssueReference {
  readonly state: GitHubIssueState
  readonly isReadyLabeled: boolean
}

export interface ReadyLabeledIssue {
  readonly number: number
  /**
   * Tracker-native identity. Forge Issues use the issue number as text;
   * Linear supplies a UUID distinct from the display key.
   */
  readonly nativeId: string
  /** Human-readable identifier such as `ENG-123`. Distinct from native identity. */
  readonly displayId: string
  readonly title: string
  readonly body: string
  readonly url: string
  readonly createdAt: Date
  readonly state: GitHubIssueState
  /** An open GitHub Issue in the native Backlog category. */
  readonly isBacklog?: true
  /** GitHub login of the Issue Author when provided; otherwise null. */
  readonly author: string | null
  readonly parent: GitHubIssueParent | null
  readonly parentPosition: number | null
  readonly hasChildren: boolean
  readonly hierarchySupported: boolean
  readonly blockedBy: readonly GitHubIssueReference[]
  readonly closingPullRequests: readonly GitHubPullRequestReference[]
}
