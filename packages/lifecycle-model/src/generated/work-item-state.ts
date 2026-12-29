// This file is generated from ontology/rfa.ttl.
// Run `bunx nx run lifecycle-model:generate` to update it.

import { Duration, Schema } from "effect"

export const OPERATIONAL_LIFECYCLE_STEPS = [
  "assess_changes",
  "close_issue",
  "commit",
  "create_pr",
  "create_worktree",
  "decide_pr_merge",
  "implement",
  "install_dependencies",
  "investigate_pr_status_checks",
  "local_cleanup",
  "mark_pr_ready_for_review",
  "merge_pr",
  "pre_commit",
  "resolve_pr_merge_conflict",
  "review",
  "validate_spec",
  "watch_pr_status_checks",
] as const

export const OperationalLifecycleStep = Schema.Literals(
  OPERATIONAL_LIFECYCLE_STEPS,
)
export type OperationalLifecycleStep =
  typeof OperationalLifecycleStep.Type

export const TERMINAL_WORK_ITEM_STATES = [
  "abandoned",
  "complete",
  "failed",
  "needs_human",
] as const

export const TerminalWorkItemState = Schema.Literals(
  TERMINAL_WORK_ITEM_STATES,
)
export type TerminalWorkItemState = typeof TerminalWorkItemState.Type

export const WORK_ITEM_STATES = [
  ...OPERATIONAL_LIFECYCLE_STEPS,
  ...TERMINAL_WORK_ITEM_STATES,
] as const

export const WorkItemState = Schema.Literals(WORK_ITEM_STATES)
export type WorkItemState = typeof WorkItemState.Type

export const STEP_RUN_REASONS = [
  "abandoned",
  "agent_backend_auth_rejected",
  "agent_backend_unavailable",
  "agent_fallback",
  "agent_model_not_in_catalog",
  "build_model_not_configured",
  "commit_hooks",
  "commit_repair",
  "copy_generation",
  "decision_needed",
  "forge_auth_rejected",
  "github_throttled",
  "green-no-review-evidence",
  "handler_defect",
  "handler_failed",
  "interrupted",
  "issue_closed_pr_closed_unmerged",
  "issue_closed_while_pr_open",
  "merge_assessment_resume",
  "merge_revalidation",
  "missing_successful_checks",
  "native",
  "paused",
  "pr_merged",
  "pr_status_checks_unresolved",
  "provider_recovery_exhausted",
  "remote_checkout_lost",
  "reset",
  "review_accepted",
  "review_applying_findings",
  "review_assessing_rerun",
  "review_cleared",
  "review_deferred",
  "review_pre_commit",
  "review_reviewing",
  "thinking_level_not_in_catalog",
  "timeout",
  "transient_provider_error",
  "waiting_for_agent_turn",
  "waiting_for_local_capacity",
  "waiting_for_spec_hierarchy",
  "worker_restarted",
] as const

export const StepRunReason = Schema.Literals(STEP_RUN_REASONS)
export type StepRunReason = typeof StepRunReason.Type

export const STEP_RUN_REASON = {
  /** The Step Run was cancelled because the operator abandoned the Work Item. */
  abandoned: "abandoned",
  /** An Agent Turn failed because the backend provider rejected credentials as missing, expired, or invalid. */
  agentBackendAuthRejected: "agent_backend_auth_rejected",
  /** An agent-dependent step is blocked because the Active Agent Backend is unavailable. */
  agentBackendUnavailable: "agent_backend_unavailable",
  /** A conditionally agent-using step completed via one repair Agent Turn after the native path did not establish the postcondition. */
  agentFallback: "agent_fallback",
  /** An agent-dependent step is blocked because the resolved Agent Model is absent from the Agent Backend's current Ready catalog. Rejected before the backend CLI is spawned. */
  agentModelNotInCatalog: "agent_model_not_in_catalog",
  /** An agent-dependent step is blocked because no build Agent Model is configured. */
  buildModelNotConfigured: "build_model_not_configured",
  /** Mid-run: Commit is running the native git commit attempt, including repository hooks. */
  commitHooks: "commit_hooks",
  /** Mid-run: Commit is repairing a failed native commit via Agent Repair Fallback. */
  commitRepair: "commit_repair",
  /** Mid-run: Commit is generating shared publication copy via an Agent Turn before the native git commit attempt. */
  copyGeneration: "copy_generation",
  /** The Step Run stopped because the agent reported an unresolved scope or operator decision. The Work Item parks as Needs Human and Attention shows Decision needed. Explicit Resume continues Validate Spec for Spec Validation or Implement for implementation, in the same session. Not a failure and not Retry. Distinct from a Decide PR Merge handoff, whose Resume re-enters Decide PR Merge. */
  decisionNeeded: "decision_needed",
  /** The Step Run ended because the Forge rejected credentials or permission with HTTP 401 or 403. Deterministic; not retryable and does not consume Autonomous Retry Budget. */
  forgeAuthRejected: "forge_auth_rejected",
  /** Watch PR Status Checks stopped cleanly at GitHub's explicit retry time. */
  githubThrottled: "github_throttled",
  /** A green-only Status Check Handoff completed without an Agent Turn because harness-owned GitHub observation found no positive automated-review evidence. */
  greenNoReviewEvidence: "green-no-review-evidence",
  /** The Step Run ended because the Lifecycle Step handler threw a defect rather than a typed failure. */
  handlerDefect: "handler_defect",
  /** The Step Run ended because the Lifecycle Step handler failed with a typed or unexpected error. */
  handlerFailed: "handler_failed",
  /** The Step Run was stopped before completion by an operator or harness interrupt. */
  interrupted: "interrupted",
  /** A successful Step Run stopped because Issue revalidation found the Issue closed or missing and the Work Item PR was closed without merge. The Work Item is paused for an operator Start, Abandon, or Reset decision. */
  issueClosedPrClosedUnmerged: "issue_closed_pr_closed_unmerged",
  /** A successful Step Run stopped because Issue revalidation found the Issue closed or missing while a Work Item PR is still open or PR status was indeterminate. The Work Item is paused for operator Start after reopen. */
  issueClosedWhilePrOpen: "issue_closed_while_pr_open",
  /** Explicit operator Resume of a Decide PR Merge Needs Human handoff. Continues Decide PR Merge in the existing session. Not a Merge Policy override, not Retry, and not authorization to merge. */
  mergeAssessmentResume: "merge_assessment_resume",
  /** A successful Merge PR run that returned to Watch PR Status Checks for fresh validation. */
  mergeRevalidation: "merge_revalidation",
  /** Autonomous merge stopped because the Forge reported no successful status-check aggregate by the deadline. */
  missingSuccessfulChecks: "missing_successful_checks",
  /** A conditionally agent-using step completed via the harness-owned native path with no Agent Turn. */
  native: "native",
  /** The Step Run stopped because the Work Item was paused. */
  paused: "paused",
  /** Confirmed Work Item PR merge outcome, used when a Step Run is cancelled because the PR merged before it finished, or a successful Step Run advances to local cleanup after Issue revalidation finds the Issue closed or missing and the owned PR already merged. */
  prMerged: "pr_merged",
  /** Watch PR Status Checks stopped because the status-check observation did not resolve. */
  prStatusChecksUnresolved: "pr_status_checks_unresolved",
  /** Automatic Provider Recovery stopped because elapsed waiting from the episode start exceeded the configured maximum. The Session and worktree are retained for explicit Retry. */
  providerRecoveryExhausted: "provider_recovery_exhausted",
  /** The Step Run needed the remote checkout of an Implement Remotely Work Item, but its machine has ended, so unpushed work is lost, or its machine or the deployed worker image is too old to receive the current GitHub login, so unpushed work is lost once the checkout is replaced. Session history and pushed commits remain. Only an explicit Retry may replace the checkout; Autonomous Retry does not. */
  remoteCheckoutLost: "remote_checkout_lost",
  /** The Step Run was cancelled because the operator reset the Work Item. */
  reset: "reset",
  /** A successful Review that accepted low-severity remediation without a full rerun. */
  reviewAccepted: "review_accepted",
  /** Mid-run: Review is applying findings with the build model. */
  reviewApplyingFindings: "review_applying_findings",
  /** Mid-run: Review is assessing whether low-severity remediation needs a rerun. */
  reviewAssessingRerun: "review_assessing_rerun",
  /** A successful Review that cleared all findings of any reported severity with evidence and without product changes. */
  reviewCleared: "review_cleared",
  /** A successful Review that deferred findings and advanced to Commit. */
  reviewDeferred: "review_deferred",
  /** Mid-run: Review is re-running Pre-Commit after FIXED before re-review. */
  reviewPreCommit: "review_pre_commit",
  /** Mid-run: Review is running the reviewing Agent Turn. */
  reviewReviewing: "review_reviewing",
  /** An agent-dependent step is blocked because the resolved Thinking Level is not advertised by the governing Agent Model's current catalog entry. Rejected before the backend CLI is spawned. */
  thinkingLevelNotInCatalog: "thinking_level_not_in_catalog",
  /** The Step Run ended because the Lifecycle Step exceeded its configured timeout budget: an aggregate maximum duration, or for Review a no-progress interval without a completed checkpoint. */
  timeout: "timeout",
  /** The Step Run ended because the Agent Backend classified a temporary provider capacity, rate-limit, or server error. Provider Recovery may schedule another attempt of the same Lifecycle Step; this does not consume Autonomous Retry Budget. */
  transientProviderError: "transient_provider_error",
  /** Waiting for model capacity because maxConcurrentAgentTurns is reached. A Step Run still waiting for its first capacity stays Queued; a later wait is mid-run. */
  waitingForAgentTurn: "waiting_for_agent_turn",
  /** Waiting for local machine capacity because maxConcurrentWorkItems is reached. A Step Run still waiting for its first capacity stays Queued; a later wait is mid-run. */
  waitingForLocalCapacity: "waiting_for_local_capacity",
  /** Validate Spec did not start an Agent Turn because the original Issue Tracker did not confirm a complete, nonempty, closed hierarchy. Take no capacity and wait for a new all-closed observation. */
  waitingForSpecHierarchy: "waiting_for_spec_hierarchy",
  /** The prior harness or job-worker process ended while the Step Run was still Running. */
  workerRestarted: "worker_restarted",
} as const satisfies Record<string, StepRunReason>

export type StepRunReasonCode = (typeof STEP_RUN_REASON)[keyof typeof STEP_RUN_REASON]

export const STEP_RUN_REASON_DEFINITIONS = {
  abandoned: "The Step Run was cancelled because the operator abandoned the Work Item.",
  agent_backend_auth_rejected: "An Agent Turn failed because the backend provider rejected credentials as missing, expired, or invalid.",
  agent_backend_unavailable: "An agent-dependent step is blocked because the Active Agent Backend is unavailable.",
  agent_fallback: "A conditionally agent-using step completed via one repair Agent Turn after the native path did not establish the postcondition.",
  agent_model_not_in_catalog: "An agent-dependent step is blocked because the resolved Agent Model is absent from the Agent Backend's current Ready catalog. Rejected before the backend CLI is spawned.",
  build_model_not_configured: "An agent-dependent step is blocked because no build Agent Model is configured.",
  commit_hooks: "Mid-run: Commit is running the native git commit attempt, including repository hooks.",
  commit_repair: "Mid-run: Commit is repairing a failed native commit via Agent Repair Fallback.",
  copy_generation: "Mid-run: Commit is generating shared publication copy via an Agent Turn before the native git commit attempt.",
  decision_needed: "The Step Run stopped because the agent reported an unresolved scope or operator decision. The Work Item parks as Needs Human and Attention shows Decision needed. Explicit Resume continues Validate Spec for Spec Validation or Implement for implementation, in the same session. Not a failure and not Retry. Distinct from a Decide PR Merge handoff, whose Resume re-enters Decide PR Merge.",
  forge_auth_rejected: "The Step Run ended because the Forge rejected credentials or permission with HTTP 401 or 403. Deterministic; not retryable and does not consume Autonomous Retry Budget.",
  github_throttled: "Watch PR Status Checks stopped cleanly at GitHub's explicit retry time.",
  "green-no-review-evidence": "A green-only Status Check Handoff completed without an Agent Turn because harness-owned GitHub observation found no positive automated-review evidence.",
  handler_defect: "The Step Run ended because the Lifecycle Step handler threw a defect rather than a typed failure.",
  handler_failed: "The Step Run ended because the Lifecycle Step handler failed with a typed or unexpected error.",
  interrupted: "The Step Run was stopped before completion by an operator or harness interrupt.",
  issue_closed_pr_closed_unmerged: "A successful Step Run stopped because Issue revalidation found the Issue closed or missing and the Work Item PR was closed without merge. The Work Item is paused for an operator Start, Abandon, or Reset decision.",
  issue_closed_while_pr_open: "A successful Step Run stopped because Issue revalidation found the Issue closed or missing while a Work Item PR is still open or PR status was indeterminate. The Work Item is paused for operator Start after reopen.",
  merge_assessment_resume: "Explicit operator Resume of a Decide PR Merge Needs Human handoff. Continues Decide PR Merge in the existing session. Not a Merge Policy override, not Retry, and not authorization to merge.",
  merge_revalidation: "A successful Merge PR run that returned to Watch PR Status Checks for fresh validation.",
  missing_successful_checks: "Autonomous merge stopped because the Forge reported no successful status-check aggregate by the deadline.",
  native: "A conditionally agent-using step completed via the harness-owned native path with no Agent Turn.",
  paused: "The Step Run stopped because the Work Item was paused.",
  pr_merged: "Confirmed Work Item PR merge outcome, used when a Step Run is cancelled because the PR merged before it finished, or a successful Step Run advances to local cleanup after Issue revalidation finds the Issue closed or missing and the owned PR already merged.",
  pr_status_checks_unresolved: "Watch PR Status Checks stopped because the status-check observation did not resolve.",
  provider_recovery_exhausted: "Automatic Provider Recovery stopped because elapsed waiting from the episode start exceeded the configured maximum. The Session and worktree are retained for explicit Retry.",
  remote_checkout_lost: "The Step Run needed the remote checkout of an Implement Remotely Work Item, but its machine has ended, so unpushed work is lost, or its machine or the deployed worker image is too old to receive the current GitHub login, so unpushed work is lost once the checkout is replaced. Session history and pushed commits remain. Only an explicit Retry may replace the checkout; Autonomous Retry does not.",
  reset: "The Step Run was cancelled because the operator reset the Work Item.",
  review_accepted: "A successful Review that accepted low-severity remediation without a full rerun.",
  review_applying_findings: "Mid-run: Review is applying findings with the build model.",
  review_assessing_rerun: "Mid-run: Review is assessing whether low-severity remediation needs a rerun.",
  review_cleared: "A successful Review that cleared all findings of any reported severity with evidence and without product changes.",
  review_deferred: "A successful Review that deferred findings and advanced to Commit.",
  review_pre_commit: "Mid-run: Review is re-running Pre-Commit after FIXED before re-review.",
  review_reviewing: "Mid-run: Review is running the reviewing Agent Turn.",
  thinking_level_not_in_catalog: "An agent-dependent step is blocked because the resolved Thinking Level is not advertised by the governing Agent Model's current catalog entry. Rejected before the backend CLI is spawned.",
  timeout: "The Step Run ended because the Lifecycle Step exceeded its configured timeout budget: an aggregate maximum duration, or for Review a no-progress interval without a completed checkpoint.",
  transient_provider_error: "The Step Run ended because the Agent Backend classified a temporary provider capacity, rate-limit, or server error. Provider Recovery may schedule another attempt of the same Lifecycle Step; this does not consume Autonomous Retry Budget.",
  waiting_for_agent_turn: "Waiting for model capacity because maxConcurrentAgentTurns is reached. A Step Run still waiting for its first capacity stays Queued; a later wait is mid-run.",
  waiting_for_local_capacity: "Waiting for local machine capacity because maxConcurrentWorkItems is reached. A Step Run still waiting for its first capacity stays Queued; a later wait is mid-run.",
  waiting_for_spec_hierarchy: "Validate Spec did not start an Agent Turn because the original Issue Tracker did not confirm a complete, nonempty, closed hierarchy. Take no capacity and wait for a new all-closed observation.",
  worker_restarted: "The prior harness or job-worker process ended while the Step Run was still Running.",
} as const satisfies Record<StepRunReason, string>

export type LifecycleStepPropertyMap<Value> = {
  readonly [Step in OperationalLifecycleStep]: Value
}

export const LIFECYCLE_STEP_AGENT_FREE = {
  assess_changes: false,
  close_issue: true,
  commit: false,
  create_pr: false,
  create_worktree: true,
  decide_pr_merge: false,
  implement: false,
  install_dependencies: false,
  investigate_pr_status_checks: false,
  local_cleanup: true,
  mark_pr_ready_for_review: false,
  merge_pr: true,
  pre_commit: false,
  resolve_pr_merge_conflict: false,
  review: false,
  validate_spec: false,
  watch_pr_status_checks: true,
} as const satisfies LifecycleStepPropertyMap<boolean>

export type LifecycleMaxDurations =
  LifecycleStepPropertyMap<Duration.Duration>

export const DEFAULT_LIFECYCLE_MAX_DURATIONS = {
  assess_changes: Duration.millis(3600000),
  close_issue: Duration.millis(300000),
  commit: Duration.millis(1800000),
  create_pr: Duration.millis(600000),
  create_worktree: Duration.millis(300000),
  decide_pr_merge: Duration.millis(900000),
  implement: Duration.millis(7200000),
  install_dependencies: Duration.millis(900000),
  investigate_pr_status_checks: Duration.millis(7200000),
  local_cleanup: Duration.millis(300000),
  mark_pr_ready_for_review: Duration.millis(300000),
  merge_pr: Duration.millis(300000),
  pre_commit: Duration.millis(7200000),
  resolve_pr_merge_conflict: Duration.millis(7200000),
  review: Duration.millis(3600000),
  validate_spec: Duration.millis(7200000),
  watch_pr_status_checks: Duration.millis(300000),
} satisfies LifecycleMaxDurations

export const LIFECYCLE_STEP_RETRYABLE = {
  assess_changes: true,
  close_issue: true,
  commit: true,
  create_pr: true,
  create_worktree: true,
  decide_pr_merge: true,
  implement: true,
  install_dependencies: true,
  investigate_pr_status_checks: true,
  local_cleanup: true,
  mark_pr_ready_for_review: true,
  merge_pr: true,
  pre_commit: true,
  resolve_pr_merge_conflict: true,
  review: true,
  validate_spec: true,
  watch_pr_status_checks: true,
} as const satisfies LifecycleStepPropertyMap<boolean>

export const isAgentFreeLifecycleStep = (step: string): boolean =>
  Object.hasOwn(LIFECYCLE_STEP_AGENT_FREE, step) &&
  LIFECYCLE_STEP_AGENT_FREE[step as OperationalLifecycleStep]

export const isAgentDependentLifecycleStep = (step: string): boolean =>
  !isAgentFreeLifecycleStep(step)

export interface LifecycleTransition {
  readonly from: WorkItemState
  readonly to: WorkItemState
  readonly guard: string
  readonly reasonCode: StepRunReason
}

export const LIFECYCLE_TRANSITIONS = [
  {
    from: "assess_changes",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "assess_changes",
    to: "close_issue",
    guard: "no_change_outcome",
    reasonCode: "native",
  },
  {
    from: "assess_changes",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "assess_changes",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "assess_changes",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "assess_changes",
    to: "local_cleanup",
    guard: "no_change_outcome",
    reasonCode: "native",
  },
  {
    from: "assess_changes",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "assess_changes",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "assess_changes",
    to: "needs_human",
    guard: "decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "assess_changes",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "assess_changes",
    to: "pre_commit",
    guard: "changes_detected",
    reasonCode: "native",
  },
  {
    from: "close_issue",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "close_issue",
    to: "complete",
    guard: "spec_parent_closed",
    reasonCode: "native",
  },
  {
    from: "close_issue",
    to: "complete",
    guard: "spec_parent_reopened_since_validation",
    reasonCode: "native",
  },
  {
    from: "close_issue",
    to: "failed",
    guard: "close_issue_eligibility_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "close_issue",
    to: "local_cleanup",
    guard: "issue_closed",
    reasonCode: "native",
  },
  {
    from: "close_issue",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "close_issue",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "close_issue",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "close_issue",
    to: "validate_spec",
    guard: "spec_hierarchy_changed_since_validation",
    reasonCode: "native",
  },
  {
    from: "commit",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "commit",
    to: "close_issue",
    guard: "no_change_outcome",
    reasonCode: "native",
  },
  {
    from: "commit",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "commit",
    to: "create_pr",
    guard: "agent_fallback_completion",
    reasonCode: "agent_fallback",
  },
  {
    from: "commit",
    to: "create_pr",
    guard: "native_completion",
    reasonCode: "native",
  },
  {
    from: "commit",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "commit",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "commit",
    to: "local_cleanup",
    guard: "no_change_outcome",
    reasonCode: "native",
  },
  {
    from: "commit",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "commit",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "commit",
    to: "needs_human",
    guard: "decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "commit",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "create_pr",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "create_pr",
    to: "close_issue",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "create_pr",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "create_pr",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "create_pr",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "create_pr",
    to: "local_cleanup",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "create_pr",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "create_pr",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "create_pr",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "create_pr",
    to: "watch_pr_status_checks",
    guard: "agent_fallback_completion",
    reasonCode: "agent_fallback",
  },
  {
    from: "create_pr",
    to: "watch_pr_status_checks",
    guard: "native_completion",
    reasonCode: "native",
  },
  {
    from: "create_worktree",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "create_worktree",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "create_worktree",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "create_worktree",
    to: "failed",
    guard: "blocked_issue_became_invalid",
    reasonCode: "handler_failed",
  },
  {
    from: "create_worktree",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "create_worktree",
    to: "install_dependencies",
    guard: "step_succeeded",
    reasonCode: "native",
  },
  {
    from: "create_worktree",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "create_worktree",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "create_worktree",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "create_worktree",
    to: "validate_spec",
    guard: "spec_validation_checkout_ready",
    reasonCode: "native",
  },
  {
    from: "create_worktree",
    to: "watch_pr_status_checks",
    guard: "remote_checkout_replaced_with_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "create_worktree",
    to: "watch_pr_status_checks",
    guard: "retry_remote_checkout_lost_with_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "decide_pr_merge",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "decide_pr_merge",
    to: "close_issue",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "decide_pr_merge",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "decide_pr_merge",
    to: "create_worktree",
    guard: "retried_step_needs_lost_remote_checkout",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "decide_pr_merge",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "decide_pr_merge",
    to: "local_cleanup",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "decide_pr_merge",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "decide_pr_merge",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "decide_pr_merge",
    to: "merge_pr",
    guard: "always_merge_mode_defensive_route",
    reasonCode: "native",
  },
  {
    from: "decide_pr_merge",
    to: "merge_pr",
    guard: "clanker_merge_decision",
    reasonCode: "native",
  },
  {
    from: "decide_pr_merge",
    to: "needs_human",
    guard: "human_merge_decision",
    reasonCode: "handler_failed",
  },
  {
    from: "decide_pr_merge",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "decide_pr_merge",
    to: "watch_pr_status_checks",
    guard: "retry_remote_checkout_lost_with_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "failed",
    to: "assess_changes",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "close_issue",
    guard: "retry_issue_reopened_after_close_issue_eligibility_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "commit",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "create_pr",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "create_worktree",
    guard: "retry_issue_reopened_no_prior_step_run",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "implement",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "install_dependencies",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "pre_commit",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "review",
    guard: "retry_issue_reopened_after_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "failed",
    to: "watch_pr_status_checks",
    guard: "retry_unresolved_status_checks",
    reasonCode: "pr_status_checks_unresolved",
  },
  {
    from: "implement",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "implement",
    to: "assess_changes",
    guard: "step_succeeded",
    reasonCode: "native",
  },
  {
    from: "implement",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "implement",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "implement",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "implement",
    to: "implement",
    guard: "ci_repair_retry_pending",
    reasonCode: "native",
  },
  {
    from: "implement",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "implement",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "implement",
    to: "needs_human",
    guard: "decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "implement",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "install_dependencies",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "install_dependencies",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "install_dependencies",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "install_dependencies",
    to: "implement",
    guard: "step_succeeded",
    reasonCode: "native",
  },
  {
    from: "install_dependencies",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "install_dependencies",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "install_dependencies",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "investigate_pr_status_checks",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "investigate_pr_status_checks",
    to: "close_issue",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "investigate_pr_status_checks",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "investigate_pr_status_checks",
    to: "create_worktree",
    guard: "retried_step_needs_lost_remote_checkout",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "investigate_pr_status_checks",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "investigate_pr_status_checks",
    to: "local_cleanup",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "investigate_pr_status_checks",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "investigate_pr_status_checks",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "investigate_pr_status_checks",
    to: "needs_human",
    guard: "handoff_needs_human",
    reasonCode: "handler_failed",
  },
  {
    from: "investigate_pr_status_checks",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "investigate_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "green_without_review_evidence",
    reasonCode: "green-no-review-evidence",
  },
  {
    from: "investigate_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "handoff_processed",
    reasonCode: "native",
  },
  {
    from: "investigate_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "replacement_checks_triggered",
    reasonCode: "native",
  },
  {
    from: "investigate_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "retry_remote_checkout_lost_with_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "local_cleanup",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "local_cleanup",
    to: "complete",
    guard: "local_cleanup_succeeded",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "close_issue",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "decide_pr_merge",
    guard: "settled_non_failing_ordinary_merge_mode",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "investigate_pr_status_checks",
    guard: "reobserved_status_check_handoff",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "local_cleanup",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "merge_pr",
    guard: "settled_non_failing_successful_always_merge_mode",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "needs_human",
    guard: "autonomous_merge_without_successful_checks",
    reasonCode: "missing_successful_checks",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "needs_human",
    guard: "reobserved_closed_pull_request",
    reasonCode: "handler_failed",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "resolve_pr_merge_conflict",
    guard: "reobserved_merge_conflict",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "watch_pr_status_checks",
    guard: "agent_fallback_completion",
    reasonCode: "agent_fallback",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "watch_pr_status_checks",
    guard: "failed_or_pending_ready_phase_checks",
    reasonCode: "native",
  },
  {
    from: "mark_pr_ready_for_review",
    to: "watch_pr_status_checks",
    guard: "ready_phase_wait_enabled",
    reasonCode: "native",
  },
  {
    from: "merge_pr",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "merge_pr",
    to: "close_issue",
    guard: "owned_pull_request_merge_observed_at_revalidation",
    reasonCode: "pr_merged",
  },
  {
    from: "merge_pr",
    to: "close_issue",
    guard: "pull_request_merged",
    reasonCode: "native",
  },
  {
    from: "merge_pr",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "merge_pr",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "merge_pr",
    to: "local_cleanup",
    guard: "owned_pull_request_merge_observed_at_revalidation",
    reasonCode: "pr_merged",
  },
  {
    from: "merge_pr",
    to: "local_cleanup",
    guard: "pull_request_merged",
    reasonCode: "native",
  },
  {
    from: "merge_pr",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "merge_pr",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "merge_pr",
    to: "needs_human",
    guard: "autonomous_merge_without_successful_checks",
    reasonCode: "missing_successful_checks",
  },
  {
    from: "merge_pr",
    to: "needs_human",
    guard: "merge_needs_human",
    reasonCode: "handler_failed",
  },
  {
    from: "merge_pr",
    to: "needs_human",
    guard: "merge_revalidation_limit_exhausted",
    reasonCode: "merge_revalidation",
  },
  {
    from: "merge_pr",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "merge_pr",
    to: "watch_pr_status_checks",
    guard: "merge_revalidation_within_limit",
    reasonCode: "merge_revalidation",
  },
  {
    from: "needs_human",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "needs_human",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "needs_human",
    to: "decide_pr_merge",
    guard: "resume_merge_assessment",
    reasonCode: "merge_assessment_resume",
  },
  {
    from: "needs_human",
    to: "implement",
    guard: "resume_decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "needs_human",
    to: "investigate_pr_status_checks",
    guard: "retry_status_check_handoff",
    reasonCode: "handler_failed",
  },
  {
    from: "needs_human",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "needs_human",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "needs_human",
    to: "resolve_pr_merge_conflict",
    guard: "refresh_observed_merge_conflict",
    reasonCode: "native",
  },
  {
    from: "needs_human",
    to: "review",
    guard: "retry_review_fix_limit",
    reasonCode: "handler_failed",
  },
  {
    from: "needs_human",
    to: "validate_spec",
    guard: "operator_resumes_spec_validation_decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "needs_human",
    to: "watch_pr_status_checks",
    guard: "refresh_observed_merge_conflict_cleared",
    reasonCode: "native",
  },
  {
    from: "needs_human",
    to: "watch_pr_status_checks",
    guard: "retry_missing_successful_checks",
    reasonCode: "missing_successful_checks",
  },
  {
    from: "pre_commit",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "pre_commit",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "pre_commit",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "pre_commit",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "pre_commit",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "pre_commit",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "pre_commit",
    to: "needs_human",
    guard: "decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "pre_commit",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "pre_commit",
    to: "review",
    guard: "step_succeeded",
    reasonCode: "native",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "close_issue",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "create_worktree",
    guard: "retried_step_needs_lost_remote_checkout",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "local_cleanup",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "needs_human",
    guard: "conflict_needs_human",
    reasonCode: "handler_failed",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "watch_pr_status_checks",
    guard: "conflict_processed",
    reasonCode: "native",
  },
  {
    from: "resolve_pr_merge_conflict",
    to: "watch_pr_status_checks",
    guard: "retry_remote_checkout_lost_with_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "review",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "review",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "review",
    to: "commit",
    guard: "review_accepted",
    reasonCode: "review_accepted",
  },
  {
    from: "review",
    to: "commit",
    guard: "review_cleared",
    reasonCode: "review_cleared",
  },
  {
    from: "review",
    to: "commit",
    guard: "review_completed",
    reasonCode: "native",
  },
  {
    from: "review",
    to: "commit",
    guard: "review_deferred",
    reasonCode: "review_deferred",
  },
  {
    from: "review",
    to: "create_worktree",
    guard: "retry_remote_checkout_lost_without_pr",
    reasonCode: "remote_checkout_lost",
  },
  {
    from: "review",
    to: "failed",
    guard: "issue_revalidation_failed",
    reasonCode: "handler_failed",
  },
  {
    from: "review",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "review",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "review",
    to: "needs_human",
    guard: "decision_needed",
    reasonCode: "decision_needed",
  },
  {
    from: "review",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "review",
    to: "needs_human",
    guard: "review_needs_human",
    reasonCode: "handler_failed",
  },
  {
    from: "validate_spec",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "validate_spec",
    to: "close_issue",
    guard: "passing_spec_findings_recorded",
    reasonCode: "native",
  },
  {
    from: "validate_spec",
    to: "complete",
    guard: "spec_findings_recorded",
    reasonCode: "native",
  },
  {
    from: "validate_spec",
    to: "failed",
    guard: "validation_cannot_continue",
    reasonCode: "handler_failed",
  },
  {
    from: "validate_spec",
    to: "needs_human",
    guard: "material_spec_uncertainty_requires_operator_decision",
    reasonCode: "decision_needed",
  },
  {
    from: "watch_pr_status_checks",
    to: "abandoned",
    guard: "operator_abandon",
    reasonCode: "abandoned",
  },
  {
    from: "watch_pr_status_checks",
    to: "close_issue",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "watch_pr_status_checks",
    to: "close_issue",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "watch_pr_status_checks",
    to: "decide_pr_merge",
    guard: "fallback_ready_ordinary_merge_mode",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "decide_pr_merge",
    guard: "settled_ready_ordinary_merge_mode",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "failed",
    guard: "issue_revalidation_failed_without_owned_pr_stop",
    reasonCode: "handler_failed",
  },
  {
    from: "watch_pr_status_checks",
    to: "investigate_pr_status_checks",
    guard: "status_check_handoff_needed",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "local_cleanup",
    guard: "owned_pull_request_merged",
    reasonCode: "pr_merged",
  },
  {
    from: "watch_pr_status_checks",
    to: "local_cleanup",
    guard: "refresh_observed_issue_no_longer_relevant_without_owned_pr",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "local_cleanup",
    guard: "refresh_observed_merged_work_item_pr",
    reasonCode: "pr_merged",
  },
  {
    from: "watch_pr_status_checks",
    to: "mark_pr_ready_for_review",
    guard: "draft_no_checks_after_start_deadline",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "mark_pr_ready_for_review",
    guard: "green_checks_on_draft",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "merge_pr",
    guard: "fallback_ready_successful_always_merge_mode",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "merge_pr",
    guard: "settled_ready_successful_always_merge_mode",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "needs_human",
    guard: "autonomous_merge_without_successful_checks",
    reasonCode: "missing_successful_checks",
  },
  {
    from: "watch_pr_status_checks",
    to: "needs_human",
    guard: "pull_request_closed",
    reasonCode: "handler_failed",
  },
  {
    from: "watch_pr_status_checks",
    to: "needs_human",
    guard: "refresh_observed_unowned_issue_closing_pull_request",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "resolve_pr_merge_conflict",
    guard: "merge_conflict_observed",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "checks_pending",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "failed_checks_before_deadline_or_unknown_draft_state",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "fallback_unknown_draft_state",
    reasonCode: "native",
  },
  {
    from: "watch_pr_status_checks",
    to: "watch_pr_status_checks",
    guard: "settled_with_unknown_draft_state",
    reasonCode: "native",
  },
] as const satisfies readonly LifecycleTransition[]

export const isDeclaredLifecycleTransition = (
  from: WorkItemState,
  to: WorkItemState,
): boolean =>
  LIFECYCLE_TRANSITIONS.some(
    (transition) => transition.from === from && transition.to === to,
  )

