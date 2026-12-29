import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"
import {
  ActiveAgentBackend,
  type AgentBackendId,
  type AgentBackendProvider,
  type AgentTurnResult,
  type PendingImplementStop,
  agentBackendLabel,
  classifyProviderCredentialText,
  findAgentBackendExitError,
  findAgentBackendNotInstalledError,
  formatTerminalAuthErrorMessage,
  isSelectableAgentBackendId,
} from "@ready-for-agent/agent-backend"
import { AzureDevOpsService } from "@ready-for-agent/azure-devops-service"
import {
  type DatabaseError,
  DbService,
  type IssueRecord,
  RepositoryNotFoundError,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import {
  type PullRequestLifecycleStatus,
  type SpecObservation,
  type StepRunReasonDetail,
  buildReasonDetail,
  formatUserFacingError,
  isDeterministicForgeAuthFailure,
  logErrorAnnotations,
  parseReasonDetail,
  sanitizeUserFacingText,
  serializeReasonDetail,
} from "@ready-for-agent/forge-contract"
import {
  GitHubService,
  type GitHubThrottledError,
  isGitHubThrottledError,
} from "@ready-for-agent/github-service"
import { GitLabService } from "@ready-for-agent/gitlab-service"
import {
  type CompetingIssueClosingPullRequestObservation,
  type IssueSource,
  type IssueTracker,
  OperationalLifecycleStep as OperationalLifecycleStepSchema,
  type WorkItemOrigin,
  type WorkItemPredicateShape,
  competingPullRequestIdentity,
  decodeWorkItemOrigin,
  defaultIssueTrackerForForge,
  evaluateActionableIssue,
  evaluateImplementableIssue,
  evaluateUnfinishedWorkItem,
  formatCompetingIssueClosingPullRequestMessage,
  formatIssueDisplayId,
  isAgentDependentLifecycleStep,
  isForge,
  isIssueTracker,
  persistedIssueIdentity,
  workItemOriginPolicy,
} from "@ready-for-agent/lifecycle-model"
import {
  LinearNotConfiguredError,
  LinearRequestError,
  LinearService,
} from "@ready-for-agent/linear-service"
import {
  type AcknowledgeError,
  EnqueueError,
  InvalidQueueNameError,
  type JobNotFoundError,
  QueueService,
} from "@ready-for-agent/queue-service"
import {
  CurrentCapturedAgentBackendId,
  CurrentStepRun,
  CurrentTurnStopTracker,
  type LimitingResource,
  capacityWaitReason,
  isCapacityWaitReason,
  makeStepRunAdmission,
} from "./capacity-gate.js"
import { captureEffectiveAgentBackend } from "./capture-effective-agent-backend.js"
import {
  ciRepairBaselineEvent,
  recordCiRepairAbandonSuppress,
  recordCiRepairMergeFloor,
  recordCiRepairNoChangeBaseline,
} from "./ci-repair-baseline.js"
import {
  ciRepairRetryDeadline,
  ciRepairRetryProgress,
  ciRepairRetryWaitingForOriginalRun,
  loadCiRepairRetryRequest,
  requestCiRepairRetry,
} from "./ci-repair-retry.js"
import { parseCiRepairFailingRuns } from "./ci-repair-work-item.js"
import {
  type CiRepairWorkItemCreationDeps,
  considerAutomaticCiRepairWorkItem,
  startCiRepairWorkItem,
} from "./ci-repair-work-item-creation.js"
import { CloseIssueEligibilityError } from "./close-issue-errors.js"
import { closePassingSpec } from "./close-passing-spec.js"
import {
  DECISION_NEEDED_FAILURE_CODE,
  type SpecWaiverConfirmation,
  decisionNeededHandlerOutput,
  decisionResumeTarget,
  isDecisionNeededReason,
  parseDecisionNeeded,
  readSpecWaiverOptions,
} from "./decision-needed.js"
import {
  AbandonCleanupError,
  AbandonSpecHistoryError,
  ActiveStepRunExistsError,
  AgentBackendUnavailableError,
  AutonomousRetryDeferredError,
  AutonomousRetryLimitReachedError,
  BuildModelNotConfiguredError,
  type CiRepairDefaultBranchMissingError,
  type CiRepairGateNotClosedError,
  CiRepairNotAvailableError,
  ImplementAllWithAutoMergeNotEligibleError,
  InterruptNotEligibleError,
  InvalidAutonomousRetryLimitError,
  InvalidExecutionProfileError,
  IssueBlockedError,
  IssueIdentityAmbiguousError,
  IssueNotBlockedError,
  IssueNotFoundError,
  IssueNotOpenError,
  LifecycleStepFailedError,
  NeedsHumanHandoffNotEligibleError,
  NonTransactionalQueueError,
  NotAParentIssueError,
  ParentImplementWithPauseNotAllowedError,
  ParentIssueError,
  RemoteExecutionUnavailableError,
  ResetCleanupError,
  ResumeNotEligibleError,
  RetryNotEligibleError,
  SessionIdAmbiguousError,
  SessionIdNotFoundError,
  StepRunNotFoundError,
  UnfinishedWorkItemExistsError,
  UnsupportedIssueHierarchyError,
  WorkItemHasRunningStepError,
  WorkItemLifecycleDatabaseError,
  WorkItemNotFoundError,
  WorkItemTerminalError,
  WorkItemWaitingForBlockersError,
  isRemoteCheckoutLost,
} from "./errors.js"
import { recordStepRunAgentModels } from "./execution-model-provenance.js"
import {
  type ExecutionProfileUpdatePatch,
  type ExplicitWorkItemExecutionProfile,
  type ImplementWithOptionsInput,
  type ImplementWithProfileInput,
  applyExecutionProfileUpdate,
  decodeImplementWithOptions,
  decodeImplementWithProfile,
  resolveExecutionProfileSelection,
  validateExecutionProfileCatalog,
} from "./execution-profile.js"
import { resolveForgeObservation } from "./forge-observation.js"
import {
  ImplementAttempt,
  type ImplementRetry,
  ciObservationChanged,
  digest,
  implementInstructions,
  loadImplementIssue,
  readImplementInputHistory,
  verifyImplementWorktree,
} from "./implement-recovery.js"
import { selectJumpAgentModel } from "./jump-agent-model.js"
import {
  type LifecycleStepContext,
  LifecycleSteps,
  type RunHandlerError,
} from "./lifecycle-steps.js"
import {
  linearMergeCompletionSummary,
  nextStateAfterConfirmedMerge,
  notifyLinearHumanAttention,
} from "./linear-milestones.js"
import {
  type MergePolicy,
  decodeMergeMode,
  decodeMergePolicy,
  decodeWorkItemAutoMergeOverride,
  encodeWorkItemMergePolicyPin,
  isAlwaysNoChecksCarveOut,
  isAutonomousMergePolicy,
  nextStateAfterReadyForMerge,
  resolveEffectiveMergePolicy,
} from "./merge-policy.js"
import { PrStatusChecksUnresolvedError } from "./pr-status-checks.js"
import {
  PreCommitHookFailedError,
  PreCommitStageError,
} from "./pre-commit-errors.js"
import {
  type ProviderRecoveryWakeResult,
  TRANSIENT_PROVIDER_ERROR_REASON,
  applyTransientProviderFailurePlan,
  claimProviderRecoveryWake,
  closeOpenProviderRecovery,
  loadProviderRecoveryEpisode,
  planTransientProviderFailure,
  readProviderRecoveryMaxWaitMs,
  supersedeProviderRecoveryWake,
} from "./provider-recovery.js"
import {
  gateProviderRecoveryProbe,
  noteManualRecoveryProbe,
  reconcileAbandonedProviderRecoveryProbes,
  resumeProviderRecoveryAfterCiHold,
  settleProviderRecoveryCooldown,
} from "./provider-recovery-cooldown.js"
import { PROVIDER_RECOVERY_CLASSIFICATION } from "./provider-recovery-policy.js"
import { readAccountIdFromCause } from "./provider-recovery-scope.js"
import {
  PULL_REQUEST_EVENTS_SAFETY_INTERVAL,
  PullRequestEvents,
} from "./pull-request-events.js"
import {
  type RemoteStatistics,
  type RemoteStatisticsFilter,
  type RemoteUsage,
  loadRemoteStatistics,
  loadRemoteUsage,
} from "./remote-usage.js"
import {
  type AgentModelSelection,
  resolveAgentModelSelection,
  resolveAgentModelsForBackend,
  resolvedSelectionCatalogViolation,
} from "./resolve-agent-models.js"
import {
  formatAcceptedReviewSummary,
  formatDeferredReviewSummary,
  formatReviewNoProgressTimeoutMessage,
} from "./review.js"
import { computeStepTimeoutElapsedMs } from "./step-run-productive-time.js"
import {
  type TimingHistoryFilter,
  type TimingHistoryResult,
  loadTimingHistory,
} from "./timing-history.js"
import { applyCheckedLifecycleTransition } from "./transition-relation-check.js"
import {
  COMPLETED_WORK_ITEMS_DEFAULT_PAGE_SIZE,
  COMPLETED_WORK_ITEMS_MAX_PAGE_SIZE,
  DEFAULT_LIFECYCLE_MAX_DURATIONS,
  JOBS_COMPLETED_WINDOW_MS,
  KANBAN_FAILED_LIMIT,
  LIFECYCLE_JOB_VISIBILITY_GRACE,
  type LifecycleMaxDurations,
  MISSING_SUCCESSFUL_CHECKS_REASON,
  MISSING_SUCCESSFUL_CHECKS_REASON_EXPECTED,
  MISSING_SUCCESSFUL_CHECKS_REASON_NO_CHECKS,
  type MergeMode,
  type OperationalLifecycleStep,
  RETRYABLE_FAILED_WORK_ITEM_CODE,
  type RetryOptions,
  STEP_RUN_REASON,
  type StatusCheckHandoffOutcome,
  type StepRunId,
  type StepRunReasonCode,
  type StepRunRecord,
  StepRunStatus,
  WORK_ITEM_LIFECYCLE_QUEUE,
  type WorkItemId,
  type WorkItemLifecycleConfig,
  type WorkItemRecord,
  type WorkItemState,
  WorkItemStepJob,
  WorkItemWakeJob,
  isIssueWorkItem,
  isMergeAssessmentResumeHandoff,
  isRetryableFailedWorkItem,
  isTerminalWorkItemState,
  isUnfinishedWorkItem,
  makeAutonomousRetryId,
  makeCiRepairAuthorizationId,
  makeStepRunId,
  makeWorkItemId,
} from "./types.js"
import {
  isUnfinishedCiRepairUniqueViolation,
  isUnfinishedIssueWorkItemUniqueViolation,
} from "./unfinished-work-item-unique-violation.js"
import {
  SpecValidationInput,
  hasNewlyClosedSpecFollowUp,
  notifySpecValidationDecision,
  observeSpecBeforeTurn,
  savedSpecFollowUps,
} from "./validate-spec.js"
import { workItemBranchName } from "./worktree-names.js"

export type { ExecutionProfileUpdatePatch } from "./execution-profile.js"

const currentIssuePredicateInput = <Issue extends object>(
  issue: Issue | undefined,
): (Issue & { readonly isCurrentIssue: true }) | undefined =>
  issue === undefined ? undefined : { ...issue, isCurrentIssue: true }

const workItemPredicateInput = (
  workItem: WorkItemRecord,
): WorkItemPredicateShape => ({
  id: workItem.id,
  state: workItem.state,
  canRetry: isRetryableFailedWorkItem(workItem),
})

const formatSqlError = (error: SqlError): string => {
  const parts: string[] = [error.message]
  let current: unknown = error.cause
  while (current) {
    if (current instanceof Error) {
      parts.push(current.message)
      current = current.cause
    } else if (typeof current === "object" && current !== null) {
      const obj = current as Record<string, unknown>
      if (typeof obj["message"] === "string") {
        parts.push(obj["message"])
      }
      current = "cause" in obj ? obj["cause"] : undefined
    } else if (typeof current === "string") {
      parts.push(current)
      break
    } else {
      break
    }
  }
  return parts.join(" -> ")
}

const isUnfinishedWorkItemUniqueViolation =
  isUnfinishedIssueWorkItemUniqueViolation

const isActiveStepRunUniqueViolation = (error: SqlError): boolean => {
  const message = formatSqlError(error).toLowerCase()
  return (
    (message.includes("unique") || message.includes("sqlite_constraint")) &&
    (message.includes("step_run_one_active_uidx") ||
      message.includes("one_active") ||
      (message.includes("step_run") && message.includes("work_item_id")))
  )
}

const conciseMessage = (value: unknown, fallback: string): string =>
  formatUserFacingError(value, fallback, 500)

const handlerFailureMessage = (error: RunHandlerError): string => {
  if (
    error instanceof PreCommitHookFailedError ||
    error instanceof PreCommitStageError
  ) {
    return sanitizeUserFacingText(`${error.message}\n${error.output}`)
  }
  return conciseMessage(error, "Lifecycle Step handler failed")
}

type HandlerExitError =
  RunHandlerError | GitHubThrottledError | Cause.TimeoutError

const closeIssueEligibilityFailure = (
  cause: Cause.Cause<HandlerExitError>,
): {
  readonly failureCode: string
  readonly failureMessage: string
} | null => {
  const errorOption = Cause.findErrorOption(cause)
  if (Option.isNone(errorOption)) {
    return null
  }
  const error = errorOption.value
  if (error instanceof CloseIssueEligibilityError) {
    return {
      failureCode: error.failureCode,
      failureMessage: error.message,
    }
  }
  return null
}

const resolveTerminalAuthProvider = (input: {
  readonly backendId: string | undefined
  readonly cachedProvider: AgentBackendProvider | null | undefined
  readonly textProvider: AgentBackendProvider | null
}): AgentBackendProvider | null => {
  if (input.cachedProvider != null) {
    return input.cachedProvider
  }
  // Claude's only AWS-hosted path is Amazon Bedrock; do not leave the
  // operator guessing between first-party Anthropic and Bedrock.
  if (input.backendId === "claude" && input.textProvider?.id === "aws") {
    return { id: "bedrock", label: "Amazon Bedrock" }
  }
  return input.textProvider
}

const terminalAuthFromCause = (
  error: unknown,
): { readonly provider: AgentBackendProvider | null } | undefined => {
  const exitError = findAgentBackendExitError(error)
  const fromText =
    exitError?.message !== undefined
      ? classifyProviderCredentialText(exitError.message)
      : undefined
  if (
    exitError?.classification === "terminal_auth_error" ||
    fromText !== undefined
  ) {
    return { provider: fromText?.provider ?? null }
  }
  return undefined
}

const nonEmptyIdentity = (
  value: string | null | undefined,
): string | undefined => {
  if (value === null || value === undefined) {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Model the failed step actually selected. Review uses its explicit model;
 * every other step, and review-same-as-build, uses the build model.
 */
const capturedModelForStep = (
  workItem: ExecutionProfileColumns,
  step: string,
): string | undefined => {
  const profile = decodeExecutionProfile(workItem)
  if (profile === null) {
    return undefined
  }
  if (step === "review" && profile.review.kind === "explicit") {
    return profile.review.model
  }
  return profile.build.model
}

/**
 * Fill provider and model the adapter did not already carry, but only when
 * the nested failure was classified. Unknown failures stay unlabeled.
 */
const withKnownProviderIdentity = (
  detail: StepRunReasonDetail | null,
  identity: {
    readonly provider?: AgentBackendProvider | null
    readonly model?: string
  },
): StepRunReasonDetail | null => {
  if (detail?.classification === undefined) {
    return detail
  }
  const provider =
    detail.provider ??
    (identity.provider != null &&
    nonEmptyIdentity(identity.provider.id) !== undefined &&
    nonEmptyIdentity(identity.provider.label) !== undefined
      ? {
          id: identity.provider.id.trim(),
          label: identity.provider.label.trim(),
        }
      : undefined)
  const model = detail.model ?? nonEmptyIdentity(identity.model)
  if (provider === undefined && model === undefined) {
    return detail
  }
  if (provider === detail.provider && model === detail.model) {
    return detail
  }
  return {
    ...detail,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  }
}

const classifyHandlerFailure = (
  cause: Cause.Cause<HandlerExitError>,
  context: {
    readonly backendId?: string
    readonly provider?: AgentBackendProvider | null
  } = {},
): {
  readonly reasonCode: string
  readonly reasonMessage: string
} => {
  const eligibility = closeIssueEligibilityFailure(cause)
  if (eligibility !== null) {
    return {
      reasonCode: eligibility.failureCode,
      reasonMessage: eligibility.failureMessage,
    }
  }

  const errorOption = Cause.findErrorOption(cause)
  if (Option.isSome(errorOption)) {
    const error = errorOption.value
    const notInstalled = findAgentBackendNotInstalledError(error)
    if (notInstalled !== undefined) {
      return {
        reasonCode: STEP_RUN_REASON.agentBackendUnavailable,
        reasonMessage: notInstalled.message,
      }
    }
    const auth = terminalAuthFromCause(error)
    if (auth !== undefined) {
      const backendId = context.backendId
      return {
        reasonCode: STEP_RUN_REASON.agentBackendAuthRejected,
        reasonMessage: formatTerminalAuthErrorMessage({
          backendLabel:
            backendId !== undefined && backendId.length > 0
              ? agentBackendLabel(backendId)
              : "Agent Backend",
          provider: resolveTerminalAuthProvider({
            backendId,
            cachedProvider: context.provider,
            textProvider: auth.provider,
          }),
        }),
      }
    }
    if (Predicate.isTagged(error, "TimeoutError")) {
      return {
        reasonCode: STEP_RUN_REASON.timeout,
        reasonMessage:
          "Lifecycle Step exceeded its configured maximum duration",
      }
    }
    if (error instanceof PrStatusChecksUnresolvedError) {
      return {
        reasonCode: STEP_RUN_REASON.prStatusChecksUnresolved,
        reasonMessage: error.message,
      }
    }
    if (isRemoteCheckoutLost(error)) {
      return {
        reasonCode: STEP_RUN_REASON.remoteCheckoutLost,
        reasonMessage: handlerFailureMessage(error),
      }
    }
    if (isDeterministicForgeAuthFailure(error)) {
      return {
        reasonCode: STEP_RUN_REASON.forgeAuthRejected,
        reasonMessage: handlerFailureMessage(error),
      }
    }
    const exitError = findAgentBackendExitError(error)
    return {
      reasonCode: STEP_RUN_REASON.handlerFailed,
      reasonMessage: exitError?.operatorActionable
        ? exitError.message
        : handlerFailureMessage(error),
    }
  }

  const defect = Cause.findDefect(cause)
  if (Result.isSuccess(defect)) {
    return {
      reasonCode: STEP_RUN_REASON.handlerDefect,
      reasonMessage: conciseMessage(
        defect.success,
        "Lifecycle Step handler defect",
      ),
    }
  }

  return {
    reasonCode: STEP_RUN_REASON.handlerFailed,
    reasonMessage: conciseMessage(
      Cause.squash(cause),
      "Lifecycle Step handler failed",
    ),
  }
}

const toDatabaseError = (error: SqlError) =>
  new WorkItemLifecycleDatabaseError({
    message: `Database error: ${formatSqlError(error)}`,
    cause: error,
  })

type WorkItemRow = {
  readonly id: string
  readonly repository_id: string
  readonly origin?: string | null
  readonly ci_repair_default_branch?: string | null
  readonly ci_repair_head_sha?: string | null
  readonly ci_repair_failing_runs?: string | null
  readonly ci_repair_retry?: string | null
  readonly spec_validation_input?: string | null
  readonly issue_number: number | null
  readonly issue_tracker: string | null
  readonly issue_native_id: string | null
  readonly issue_display_id: string | null
  readonly issue_url: string | null
  readonly issue_title: string | null
  readonly pull_request_number: number | null
  readonly agent_backend: string
  readonly remote: boolean | number
  readonly execution_profile_present: boolean | number | null
  readonly execution_profile_build_model: string | null
  readonly execution_profile_build_thinking_level: string | null
  readonly execution_profile_review_same_as_build: boolean | number | null
  readonly execution_profile_review_model: string | null
  readonly execution_profile_review_thinking_level: string | null
  readonly state: WorkItemState
  readonly state_ready_at: number
  readonly paused: boolean | number
  readonly waiting_for_blockers: boolean | number
  readonly waiting_for_ci_repair: boolean | number
  readonly merge_mode: string | null
  readonly auto_merge_override: boolean | number | null
  readonly pending_autonomous_retry?: boolean | number | null
  readonly pause_before_step: OperationalLifecycleStep | null
  readonly worktree_path: string | null
  readonly starting_commit_oid: string | null
  readonly completion_summary: string | null
  readonly publication_title: string | null
  readonly publication_body: string | null
  readonly session_id: string | null
  readonly resume_answer: string | null
  readonly pending_implement_stop: string | null
  readonly failure_code: string | null
  readonly failure_message: string | null
  readonly check_start_anchor_at: number | null
  readonly check_start_anchor_head_sha: string | null
  readonly check_start_observed_head_sha: string | null
  readonly check_start_observed_head_at: number | null
  readonly check_start_last_observed_is_draft: number | null
  readonly pending_status_check_handoff: StatusCheckHandoffOutcome | null
  readonly created_at: number
  readonly updated_at: number
}

const savedTurn = {
  sessionId: Schema.NonEmptyString,
  promptDigest: Schema.optionalKey(Schema.NonEmptyString),
  attempt: Schema.optionalKey(ImplementAttempt),
}
const decodePendingImplementStop = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        backend: Schema.Literals(["claude", "codex", "grok"]),
        sessionId: Schema.NonEmptyString,
        attempt: ImplementAttempt,
        reply: Schema.NullOr(
          Schema.Struct({
            sessionId: Schema.NonEmptyString,
            assistantText: Schema.String,
            completedAt: Schema.optionalKey(Schema.Int),
            precedingAssistantText: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
      Schema.Struct({
        ...savedTurn,
        invocation: Schema.Union([
          Schema.Struct({ unit: Schema.String, cgroupPath: Schema.String }),
          Schema.Struct({
            unit: Schema.String,
            pid: Schema.Int,
            startedAt: Schema.optionalKey(Schema.String),
          }),
        ]),
      }),
      Schema.Struct({
        ...savedTurn,
        serverKey: Schema.String,
        localPid: Schema.optionalKey(Schema.Int),
        queuedPromptId: Schema.optionalKey(Schema.String),
      }),
    ]),
  ),
)

const interruptReasonMessage =
  "Work Item was interrupted while the Step Run was Running"

const sessionMayBeRunning = (sessionId: string) =>
  `OpenCode session ${sessionId} or its subagents may still be running. Wait for them to finish or stop them in OpenCode, then retry.`

type ExecutionProfileColumns = {
  readonly agent_backend: string
  readonly execution_profile_present: boolean | number | null
  readonly execution_profile_build_model: string | null
  readonly execution_profile_build_thinking_level: string | null
  readonly execution_profile_review_same_as_build: boolean | number | null
  readonly execution_profile_review_model: string | null
  readonly execution_profile_review_thinking_level: string | null
}

const decodeExecutionProfile = (
  row: ExecutionProfileColumns,
): ExplicitWorkItemExecutionProfile | null => {
  if (!row.execution_profile_present) return null
  const buildModel = row.execution_profile_build_model
  if (buildModel === null || buildModel.trim() === "") return null
  const buildThinkingLevel =
    row.execution_profile_build_thinking_level === null ||
    row.execution_profile_build_thinking_level.trim() === ""
      ? null
      : row.execution_profile_build_thinking_level
  if (row.execution_profile_review_same_as_build) {
    return {
      agentBackend: row.agent_backend,
      build: { model: buildModel, thinkingLevel: buildThinkingLevel },
      review: { kind: "same_as_build" },
    }
  }
  const reviewModel = row.execution_profile_review_model
  if (reviewModel === null || reviewModel.trim() === "") return null
  const reviewThinkingLevel =
    row.execution_profile_review_thinking_level === null ||
    row.execution_profile_review_thinking_level.trim() === ""
      ? null
      : row.execution_profile_review_thinking_level
  return {
    agentBackend: row.agent_backend,
    build: { model: buildModel, thinkingLevel: buildThinkingLevel },
    review: {
      kind: "explicit",
      model: reviewModel,
      thinkingLevel: reviewThinkingLevel,
    },
  }
}

const isMissingSuccessfulCheckStatus = (tag: string): boolean =>
  tag === "no_checks" || tag === "expected"

const shouldHandOffMissingSuccessfulChecks = (input: {
  readonly effectivePolicy: MergePolicy
  readonly statusTag: string
}): boolean =>
  isAutonomousMergePolicy(input.effectivePolicy) &&
  isMissingSuccessfulCheckStatus(input.statusTag) &&
  !isAlwaysNoChecksCarveOut(input.effectivePolicy, input.statusTag)

const missingSuccessfulChecksReason = (statusTag: string): string =>
  statusTag === "expected"
    ? MISSING_SUCCESSFUL_CHECKS_REASON_EXPECTED
    : MISSING_SUCCESSFUL_CHECKS_REASON_NO_CHECKS

const missingSuccessfulChecksHandoff = (statusTag: string) =>
  ({
    stepRunReasonCode: STEP_RUN_REASON.missingSuccessfulChecks,
    transition: {
      nextState: "needs_human" as const,
      reason: missingSuccessfulChecksReason(statusTag),
    },
  }) as const

type StepRunRow = {
  readonly id: string
  readonly work_item_id: string
  readonly step: OperationalLifecycleStep
  readonly status: StepRunStatus
  readonly queue_job_id: string | null
  readonly queued_at: number
  readonly started_at: number | null
  readonly finished_at: number | null
  readonly reason_code: string | null
  readonly reason_message: string | null
  readonly reason_detail: string | null
  readonly postponed_until: number | null
  readonly session_wait_ms: number | null
  readonly session_wait_started_at: number | null
  readonly progress_checkpoint_at: number | null
  readonly progress_checkpoint_kind: string | null
  readonly progress_checkpoint_session_wait_ms: number | null
  /** Selected only when loading Step Run history. */
  readonly status_check_handoff?: StatusCheckHandoffOutcome | null
}

const PostponedStepRunIdRow = Schema.Struct({ id: Schema.String })
const LatestStepRunStatusRow = Schema.Struct({
  step: OperationalLifecycleStepSchema,
  status: StepRunStatus,
  postponed_until: Schema.NullOr(Schema.Finite),
})
const StartedWorkItemRow = Schema.Struct({
  id: Schema.String,
  state: OperationalLifecycleStepSchema,
})
const ActiveStepRunRow = Schema.Struct({ id: Schema.String })
const LatestStepRunDeadlineRow = Schema.Struct({
  status: StepRunStatus,
  postponed_until: Schema.NullOr(Schema.Finite),
})

const decodePostponedStepRunIdRows = (rows: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(PostponedStepRunIdRow))(rows).pipe(
    Effect.mapError(
      (error) =>
        new WorkItemLifecycleDatabaseError({
          message: `Invalid Postponed Step Run update row: ${String(error)}`,
          cause: error,
        }),
    ),
  )

const decodeLatestStepRunStatusRows = (rows: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(LatestStepRunStatusRow))(rows).pipe(
    Effect.mapError(
      (error) =>
        new WorkItemLifecycleDatabaseError({
          message: `Invalid latest Step Run status row: ${String(error)}`,
          cause: error,
        }),
    ),
  )

const decodeStartedWorkItemRows = (rows: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(StartedWorkItemRow))(rows).pipe(
    Effect.mapError(
      (error) =>
        new WorkItemLifecycleDatabaseError({
          message: `Invalid started Work Item row: ${String(error)}`,
          cause: error,
        }),
    ),
  )

const decodeActiveStepRunRows = (rows: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(ActiveStepRunRow))(rows).pipe(
    Effect.mapError(
      (error) =>
        new WorkItemLifecycleDatabaseError({
          message: `Invalid active Step Run row: ${String(error)}`,
          cause: error,
        }),
    ),
  )

const decodeLatestStepRunDeadlineRows = (rows: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(LatestStepRunDeadlineRow))(rows).pipe(
    Effect.mapError(
      (error) =>
        new WorkItemLifecycleDatabaseError({
          message: `Invalid latest Step Run deadline row: ${String(error)}`,
          cause: error,
        }),
    ),
  )

const STEP_RUN_SELECT_COLUMNS = `id, work_item_id, step, status, queue_job_id, queued_at,
                        started_at, finished_at, reason_code, reason_message,
                        reason_detail, postponed_until, session_wait_ms,
                        session_wait_started_at, progress_checkpoint_at,
                        progress_checkpoint_kind, progress_checkpoint_session_wait_ms`

const deriveQueueWaitMs = (row: StepRunRow, nowMs: number): number => {
  const endMs = row.started_at ?? row.finished_at ?? nowMs
  return Math.max(0, endMs - row.queued_at)
}

const deriveExecutionDurationMs = (
  row: StepRunRow,
  nowMs: number,
): number | null => {
  if (row.started_at === null) {
    return null
  }
  const endMs = row.finished_at ?? nowMs
  return Math.max(0, endMs - row.started_at)
}

const toStepRunRecord = (row: StepRunRow, nowMs: number): StepRunRecord => {
  const common = {
    id: row.id as StepRunId,
    workItemId: row.work_item_id as WorkItemId,
    step: row.step,
    queueJobId: row.queue_job_id,
    queuedAt: new Date(row.queued_at),
    startedAt: row.started_at === null ? null : new Date(row.started_at),
    finishedAt: row.finished_at === null ? null : new Date(row.finished_at),
    reasonCode: row.reason_code,
    reasonMessage: row.reason_message,
    reasonDetail: row.reason_detail,
    queueWaitMs: deriveQueueWaitMs(row, nowMs),
    executionDurationMs: deriveExecutionDurationMs(row, nowMs),
    statusCheckHandoff: row.status_check_handoff ?? null,
  }
  if (row.status === "postponed") {
    if (row.postponed_until === null) {
      throw new Error("Postponed Step Run is missing postponed_until")
    }
    if (row.finished_at === null) {
      throw new Error("Postponed Step Run is missing finished_at")
    }
    return {
      ...common,
      status: "postponed",
      finishedAt: new Date(row.finished_at),
      postponedUntil: new Date(row.postponed_until),
    }
  }
  return { ...common, status: row.status, postponedUntil: null }
}

const captureIssueSource = (
  repository:
    | {
        readonly issueTracker?: string | null
        readonly forge?: string
      }
    | undefined,
  issue: {
    readonly issueNumber: number
    readonly url: string
    readonly nativeId?: string
    readonly displayId?: string
  },
): IssueSource | null => {
  const tracker =
    repository !== undefined && isIssueTracker(repository.issueTracker)
      ? repository.issueTracker
      : repository !== undefined && isForge(repository.forge)
        ? defaultIssueTrackerForForge(repository.forge)
        : null
  if (tracker === null) return null
  const identity = persistedIssueIdentity({
    issueNumber: issue.issueNumber,
    nativeId: issue.nativeId,
    displayId: issue.displayId,
  })
  return {
    tracker,
    nativeId: identity.nativeId,
    displayId: identity.displayId,
    url: issue.url,
  }
}

const liveIssueTracker = (
  repository:
    | {
        readonly issueTracker?: string | null
        readonly forge?: string
      }
    | undefined,
): IssueTracker | null => {
  if (repository !== undefined && isIssueTracker(repository.issueTracker)) {
    return repository.issueTracker
  }
  if (repository !== undefined && isForge(repository.forge)) {
    return defaultIssueTrackerForForge(repository.forge)
  }
  return null
}

const findLiveIssuesForStart = <
  T extends {
    readonly issueNumber: number
    readonly nativeId?: string
    readonly issueTracker?: string
  },
>(
  issues: readonly T[],
  tracker: IssueTracker | null,
  nativeId: string,
): readonly T[] =>
  issues.filter((candidate) => {
    if (persistedIssueIdentity(candidate).nativeId !== nativeId) {
      return false
    }
    if (tracker === null) {
      return true
    }
    const candidateTracker = isIssueTracker(candidate.issueTracker)
      ? candidate.issueTracker
      : tracker
    return candidateTracker === tracker
  })

const findStoredIssueForWorkItem = <
  T extends {
    readonly issueNumber: number
    readonly nativeId?: string
    readonly issueTracker?: IssueTracker
  },
>(
  issues: readonly T[],
  workItem: {
    readonly issue_number: number
    readonly issue_native_id: string | null
    readonly issue_tracker?: string | null
  },
): T | undefined => {
  const nativeId = persistedIssueIdentity({
    issueNumber: workItem.issue_number,
    nativeId: workItem.issue_native_id,
  }).nativeId
  return issues.find(
    (candidate) =>
      persistedIssueIdentity(candidate).nativeId === nativeId &&
      (workItem.issue_tracker == null ||
        candidate.issueTracker === undefined ||
        candidate.issueTracker === workItem.issue_tracker),
  )
}

const errorIssueNumber = (nativeId: string, issueNumber?: number): number => {
  if (issueNumber !== undefined) return issueNumber
  return /^[1-9][0-9]*$/.test(nativeId) ? Number(nativeId) : 0
}

const ambiguousStartMessage = (nativeId: string, matchCount: number): string =>
  `Issue ${formatIssueDisplayId(nativeId)} matches ${String(matchCount)} Issues on the current Issue Tracker.`

const requireIssueSource = (
  repository:
    | {
        readonly issueTracker?: string | null
        readonly forge?: string
      }
    | undefined,
  issue: {
    readonly issueNumber: number
    readonly url: string
    readonly nativeId?: string
    readonly displayId?: string
  },
  repositoryId: string,
): Effect.Effect<IssueSource, RepositoryNotFoundError> => {
  const source = captureIssueSource(repository, issue)
  if (source === null) {
    return Effect.fail(new RepositoryNotFoundError({ repositoryId }))
  }
  return Effect.succeed(source)
}

const toIssueSource = (row: WorkItemRow, issueNumber: number): IssueSource => {
  const tracker = isIssueTracker(row.issue_tracker)
    ? row.issue_tracker
    : "github"
  const nativeId =
    row.issue_native_id !== null && row.issue_native_id.length > 0
      ? row.issue_native_id
      : String(issueNumber)
  const displayId =
    row.issue_display_id !== null && row.issue_display_id.length > 0
      ? row.issue_display_id
      : nativeId
  const url =
    row.issue_url !== null && row.issue_url.length > 0 ? row.issue_url : ""
  return {
    tracker,
    nativeId,
    displayId,
    url,
  }
}

const requireStoredIssueIdentity = (
  row: WorkItemRow,
): Effect.Effect<
  { readonly issueNumber: number; readonly issueSource: IssueSource },
  WorkItemLifecycleDatabaseError
> => {
  const issueNumber = row.issue_number
  if (
    issueNumber === null ||
    !Number.isInteger(issueNumber) ||
    issueNumber <= 0
  ) {
    return Effect.fail(
      new WorkItemLifecycleDatabaseError({
        message: `Issue Work Item ${row.id} is missing an Issue number`,
      }),
    )
  }
  return Effect.succeed({
    issueNumber,
    issueSource: toIssueSource(row, issueNumber),
  })
}

const ciRepairContext = (row: WorkItemRow) => ({
  ciRepairDefaultBranch: row.ci_repair_default_branch ?? null,
  ciRepairHeadSha: row.ci_repair_head_sha ?? null,
  ciRepairFailingRuns: parseCiRepairFailingRuns(row.ci_repair_failing_runs),
})

const storedOrigin = (origin: unknown) =>
  decodeWorkItemOrigin(origin).pipe(
    Effect.mapError(
      (error) =>
        new WorkItemLifecycleDatabaseError({
          message: `Work Item origin ${error.value} is not a known value`,
          cause: error,
        }),
    ),
  )

const storedIssueSource = (
  row: WorkItemRow,
  origin: WorkItemOrigin,
): IssueSource | undefined =>
  origin === "issue" &&
  row.issue_number !== null &&
  Number.isInteger(row.issue_number) &&
  row.issue_number > 0
    ? toIssueSource(row, row.issue_number)
    : undefined

const confirmedMergeNextState = (row: WorkItemRow) =>
  storedOrigin(row.origin).pipe(
    Effect.map((origin) =>
      nextStateAfterConfirmedMerge({
        origin,
        issueSource: storedIssueSource(row, origin),
      }),
    ),
  )

const toWorkItemRecord = (
  row: WorkItemRow,
  stepRuns: readonly StepRunRecord[],
  nowMs: number,
): Effect.Effect<WorkItemRecord, WorkItemLifecycleDatabaseError> =>
  Effect.gen(function* () {
    const origin = yield* storedOrigin(row.origin)
    const shared = {
      id: row.id as WorkItemId,
      repositoryId: row.repository_id,
      ciRepairDefaultBranch: row.ci_repair_default_branch ?? null,
      ciRepairHeadSha: row.ci_repair_head_sha ?? null,
      ciRepairFailingRuns: parseCiRepairFailingRuns(row.ci_repair_failing_runs),
      issueTitle: row.issue_title,
      pullRequestNumber: row.pull_request_number,
      agentBackend: row.agent_backend,
      executionProfile: decodeExecutionProfile(row),
      remote: Boolean(row.remote),
      state: row.state,
      stateReadyAt: new Date(row.state_ready_at),
      paused: Boolean(row.paused),
      waitingForBlockers: Boolean(row.waiting_for_blockers),
      waitingForCiRepair: Boolean(row.waiting_for_ci_repair),
      mergeMode: decodeMergeMode(row.merge_mode),
      autoMergeOverride: decodeWorkItemAutoMergeOverride(
        row.auto_merge_override,
      ),
      pauseBeforeStep: row.pause_before_step,
      worktreePath: row.worktree_path,
      startingCommitOid: row.starting_commit_oid,
      completionSummary: row.completion_summary,
      publicationTitle: row.publication_title,
      publicationBody: row.publication_body,
      sessionId: row.session_id,
      failureCode: row.failure_code,
      failureMessage: row.failure_message,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
      stateResidenceMs: Math.max(0, nowMs - row.state_ready_at),
      pendingStatusCheckHandoff: row.pending_status_check_handoff ?? null,
      stepRuns,
    }
    if (origin === "ci_repair") {
      return {
        ...shared,
        origin,
        retryProgress: ciRepairRetryProgress(row.ci_repair_retry, stepRuns),
        retryWaitingForOriginalRun: ciRepairRetryWaitingForOriginalRun(
          row.ci_repair_retry,
          stepRuns,
        ),
      }
    }
    if (origin !== "issue") {
      return { ...shared, origin }
    }
    const issue = yield* requireStoredIssueIdentity(row)
    return {
      ...shared,
      origin,
      issueNumber: issue.issueNumber,
      issueSource: issue.issueSource,
    }
  })

type RepositoryWorkItemScope =
  | "unfinished"
  | {
      readonly issueCards: readonly Pick<
        IssueRecord,
        "issueTracker" | "nativeId"
      >[]
    }

// Keep retryable Failed attempts for the same reason as isUnfinishedWorkItem.
const unfinishedAttempt = `(state NOT IN ('complete', 'failed', 'abandoned')
  OR (state = 'failed' AND failure_code = ?))`

const repositoryWorkItemFilter = (
  repositoryId: string,
  scope?: RepositoryWorkItemScope,
) => {
  if (scope === undefined) {
    return { sql: "repository_id = ?", params: [repositoryId] }
  }
  if (scope === "unfinished") {
    return {
      sql: `repository_id = ? AND ${unfinishedAttempt}`,
      params: [repositoryId, RETRYABLE_FAILED_WORK_ITEM_CODE],
    }
  }

  // Rank only represented Issues, before loading full records and Step Runs.
  // Legacy GitHub attempts can have only an Issue number. Use the same
  // identity for matching and partitioning, including ties in created_at.
  const identity = `COALESCE(issue_tracker, 'github'),
    COALESCE(NULLIF(issue_native_id, ''), CAST(issue_number AS TEXT))`
  const keys = scope.issueCards.map((issue) => [
    issue.issueTracker ?? "github",
    issue.nativeId,
  ])
  return {
    // Drive the existing (repository, native ID) index from the requested
    // keys. IS also matches NULL, one of the legacy native ID placeholders.
    sql: `rowid IN (
      WITH requested(tracker, native_id) AS (
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
        FROM json_each(?)
      ), candidates AS (
        SELECT native_id FROM requested UNION SELECT NULL UNION SELECT ''
      )
      SELECT attempt FROM (
        SELECT w.rowid AS attempt, state, failure_code,
               ROW_NUMBER() OVER (
                 PARTITION BY ${identity} ORDER BY created_at DESC, w.rowid DESC
               ) AS recency
        FROM candidates CROSS JOIN work_item w
        WHERE repository_id = ? AND origin = 'issue'
          AND issue_native_id IS candidates.native_id
          AND (${identity}) IN requested
      )
      WHERE recency = 1 OR ${unfinishedAttempt}
    )`,
    params: [
      JSON.stringify(keys),
      repositoryId,
      RETRYABLE_FAILED_WORK_ITEM_CODE,
    ],
  }
}

/**
 * Pipeline membership, decided before loading Step Runs. It mirrors
 * isJobsWorkingWorkItem, isJobsFailedWorkItem and the Completed window. A
 * terminal failure of an Issue counts only while that Issue is still stored.
 * The Repository filter is outside the failure limit, so the limit stays global.
 */
const kanbanWorkItemFilter = (
  nowMs: number,
  repositoryId: string | undefined,
) => ({
  sql: `(
      ${unfinishedAttempt}
      OR (state IN ('complete', 'abandoned') AND state_ready_at >= ?)
      OR work_item.rowid IN (
        SELECT failed.rowid
        FROM work_item failed
        JOIN repository_order ON ordered_repository_id = failed.repository_id
        WHERE failed.state = 'failed' AND failed.failure_code IS NOT ?
          AND (failed.origin <> 'issue' OR EXISTS (
            SELECT 1 FROM issue
            WHERE issue.repository_id = failed.repository_id
              AND COALESCE(NULLIF(issue.issue_native_id, ''),
                           CAST(issue.issue_number AS TEXT))
                = COALESCE(NULLIF(failed.issue_native_id, ''),
                           CAST(failed.issue_number AS TEXT))
          ))
        ORDER BY failed.created_at DESC, repository_position, failed.rowid
        LIMIT ?
      )
    )${repositoryId === undefined ? "" : " AND repository_id = ?"}`,
  params: [
    RETRYABLE_FAILED_WORK_ITEM_CODE,
    nowMs - JOBS_COMPLETED_WINDOW_MS,
    RETRYABLE_FAILED_WORK_ITEM_CODE,
    KANBAN_FAILED_LIMIT,
    ...(repositoryId === undefined ? [] : [repositoryId]),
  ],
})

// MAX(outcome) is 'red' when any result is red, because 'red' > 'green'.
const WORK_ITEM_SELECT_COLUMNS = `id, repository_id, origin, ci_repair_default_branch,
                   ci_repair_head_sha, ci_repair_failing_runs, ci_repair_retry,
                   spec_validation_input,
                   issue_number, issue_tracker, issue_native_id,
                   issue_display_id, issue_url, issue_title, agent_backend, remote,
                   execution_profile_present, execution_profile_build_model,
                   execution_profile_build_thinking_level,
                   execution_profile_review_same_as_build,
                   execution_profile_review_model,
                   execution_profile_review_thinking_level,
                   state, state_ready_at, paused, waiting_for_blockers,
                   waiting_for_ci_repair, merge_mode,
                   auto_merge_override,
                   pending_autonomous_retry,
                   pause_before_step, worktree_path, starting_commit_oid, completion_summary,
                    publication_title, publication_body, session_id, pending_implement_stop,
                    pull_request_number, failure_code, resume_answer,
                    failure_message, check_start_anchor_at, check_start_anchor_head_sha,
                    check_start_observed_head_sha, check_start_observed_head_at,
                    check_start_last_observed_is_draft,
                    created_at, updated_at,
                    (SELECT MAX(outcome) FROM pr_status_check
                      WHERE work_item_id = work_item.id
                        AND handled_at IS NULL) AS pending_status_check_handoff`

const EMPTY_AGENT_MODEL_SELECTION: AgentModelSelection = {
  model: "",
  thinkingLevel: null,
  reviewModel: "",
  reviewThinkingLevel: null,
}

const PR_STATUS_CHECKS_POLL_DELAY = Duration.seconds(30)
/** MicroVM launch, credential approval, a ten-minute bootstrap and pairing. */
const REMOTE_CHECKOUT_MAX_DURATION = Duration.minutes(20)
/** Catch-up window after the latest Check-Start Anchor before startup is complete. */
export const CHECK_START_DEADLINE_MS = 90_000

/**
 * Settled non-failing PR Status Check outcomes that may skip a Ready-Phase
 * Status Check Round when waitForReadyForReviewChecks is disabled.
 */
const isSettledNonFailingPrStatus = (tag: string): boolean =>
  tag === "succeeded" || tag === "no_checks" || tag === "expected"

/**
 * SQLite may return 0/1 or boolean. Missing/null defaults to wait (safe).
 */
const decodeWaitForReadyForReviewChecks = (
  waitForReady: number | boolean | null | undefined,
): boolean => !(waitForReady === 0 || waitForReady === false)

/** Accept finite GitHub instants, including slight clock-skew futures. */
const validInstantMs = (value: Date | null): number | null => {
  if (value === null) {
    return null
  }
  const ms = value.getTime()
  if (!Number.isFinite(ms)) {
    return null
  }
  return ms
}

const lastPrChangeMs = (input: {
  readonly createdAt: Date | null
  readonly headPushedAt: Date | null
  readonly observedHeadAt: number | null
  readonly nowMs: number
}): number => {
  const createdMs = validInstantMs(input.createdAt)
  const pushedMs = validInstantMs(input.headPushedAt)
  const pushOrObserved = pushedMs ?? input.observedHeadAt
  if (createdMs !== null && pushOrObserved !== null) {
    return Math.max(createdMs, pushOrObserved)
  }
  if (pushOrObserved !== null) {
    return pushOrObserved
  }
  if (createdMs !== null) {
    return createdMs
  }
  return input.nowMs
}

const pollDelayUntilDeadline = (
  nowMs: number,
  deadlineMs: number,
  interval: Duration.Duration,
): Duration.Duration => {
  const remaining = deadlineMs - nowMs
  if (remaining <= 0) {
    return interval
  }
  return Duration.millis(Math.min(Duration.toMillis(interval), remaining))
}

const nextOperationalStep = (
  step: OperationalLifecycleStep,
): OperationalLifecycleStep | "complete" => {
  switch (step) {
    case "create_worktree":
      return "install_dependencies"
    case "install_dependencies":
      return "implement"
    case "validate_spec":
      return "complete"
    case "implement":
      return "assess_changes"
    case "assess_changes":
      return "pre_commit"
    case "pre_commit":
      return "review"
    case "review":
      return "commit"
    case "commit":
      return "create_pr"
    case "create_pr":
      return "watch_pr_status_checks"
    case "watch_pr_status_checks":
      return "watch_pr_status_checks"
    case "resolve_pr_merge_conflict":
      return "watch_pr_status_checks"
    case "investigate_pr_status_checks":
      return "watch_pr_status_checks"
    case "mark_pr_ready_for_review":
      return "watch_pr_status_checks"
    case "decide_pr_merge":
      return "merge_pr"
    case "merge_pr":
      return "local_cleanup"
    case "close_issue":
      return "local_cleanup"
    case "local_cleanup":
      return "complete"
  }
}

/**
 * Operational Lifecycle Steps whose successful completion picks between more
 * than one next state (Assess Changes: has-changes vs. NO_CHANGES -> Close
 * Issue; Commit: publication vs. late No-Change -> Close Issue; Review:
 * accepted vs. needs_human). That choice is not persisted anywhere the retry
 * path can recover it, so a retry that finds these Steps are the last-succeeded
 * run must re-run the Step itself rather than assume
 * {@link nextOperationalStep}'s linear default — otherwise it risks silently
 * skipping Close Issue, or worse, bypassing a needs_human human-review gate.
 */
const BRANCHY_SUCCESS_OUTCOME_STEPS: ReadonlySet<OperationalLifecycleStep> =
  new Set(["assess_changes", "commit", "review"])

export type ImplementNowError =
  | IssueNotFoundError
  | IssueIdentityAmbiguousError
  | IssueNotOpenError
  | ParentIssueError
  | IssueBlockedError
  | UnfinishedWorkItemExistsError
  | BuildModelNotConfiguredError
  | InvalidExecutionProfileError
  | AgentBackendUnavailableError
  | WorkItemLifecycleDatabaseError
  | RepositoryNotFoundError
  | DatabaseError
  | EnqueueError
  | InvalidQueueNameError
  | CiRepairNotAvailableError
  | RemoteExecutionUnavailableError

export type CiRepairStartError =
  | CiRepairGateNotClosedError
  | CiRepairDefaultBranchMissingError
  | BuildModelNotConfiguredError
  | AgentBackendUnavailableError
  | WorkItemLifecycleDatabaseError
  | RepositoryNotFoundError
  | DatabaseError
  | EnqueueError
  | InvalidQueueNameError

export type ImplementCiRepairError = ImplementNowError

export type AuthorizeAsCiRepairError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | CiRepairNotAvailableError
  | WorkItemLifecycleDatabaseError
  | DatabaseError
  | EnqueueError
  | InvalidQueueNameError

export type ImplementAllWithAutoMergeError =
  | IssueNotFoundError
  | IssueIdentityAmbiguousError
  | NotAParentIssueError
  | UnsupportedIssueHierarchyError
  | ImplementAllWithAutoMergeNotEligibleError
  | BuildModelNotConfiguredError
  | AgentBackendUnavailableError
  | WorkItemLifecycleDatabaseError
  | RepositoryNotFoundError
  | DatabaseError
  | EnqueueError
  | InvalidQueueNameError

export type ImplementWithError =
  | ImplementNowError
  | ImplementAllWithAutoMergeError
  | ParentImplementWithPauseNotAllowedError

export type UpdateWorkItemExecutionProfileError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | InvalidExecutionProfileError
  | AgentBackendUnavailableError
  | WorkItemLifecycleDatabaseError

export type QueueError =
  | IssueNotFoundError
  | IssueIdentityAmbiguousError
  | IssueNotOpenError
  | ParentIssueError
  | IssueNotBlockedError
  | UnfinishedWorkItemExistsError
  | BuildModelNotConfiguredError
  | AgentBackendUnavailableError
  | WorkItemLifecycleDatabaseError
  | RepositoryNotFoundError
  | DatabaseError

export type GetWorkItemError =
  WorkItemNotFoundError | WorkItemLifecycleDatabaseError

export type ListWorkItemsError = WorkItemLifecycleDatabaseError

/**
 * Captured Agent Backend, canonical Session ID, worktree, and Agent Model
 * Jump must pin for a Session owned by exactly one Work Item.
 */
export type WorkItemSessionLookup = {
  readonly agentBackend: string
  readonly sessionId: string
  readonly worktreePath: string | null
  readonly agentModel: string | null
  readonly thinkingLevel: string | null
}

export type FindWorkItemBySessionIdError =
  | SessionIdNotFoundError
  | SessionIdAmbiguousError
  | WorkItemLifecycleDatabaseError

export type RunStepError =
  | StepRunNotFoundError
  | WorkItemNotFoundError
  | WorkItemLifecycleDatabaseError
  | EnqueueError
  | InvalidQueueNameError
  | AcknowledgeError
  | JobNotFoundError
  | RepositoryNotFoundError
  | DatabaseError
  | LinearRequestError
  | LinearNotConfiguredError

export type ResumeError =
  | WorkItemNotFoundError
  | ResumeNotEligibleError
  | WorkItemLifecycleDatabaseError
  | EnqueueError
  | InvalidQueueNameError
  | RepositoryNotFoundError
  | DatabaseError

export type RetryError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | ActiveStepRunExistsError
  | RetryNotEligibleError
  | AutonomousRetryLimitReachedError
  | AutonomousRetryDeferredError
  | InvalidAutonomousRetryLimitError
  | WorkItemLifecycleDatabaseError
  | EnqueueError
  | InvalidQueueNameError
  | RepositoryNotFoundError
  | DatabaseError

export type AbandonError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | WorkItemHasRunningStepError
  | AbandonCleanupError
  | AbandonSpecHistoryError
  | WorkItemLifecycleDatabaseError
  | AcknowledgeError
  | JobNotFoundError

export type HumanPrOutcome =
  "merged" | "closed_unmerged" | "merge_conflict" | "merge_conflict_cleared"

export type ContinueAfterHumanPrOutcomeError =
  | WorkItemNotFoundError
  | NeedsHumanHandoffNotEligibleError
  | AbandonCleanupError
  | WorkItemLifecycleDatabaseError
  | EnqueueError
  | InvalidQueueNameError

export type ResetError =
  | WorkItemNotFoundError
  | ResetCleanupError
  | GitHubThrottledError
  | WorkItemLifecycleDatabaseError
  | AcknowledgeError
  | JobNotFoundError

export type PauseError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | WorkItemWaitingForBlockersError
  | WorkItemLifecycleDatabaseError
  | AcknowledgeError
  | JobNotFoundError

export type InterruptError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | WorkItemWaitingForBlockersError
  | InterruptNotEligibleError
  | WorkItemLifecycleDatabaseError
  | AcknowledgeError
  | JobNotFoundError

export type StartError =
  | WorkItemNotFoundError
  | WorkItemTerminalError
  | WorkItemWaitingForBlockersError
  | WorkItemLifecycleDatabaseError
  | EnqueueError
  | InvalidQueueNameError
  | AcknowledgeError
  | JobNotFoundError

export type RunStepResult =
  | {
      readonly _tag: "processed"
      readonly workItem: WorkItemRecord
    }
  | {
      readonly _tag: "noop"
    }

export type WakePostponedStepResult =
  | { readonly _tag: "woke" }
  | { readonly _tag: "stale" }
  | { readonly _tag: "not_due" }

/**
 * One page of historical Completed Work Items (Complete / Abandoned, all repos).
 */
export type CompletedWorkItemsPage = {
  readonly items: readonly WorkItemRecord[]
  readonly page: number
  readonly pageSize: number
  readonly totalCount: number
}

export interface WorkItemLifecycleShape {
  readonly maxDurations: LifecycleMaxDurations
  readonly recoverOrphanedStepRuns: Effect.Effect<
    number,
    WorkItemLifecycleDatabaseError
  >
  /**
   * Process-epoch ownership: every Step Run still `running` from a prior
   * harness/job-worker process is Interrupted, slots released, queue jobs acked.
   * Call once before the job worker accepts new claims after startup.
   */
  readonly interruptRunningStepRunsFromPriorWorker: Effect.Effect<
    number,
    WorkItemLifecycleDatabaseError
  >
  readonly implementNow: (
    repositoryId: string,
    nativeId: string,
  ) => Effect.Effect<WorkItemRecord, ImplementNowError>
  /**
   * Create a Work Item authorized as CI Repair for the active Closed
   * CI Failure Incident.
   */
  readonly implementCiRepair: (
    repositoryId: string,
    nativeId: string,
  ) => Effect.Effect<WorkItemRecord, ImplementCiRepairError>
  /**
   * Authorize an unfinished ordinary Work Item as CI Gate Bypass for the
   * active Closed incident. A CI Repair Work Item is not eligible. Does not
   * reset worktree, Session, profile, Merge Policy, PR, or history.
   */
  readonly authorizeAsCiRepair: (
    workItemId: string,
  ) => Effect.Effect<WorkItemRecord, AuthorizeAsCiRepairError>
  /**
   * Unfinished CI Repair Work Item for this Repository, if one exists.
   * Needs Human and Paused count. Complete, Failed, and Abandoned do not.
   */
  readonly unfinishedCiRepairWorkItem: (
    repositoryId: string,
  ) => Effect.Effect<WorkItemRecord | null, WorkItemLifecycleDatabaseError>
  /**
   * Start a CI Repair Work Item. Same row as automatic start. Idempotent
   * while one is unfinished. Requires a Closed gate.
   */
  readonly startCiRepair: (
    repositoryId: string,
  ) => Effect.Effect<WorkItemRecord, CiRepairStartError>
  /**
   * Start a CI Repair Work Item when automatic repair is on and a qualifying
   * failure is newer than the CI Repair Baseline. Repository Paused does not
   * block the start. Never fails the caller.
   */
  readonly considerAutomaticCiRepair: (
    repositoryId: string,
  ) => Effect.Effect<WorkItemRecord | null, never>
  /** Consume only a complete, nonempty, all-closed Spec observation. */
  readonly considerSpecValidation: (
    repository: RepositoryRecord,
    observed: SpecObservation & { readonly tracker: "github" | "linear" },
  ) => Effect.Effect<void>
  /**
   * Implement With: persist an Explicit Work Item Execution Profile and
   * optional Merge Policy pin. On an Actionable Issue, returns a one-element
   * list. On a Parent Issue, enrolls the same open children as Implement All
   * with Auto-merge: new children get the profile and pin; adopted unfinished
   * children get the pin only. Cannot pause. Does not create a parent Work Item.
   */
  readonly implementWith: (
    repositoryId: string,
    nativeId: string,
    profile: ImplementWithProfileInput,
    options?: ImplementWithOptionsInput,
    leafOnly?: boolean,
  ) => Effect.Effect<readonly WorkItemRecord[], ImplementWithError>
  /**
   * Change the pinned Explicit Work Item Execution Profile. Unspecified
   * fields keep their current values. Applies from the next Step Run
   * start; a Step Run that is already running keeps the model recorded
   * when it started. Does not unpause. Rejects complete, failed, and
   * abandoned Work Items.
   */
  readonly updateWorkItemExecutionProfile: (
    workItemId: string,
    patch: ExecutionProfileUpdatePatch,
  ) => Effect.Effect<WorkItemRecord, UpdateWorkItemExecutionProfileError>
  readonly implementLocally: (
    repositoryId: string,
    nativeId: string,
  ) => Effect.Effect<WorkItemRecord, ImplementNowError>
  /**
   * Like Implement Now, but the checkout lives on a dedicated MicroVM for the
   * whole life of the Work Item, so it takes no local machine capacity.
   */
  readonly implementRemotely: (
    repositoryId: string,
    nativeId: string,
  ) => Effect.Effect<WorkItemRecord, ImplementNowError>
  /** MicroVM details and estimated AWS cost, without attempts for local work. */
  readonly remoteUsage: (
    workItemId: string,
  ) => Effect.Effect<RemoteUsage, WorkItemLifecycleDatabaseError>
  /** Estimated AWS cost of all remote work in a period, even after Reset. */
  readonly remoteStatistics: (
    filter: RemoteStatisticsFilter,
  ) => Effect.Effect<RemoteStatistics, WorkItemLifecycleDatabaseError>
  /**
   * Parent-level Implement all with auto-merge. Snapshots open direct Child
   * Issues and, atomically: creates ordinary Work Items with Merge Mode Always
   * for children without an unfinished Work Item (unblocked → Implement Now
   * admission; blocked → Queue / Waiting for blockers); sets Merge Mode Always
   * on each existing unfinished child Work Item without resetting lifecycle
   * state, history, admission, Session, worktree, or PR. A merge-related Needs
   * Human handoff stays stopped. No Parent Work Item.
   */
  readonly implementAllWithAutoMerge: (
    repositoryId: string,
    parentNativeId: string,
  ) => Effect.Effect<readonly WorkItemRecord[], ImplementAllWithAutoMergeError>
  /**
   * Queue a Relevant open leaf Issue that has listed blockers: creates a Work
   * Item in Waiting for blockers (no Step Run).
   */
  readonly queue: (
    repositoryId: string,
    nativeId: string,
  ) => Effect.Effect<WorkItemRecord, QueueError>
  readonly runStep: (
    stepRunId: string,
  ) => Effect.Effect<RunStepResult, RunStepError>
  /**
   * Admit a due GitHub-throttle wake. A stale wake is harmless; a wake which
   * arrives before its persisted deadline is retained for redelivery.
   */
  readonly wakePostponedStep: (input: {
    readonly workItemId: WorkItemId
    readonly postponedUntil: number
  }) => Effect.Effect<WakePostponedStepResult, RunStepError>
  /**
   * Admit a due Provider Recovery wake. A stale wake is harmless; a wake which
   * arrives before its persisted deadline is retained for redelivery.
   */
  readonly wakeProviderRecovery: (input: {
    readonly workItemId: WorkItemId
    readonly generation: number
    readonly nextAttemptAt: number
  }) => Effect.Effect<ProviderRecoveryWakeResult, RunStepError>
  readonly retry: (
    workItemId: string,
    options?: RetryOptions,
  ) => Effect.Effect<WorkItemRecord, RetryError>
  /**
   * Continue an eligible Needs Human handoff in the existing session. A
   * Decision needed handoff returns to Implement or Validate Spec. A Decide
   * PR Merge handoff returns to Decide PR Merge. Only a Spec Validation
   * handoff accepts explicit requirement waiver confirmations. An optional
   * answer is included in the continuation prompt. Repeating a Resume
   * without waiver confirmation does not replace the original inputs.
   */
  readonly resume: (
    workItemId: string,
    specWaiver?: SpecWaiverConfirmation,
    answer?: string,
  ) => Effect.Effect<WorkItemRecord, ResumeError>
  readonly pause: (
    workItemId: string,
  ) => Effect.Effect<WorkItemRecord, PauseError>
  readonly interrupt: (
    workItemId: string,
  ) => Effect.Effect<WorkItemRecord, InterruptError>
  readonly start: (
    workItemId: string,
  ) => Effect.Effect<WorkItemRecord, StartError>
  readonly abandon: (
    workItemId: string,
  ) => Effect.Effect<WorkItemRecord, AbandonError>
  readonly reset: (workItemId: string) => Effect.Effect<WorkItemId, ResetError>
  readonly getWorkItem: (
    workItemId: string,
  ) => Effect.Effect<WorkItemRecord, GetWorkItemError>
  readonly listWorkItemsForIssue: (
    repositoryId: string,
    nativeId: string,
  ) => Effect.Effect<readonly WorkItemRecord[], ListWorkItemsError>
  readonly listWorkItemsForRepository: (
    repositoryId: string,
    scope?: RepositoryWorkItemScope,
  ) => Effect.Effect<readonly WorkItemRecord[], ListWorkItemsError>
  /**
   * Work Items on the Pipeline: everything unfinished or retryable, the
   * globally newest terminal failures, and recent Complete/Abandoned work.
   * `repositoryId` narrows the result after that global selection.
   */
  readonly listKanbanWorkItems: (
    repositoryId?: string,
  ) => Effect.Effect<readonly WorkItemRecord[], ListWorkItemsError>
  /**
   * Historical Completed Work Items across all repositories (Complete and
   * Abandoned only). No rolling 24-hour window. Ordered by stateReadyAt
   * newest-first with a stable rowid tie-break. Page is 1-based.
   */
  readonly listCompletedWorkItems: (options: {
    readonly page: number
    readonly pageSize: number
  }) => Effect.Effect<CompletedWorkItemsPage, ListWorkItemsError>
  readonly timingHistory: (
    filter: TimingHistoryFilter,
  ) => Effect.Effect<TimingHistoryResult, WorkItemLifecycleDatabaseError>
  /**
   * True when any Work Item (any state) has this OpenCode Session id.
   * Used to gate GraphQL session usage reads to harness-owned Sessions.
   */
  readonly ownsSessionId: (
    sessionId: string,
  ) => Effect.Effect<boolean, ListWorkItemsError>
  /**
   * Resolve an opaque backend Session ID to exactly one Work Item.
   * Fetches two rows so zero, one, and multiple matches are distinct.
   */
  readonly findWorkItemBySessionId: (
    sessionId: string,
  ) => Effect.Effect<WorkItemSessionLookup, FindWorkItemBySessionIdError>
  /**
   * Count unique Work Items with a non-null GitHub PR number and a successful
   * commit Step Run whose finished_at is in the half-open range [fromMs, toMs).
   */
  readonly countCommittedPullRequests: (
    fromMs: number,
    toMs: number,
  ) => Effect.Effect<number, ListWorkItemsError>
  /**
   * Advance after a confirmed Work Item PR outcome from Refresh.
   * `merged` supersedes any unfinished step (including Needs Human and Work
   * Items paused for closed Issue + open/indeterminate PR) that owns a Work
   * Item PR: interrupt/cancel active Step Runs, clear pause and operator
   * reason, then local
   * cleanup toward Complete. `closed_unmerged` Abandons Decide/Merge/Resolve
   * Needs Human handoffs. `merge_conflict` advances Decide/Merge Needs Human
   * to Resolve PR Merge Conflict; `merge_conflict_cleared` advances Resolve
   * Needs Human to Watch PR Status Checks.
   */
  readonly continueAfterHumanPrOutcome: (
    workItemId: string,
    outcome: HumanPrOutcome,
  ) => Effect.Effect<WorkItemRecord, ContinueAfterHumanPrOutcomeError>
  /**
   * Stop eligible unfinished Work Items after Refresh observes competing
   * Issue-closing PRs. Interrupts running work, cancels queued Step Runs,
   * clears holds, and parks each Work Item at Needs Human.
   */
  readonly stopForCompetingIssueClosingPullRequests: (
    repositoryId: string,
    observations: readonly CompetingIssueClosingPullRequestObservation[],
  ) => Effect.Effect<
    number,
    | WorkItemLifecycleDatabaseError
    | EnqueueError
    | InvalidQueueNameError
    | DatabaseError
    | RepositoryNotFoundError
  >
  /**
   * After Issue reconciliation for a Repository: revalidate Work Items Waiting
   * for blockers. Implementable Issues leave the hold and get their next Step
   * Run. Still-blocked valid
   * open leaves stay held. Invalid candidates fail terminally. Repository
   * Paused does not block lift; path is full remote (no pause-before-step).
   */
  readonly releaseWaitingForBlockers: (
    repositoryId: string,
  ) => Effect.Effect<
    number,
    | WorkItemLifecycleDatabaseError
    | EnqueueError
    | InvalidQueueNameError
    | DatabaseError
    | RepositoryNotFoundError
  >
  /**
   * After the Repository CI Gate is no longer Closed: lift Waiting for CI
   * Repair holds. Non-paused pre-admission and merge-approved Work Items
   * get their next Step Run. Paused Work Items keep Pause
   * and are not started.
   */
  readonly releaseWaitingForCiRepair: (
    repositoryId: string,
  ) => Effect.Effect<
    number,
    | WorkItemLifecycleDatabaseError
    | EnqueueError
    | InvalidQueueNameError
    | DatabaseError
    | RepositoryNotFoundError
  >
  /**
   * After Issue reconciliation: unfinished Attention Work Items that do not
   * own a Work Item PR and whose Issue is no longer Relevant advance local
   * cleanup toward Complete. Running Step Runs, owned-PR items, competing
   * Issue-closing PR stops, and Waiting for blockers are left alone.
   */
  readonly completeParkedAttentionWhenIssueNoLongerRelevant: (
    repositoryId: string,
  ) => Effect.Effect<
    number,
    | WorkItemLifecycleDatabaseError
    | EnqueueError
    | InvalidQueueNameError
    | DatabaseError
    | RepositoryNotFoundError
  >
}

export class WorkItemLifecycle extends Context.Service<
  WorkItemLifecycle,
  WorkItemLifecycleShape
>()("@ready-for-agent/work-item-lifecycle/WorkItemLifecycle") {}

/** Operator-visible reason when Issue is closed/missing and PR is still open. */
export const formatIssueClosedWhilePrOpenMessage = (
  issueNumber: number,
  pullRequestNumber: number,
): string =>
  `Issue #${issueNumber} is closed or no longer present while pull request #${pullRequestNumber} is still open. Reopen the issue if you want to continue, then Start job.`

/**
 * Operator-visible reason when Issue is closed/missing and PR status is
 * indeterminate (lookup failed or PR not found). Same Pause policy as open PR.
 */
export const formatIssueClosedPrStatusIndeterminateMessage = (
  issueNumber: number,
  pullRequestNumber: number,
): string =>
  `Issue #${issueNumber} is closed or no longer present while pull request #${pullRequestNumber} appears still open or its status could not be confirmed. Reopen the issue if you want to continue, then Start job.`

/**
 * Parked Attention with no owned Work Item PR: failed/interrupted latest Step
 * Run, paused, or Needs Human — excluding competing-PR stops, holds, running
 * work, and local cleanup itself.
 */
export const isParkedAttentionWithoutOwnedPr = (input: {
  readonly state: WorkItemState
  readonly paused: boolean
  readonly waitingForBlockers: boolean
  readonly waitingForCiRepair: boolean
  readonly pullRequestNumber: number | null
  readonly failureCode: string | null
  readonly latestStatus: string | undefined
  readonly hasActiveStepRun: boolean
}): boolean => {
  if (
    input.state === "complete" ||
    input.state === "failed" ||
    input.state === "abandoned" ||
    input.state === "local_cleanup"
  ) {
    return false
  }
  if (input.waitingForBlockers) {
    return false
  }
  if (input.waitingForCiRepair) {
    return false
  }
  if (input.pullRequestNumber !== null) {
    return false
  }
  if (input.failureCode === "issue_closing_pull_request_unowned") {
    return false
  }
  if (input.hasActiveStepRun) {
    return false
  }
  if (input.paused) {
    return true
  }
  if (input.state === "needs_human") {
    return true
  }
  return input.latestStatus === "failed" || input.latestStatus === "interrupted"
}

export const issueIsNoLongerRelevant = (
  issues: readonly {
    readonly issueNumber: number
    readonly nativeId?: string
    readonly state: string
  }[],
  issueNumber: number,
  nativeId?: string | null,
): boolean => {
  const issue = findStoredIssueForWorkItem(issues, {
    issue_number: issueNumber,
    issue_native_id: nativeId ?? null,
  })
  return issue === undefined || issue.state !== "OPEN"
}

export const shouldCompleteParkedAttentionWhenIssueNoLongerRelevant = (input: {
  readonly state: WorkItemState
  readonly paused: boolean
  readonly waitingForBlockers: boolean
  readonly waitingForCiRepair: boolean
  readonly pullRequestNumber: number | null
  readonly failureCode: string | null
  readonly latestStatus: string | undefined
  readonly hasActiveStepRun: boolean
  readonly issueNumber: number
  readonly issueNativeId?: string | null
  readonly issues: readonly {
    readonly issueNumber: number
    readonly nativeId?: string
    readonly state: string
  }[]
  readonly origin?: WorkItemOrigin
}): boolean =>
  workItemOriginPolicy(input.origin).completesWhenIssueNoLongerRelevant
    ? isParkedAttentionWithoutOwnedPr(input) &&
      issueIsNoLongerRelevant(
        input.issues,
        input.issueNumber,
        input.issueNativeId,
      )
    : false

/** Operator-visible reason when Issue is closed/missing and PR was closed unmerged. */
export const formatIssueClosedPrClosedUnmergedMessage = (
  issueNumber: number,
  pullRequestNumber: number,
): string =>
  `Issue #${issueNumber} is closed or no longer present and pull request #${pullRequestNumber} was closed without merge. Start job after reopening if you want to continue, or Abandon or Reset.`

/**
 * Step Run history reason when Issue revalidation finds the Issue closed/missing
 * and the owned Work Item PR is already merged — advances to local cleanup.
 */
export const formatIssueClosedPrMergedMessage = (
  issueNumber: number,
  pullRequestNumber: number,
): string =>
  `Issue #${issueNumber} is closed or no longer present and pull request #${pullRequestNumber} is merged; advancing to local cleanup`

export const makeWorkItemLifecycleLive = (
  config: WorkItemLifecycleConfig = {},
): Layer.Layer<
  WorkItemLifecycle,
  NonTransactionalQueueError,
  | SqlClient.SqlClient
  | DbService
  | QueueService
  | LifecycleSteps
  | ActiveAgentBackend
  | GitHubService
  | GitLabService
  | AzureDevOpsService
  | LinearService
> =>
  Layer.effect(
    WorkItemLifecycle,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const db = yield* DbService
      const queue = yield* QueueService
      const steps = yield* LifecycleSteps
      const activeAgentBackend = yield* ActiveAgentBackend
      const github = yield* GitHubService
      const gitlab = yield* GitLabService
      const azureDevOps = yield* AzureDevOpsService
      const linear = yield* LinearService
      const pullRequestEvents = yield* PullRequestEvents
      /**
       * Resolve build/review models for a backend id (create: effective;
       * turns: captured). Uses repository flat columns (project effective)
       * then harness `backendModelPrefs` for that backend id.
       */
      const resolveModelsForBackend = (
        repositoryId: string,
        backendId: string,
      ): Effect.Effect<
        AgentModelSelection,
        BuildModelNotConfiguredError | DatabaseError
      > =>
        resolveAgentModelsForBackend(repositoryId, backendId).pipe(
          Effect.provideService(DbService, db),
          Effect.provideService(ActiveAgentBackend, activeAgentBackend),
        )
      const notifyWorkItemsChanged = (
        repositoryId: string,
      ): Effect.Effect<void> => db.notifyWorkItemsChanged(repositoryId)
      const maxDurations: LifecycleMaxDurations = {
        ...DEFAULT_LIFECYCLE_MAX_DURATIONS,
        ...config.maxDurations,
      }
      const maxDurationFor = (
        step: OperationalLifecycleStep,
        workItem: Pick<WorkItemRow, "remote">,
      ) =>
        step === "create_worktree" && workItem.remote
          ? REMOTE_CHECKOUT_MAX_DURATION
          : maxDurations[step]
      /** Long enough for any Lifecycle Step, plus the job worker's grace. */
      const stepJobLeaseMs =
        Math.max(...Object.values(maxDurations).map(Duration.toMillis)) +
        Duration.toMillis(LIFECYCLE_JOB_VISIBILITY_GRACE)
      const inspectInput = {
        cwd: config.inspectCwd ?? process.cwd(),
        timeout: "30 seconds" as const,
      }
      const activeStepExecutions = new Map<
        string,
        {
          readonly workItemId: string
          readonly cancel: Deferred.Deferred<void>
          readonly finished: Deferred.Deferred<void>
          reasonCode: StepRunReasonCode
          /** Still Queued: no capacity yet, so nothing has started. */
          waitingForCapacity: boolean
        }
      >()
      /**
       * Stop waiting for capacity on behalf of a Work Item whose queued Step
       * Run was just cancelled. Running Step Runs are left alone.
       */
      const withdrawCapacityWaits = (workItemId: string) =>
        Effect.forEach(
          [...activeStepExecutions.values()].filter(
            (execution) =>
              execution.workItemId === workItemId &&
              execution.waitingForCapacity,
          ),
          ({ cancel }) => Deferred.succeed(cancel, undefined),
          { discard: true },
        )
      const resettingWorkItems = new Set<string>()
      const replaceImplementStop = (
        workItemId: string,
        stepRunId: string,
        previous: string | null,
        next: string | null,
        missingSessionId: string | null = null,
      ) =>
        sql
          .unsafe(
            `UPDATE work_item SET pending_implement_stop = ?,
                    session_id = NULLIF(session_id, ?)
             WHERE id = ? AND pending_implement_stop IS ?
               AND (? IS NULL OR session_id = ?)
               AND EXISTS (
                 SELECT 1 FROM step_run WHERE id = ? AND work_item_id = work_item.id
                   AND status = 'running'
               )
             RETURNING id`,
            [
              next,
              missingSessionId,
              workItemId,
              previous,
              missingSessionId,
              missingSessionId,
              stepRunId,
            ],
          )
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.flatMap((rows) =>
              rows.length === 0
                ? Effect.fail(
                    new WorkItemLifecycleDatabaseError({
                      message:
                        "The pending Implement stop or Step Run changed during recovery.",
                    }),
                  )
                : Effect.void,
            ),
          )
      const readImplementTurn = (
        workItem: WorkItemRow,
        target: PendingImplementStop & { readonly attempt?: ImplementAttempt },
      ) =>
        Effect.gen(function* () {
          const cwd = workItem.worktree_path
          if (cwd === null || workItem.agent_backend !== "opencode") {
            return yield* new LifecycleStepFailedError({
              message: `Retry could not check OpenCode session ${target.sessionId}: the original worktree or OpenCode connection is unavailable.`,
            })
          }
          if (target.promptDigest !== undefined) {
            const recover = activeAgentBackend.recoverImplementTurn
            if (
              !recover ||
              !target.attempt ||
              ("queuedPromptId" in target &&
                target.queuedPromptId !== undefined)
            ) {
              return yield* new LifecycleStepFailedError({
                message:
                  "Retry cannot safely identify the original Implement turn.",
              })
            }
            if (
              "invocation" in target &&
              target.attempt.worktree === undefined
            ) {
              const verify = activeAgentBackend.verifyImplementStopped
              if (!verify)
                return yield* new LifecycleStepFailedError({
                  message:
                    "Retry cannot verify the earlier standalone Implement invocation stopped.",
                })
              yield* verify("opencode", {
                ...target,
                cwd,
                forRetry: true,
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new LifecycleStepFailedError({
                      message: `Cannot confirm the standalone Implement invocation stopped. Wait for it to stop, then retry Implement. ${cause.message}`,
                    }),
                ),
              )
            }
            return yield* recover("opencode", {
              ...target,
              promptDigest: target.promptDigest,
              cwd,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new LifecycleStepFailedError({
                    message: `Retry kept the original Implement turn: ${cause.message}`,
                  }),
              ),
            )
          }
          if ("invocation" in target) {
            return yield* new LifecycleStepFailedError({
              message:
                "An earlier OpenCode Implement turn has not been confirmed stopped. Use Reset and follow its recovery instructions if it cannot confirm the turn stopped.",
            })
          }
          if (target.queuedPromptId === undefined) {
            // Retry needs an idle session even if the earlier server exited.
            const verify = activeAgentBackend.verifyImplementStopped
            if (verify === undefined) {
              return yield* new LifecycleStepFailedError({
                message: `Retry could not check OpenCode session ${target.sessionId}: stop verification is unavailable.`,
              })
            }
            yield* verify("opencode", { ...target, cwd, forRetry: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new LifecycleStepFailedError({
                    message: `Retry could not confirm that OpenCode session ${target.sessionId} stopped. Make sure OpenCode is reachable and wait for that session to finish, then retry Implement.${cause.message ? ` ${cause.message}` : ""}`,
                  }),
              ),
            )
            return undefined
          }
          const reconcile = activeAgentBackend.reconcileQueuedImplementStop
          if (reconcile === undefined) {
            return yield* new LifecycleStepFailedError({
              message: `Retry could not verify queued OpenCode prompt ${target.queuedPromptId} in session ${target.sessionId}: the original worktree or OpenCode connection is unavailable.`,
            })
          }
          const reply = yield* reconcile("opencode", {
            ...target,
            queuedPromptId: target.queuedPromptId,
            cwd,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new LifecycleStepFailedError({
                  message: `Retry kept the pending OpenCode Implement stop: ${cause.message}`,
                }),
            ),
          )
          return reply
        })

      /** Outside Implement there is no reply to recover: only prove it stopped. */
      const settleEarlierTurn = (
        workItem: WorkItemRow,
        stepRunId: string,
        record: string,
      ) =>
        Effect.gen(function* () {
          const target = yield* decodePendingImplementStop(record).pipe(
            Effect.mapError(
              () =>
                new LifecycleStepFailedError({
                  message:
                    "Could not verify the earlier turn: its saved stop record is invalid.",
                }),
            ),
          )
          if ("backend" in target) return
          const stillRunning = (detail: string) =>
            new LifecycleStepFailedError({
              message: `${sessionMayBeRunning(target.sessionId)} No new turn was started. ${detail}`,
            })
          const verify = activeAgentBackend.verifyImplementStopped
          if (verify === undefined || workItem.agent_backend !== "opencode") {
            return yield* stillRunning("Stop verification is unavailable.")
          }
          yield* verify("opencode", {
            ...target,
            cwd: workItem.worktree_path ?? inspectInput.cwd,
            forRetry: true,
          }).pipe(Effect.mapError((cause) => stillRunning(cause.message ?? "")))
          yield* replaceImplementStop(workItem.id, stepRunId, record, null)
        })

      /** Add a warning when the Step Run ended without a confirmed stop. */
      const withUnconfirmedStop = (workItemId: string, message: string) =>
        Effect.gen(function* () {
          const record = (yield* loadWorkItemRow(workItemId))
            ?.pending_implement_stop
          if (record == null) return message
          const target = yield* decodePendingImplementStop(record).pipe(
            Effect.orElseSucceed(() => null),
          )
          // A confirmed Implement stop keeps its record, with a worktree
          // snapshot, so Retry can recover the reply.
          return target === null ||
            "backend" in target ||
            target.attempt?.worktree !== undefined
            ? message
            : `${message.replace(/\.$/, "")}. ${sessionMayBeRunning(target.sessionId)}`
        })

      const loadRetryInputHistory = (workItem: WorkItemRow) =>
        readImplementInputHistory(sql, workItem).pipe(
          Effect.mapError(toDatabaseError),
        )

      const resumableImplementSession = (
        backendId: string,
        sessionId: string | null,
      ) =>
        Effect.gen(function* () {
          if (!sessionId) return null
          const telemetry = yield* activeAgentBackend.getSessionTelemetry({
            backendId,
            sessionId,
          })
          if (telemetry.availability === "unavailable")
            return yield* new LifecycleStepFailedError({
              message:
                "The Implement session is temporarily unavailable. Check the Agent Backend and retry; no new session was started.",
            })
          return telemetry.availability === "missing" ? null : sessionId
        })

      const reconcileImplementStop = (workItem: WorkItemRow, record: string) =>
        Effect.gen(function* () {
          const target = yield* decodePendingImplementStop(record).pipe(
            Effect.mapError(
              () =>
                new LifecycleStepFailedError({
                  message:
                    "Retry could not verify the earlier turn: the saved Implement stop record is invalid.",
                }),
            ),
          )
          if (
            "backend" in target &&
            (target.backend !== workItem.agent_backend ||
              (target.reply === null && !target.attempt.clarification))
          ) {
            return yield* new LifecycleStepFailedError({
              message:
                "Retry cannot verify the saved Implement result for this backend.",
            })
          }
          const result =
            "backend" in target
              ? (target.reply ?? undefined)
              : yield* readImplementTurn(workItem, target)
          const { attempt } = target
          if (
            result === "unsubmitted" &&
            attempt?.worktree === undefined &&
            !("invocation" in target)
          ) {
            // Idle before submission does not rule out a still-running client.
            return yield* new LifecycleStepFailedError({
              message:
                "The earlier Implement client has not been confirmed stopped. Check the original session before retrying.",
            })
          }
          let sessionId = result === "missing" ? null : target.sessionId
          let reply: AgentTurnResult | undefined =
            typeof result === "string" ? undefined : result
          if (reply && reply.sessionId !== sessionId) {
            return yield* new LifecycleStepFailedError({
              message:
                "The recovered Implement reply belongs to a different session.",
            })
          }
          // A durable cancellation of this exact inbox item proves the
          // queued prompt never reached the session, even across a restart.
          const unsubmitted =
            result === "unsubmitted" || result === "cancelled_before_delivery"
          const undelivered = unsubmitted ? attempt?.continuation : undefined
          let fallback = attempt
            ? undefined
            : yield* loadRetryInputHistory(workItem)
          let instructionsChanged = attempt
            ? (undelivered?.instructionsChanged ?? false)
            : (fallback?.instructionsChanged ?? false)
          const answerChanged =
            undelivered?.answerChanged ||
            attempt?.answer !== digest(workItem.resume_answer)
          let reason: ImplementRetry["reason"] =
            sessionId === null
              ? "session_missing"
              : reply
                ? "exact_reply"
                : "interrupted"
          if (attempt) {
            const current = {
              ...toLifecycleStepContext(workItem),
              ...ciRepairContext(workItem),
            }
            const issue =
              current.origin === "issue"
                ? yield* loadImplementIssue(current).pipe(
                    Effect.provideService(DbService, db),
                  )
                : null
            if (unsubmitted)
              reason = undelivered
                ? "continuation_not_submitted"
                : "initial_not_submitted"
            instructionsChanged ||=
              attempt.instructions !== implementInstructions(current, issue)
            if (reply) {
              const unchanged = yield* verifyImplementWorktree(
                steps,
                workItem.worktree_path,
                attempt,
                reply.completedAt,
              )
              if (unchanged === null) {
                return yield* new LifecycleStepFailedError({
                  message:
                    "Cannot verify the worktree at the end of the original Implement turn. Inspect the session and worktree before recovery.",
                })
              }
              const observationChanged =
                current.origin === "ci_repair" &&
                (yield* ciObservationChanged(
                  sql,
                  workItem.id,
                  target.sessionId,
                  attempt,
                ))
              if (
                instructionsChanged ||
                answerChanged ||
                !unchanged ||
                observationChanged
              ) {
                reason = instructionsChanged
                  ? "instructions_changed"
                  : answerChanged
                    ? "operator_input_changed"
                    : !unchanged
                      ? "worktree_changed"
                      : "ci_observation_changed"
                reply = undefined
              }
            }
            if (attempt.clarification && !reply) {
              return yield* new LifecycleStepFailedError({
                message:
                  "The one permitted Implement report clarification has no applicable reply. Inspect the original session; implementation was not restarted.",
              })
            }
          }
          const decision = reply && parseDecisionNeeded(reply.assistantText)
          const clarify =
            !attempt?.clarification &&
            workItem.origin === "ci_repair" &&
            decision?._tag === "invalid" &&
            decision.reason === "missing_request"
          // A saved final is self-contained. A follow-up needs a live session;
          // unlike OpenCode, local reply checkpoints don't establish that.
          if ("backend" in target && (!reply || clarify)) {
            sessionId = yield* resumableImplementSession(
              target.backend,
              sessionId,
            )
            if (!sessionId) {
              if (clarify)
                return yield* new LifecycleStepFailedError({
                  message:
                    "The original Implement session is missing. A report clarification requires that same session.",
                })
              reason = "session_missing"
            } else if (!reply) {
              // A later retry may have acknowledged new inputs before it
              // was interrupted, leaving this older local reply in place.
              fallback = yield* loadRetryInputHistory(workItem)
            }
          }
          const retry: ImplementRetry = {
            reason,
            instructionsChanged,
            deliveredInput:
              unsubmitted && undelivered?.observationPending !== false
                ? null
                : (fallback?.deliveredInput ?? attempt?.observation ?? null),
            answerChanged,
            clarification: attempt?.clarification ?? false,
          }
          yield* Effect.logInfo("Implement retry recovery", {
            workItemId: workItem.id,
            reason,
            path: clarify
              ? "clarify"
              : reply
                ? "recover"
                : sessionId
                  ? "continue"
                  : "fresh",
          })
          return { sessionId, reply, retry, clarify }
        })

      // Backends without transcript recovery and attempts predating the
      // checkpoint can still continue, but never infer a result from a tail.
      const retryWithoutCheckpoint = (
        workItem: WorkItemRow,
        stepRunId: string,
      ) =>
        Effect.gen(function* () {
          const [previous] = yield* sql
            .unsafe<{ step: string; status: string }>(
              `SELECT step, status FROM step_run WHERE work_item_id = ? AND id != ?
             ORDER BY queued_at DESC, rowid DESC LIMIT 1`,
              [workItem.id, stepRunId],
            )
            .pipe(Effect.mapError(toDatabaseError))
          if (
            previous?.step !== "implement" ||
            !["failed", "interrupted"].includes(previous.status)
          )
            return undefined
          const sessionId = yield* resumableImplementSession(
            workItem.agent_backend,
            workItem.session_id?.trim() || null,
          )
          const reason: ImplementRetry["reason"] = sessionId
            ? "no_turn_checkpoint"
            : "session_missing"
          yield* Effect.logInfo("Implement retry recovery", {
            workItemId: workItem.id,
            reason,
            path: sessionId ? "continue" : "fresh",
          })
          return {
            sessionId,
            reply: undefined,
            clarify: false,
            retry: {
              reason,
              ...(yield* loadRetryInputHistory(workItem)),
              answerChanged: true,
              clarification: false,
            },
          }
        })

      /** Work Items being advanced to local cleanup because their PR merged. */
      const mergeSupersedingWorkItems = new Set<string>()
      /** Work Items being parked because Refresh observed a competing PR. */
      const competingPrStoppingWorkItems = new Set<string>()

      if (!queue.queueInTransaction) {
        return yield* new NonTransactionalQueueError({
          message:
            "Work Item Lifecycle requires a QueueService that participates in database transactions",
        })
      }

      // Best-effort graceful shutdown: interrupt in-process Step Runs so dispose
      // does not leave durable `running` when the process exits cleanly.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const executions = [...activeStepExecutions.values()]
          if (executions.length === 0) {
            return
          }
          // Waiting Step Runs first: stopping running work frees capacity, and
          // a Step Run that has not started must stay Queued for the restart.
          yield* Effect.forEach(
            [
              ...executions.filter((item) => item.waitingForCapacity),
              ...executions.filter((item) => !item.waitingForCapacity),
            ],
            ({ cancel }) => Deferred.succeed(cancel, undefined),
            { discard: true },
          )
          yield* Effect.forEach(
            executions,
            ({ finished }) => Deferred.await(finished),
            { discard: true, concurrency: "unbounded" },
          )
        }),
      )

      const findUnfinishedWorkItemId = (
        repositoryId: string,
        issueNumber: number,
        nativeId?: string,
      ): Effect.Effect<string | null, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const identity = nativeId ?? String(issueNumber)
          const rows = (yield* sql
            .unsafe(
              `SELECT id FROM work_item
             WHERE repository_id = ?
               AND origin = 'issue'
               AND (
                 issue_native_id = ?
                 OR (
                   (issue_native_id IS NULL OR issue_native_id = '')
                   AND CAST(issue_number AS TEXT) = ?
                 )
               )
               AND state NOT IN ('complete', 'failed', 'abandoned')
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`,
              [repositoryId, identity, identity],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            id: string
          }[]
          return rows[0]?.id ?? null
        })

      const unfinishedWorkItemExistsError = (
        repositoryId: string,
        issueNumber: number,
        nativeId: string,
        knownWorkItemId?: string,
      ): Effect.Effect<
        never,
        UnfinishedWorkItemExistsError | WorkItemLifecycleDatabaseError
      > =>
        Effect.gen(function* () {
          const workItemId =
            knownWorkItemId ??
            (yield* findUnfinishedWorkItemId(
              repositoryId,
              issueNumber,
              nativeId,
            ))
          return yield* new UnfinishedWorkItemExistsError({
            repositoryId,
            issueNumber,
            workItemId: workItemId ?? "unknown",
          })
        })

      const loadStepRuns = (
        workItemIds: readonly string[],
        nowMs: number,
      ): Effect.Effect<
        Map<string, StepRunRecord[]>,
        WorkItemLifecycleDatabaseError
      > =>
        Effect.gen(function* () {
          const byWorkItem = new Map<string, StepRunRecord[]>()
          if (workItemIds.length === 0) {
            return byWorkItem
          }

          const placeholders = workItemIds.map(() => "?").join(", ")
          const rows = (yield* sql
            .unsafe(
              `SELECT ${STEP_RUN_SELECT_COLUMNS},
                    (SELECT MAX(outcome) FROM pr_status_check
                      WHERE handled_by_step_run_id = step_run.id
                    ) AS status_check_handoff
             FROM step_run
             WHERE work_item_id IN (${placeholders})
             -- Leading with work_item_id follows the index: no temporary sort.
             ORDER BY work_item_id, queued_at ASC, rowid ASC`,
              [...workItemIds],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly StepRunRow[]

          for (const row of rows) {
            const record = toStepRunRecord(row, nowMs)
            const existing = byWorkItem.get(row.work_item_id)
            if (existing) {
              existing.push(record)
            } else {
              byWorkItem.set(row.work_item_id, [record])
            }
          }
          return byWorkItem
        })

      const getWorkItem = Effect.fn("WorkItemLifecycle.getWorkItem")(function* (
        workItemId: string,
      ) {
        const nowMs = yield* Clock.currentTimeMillis
        const rows = (yield* sql
          .unsafe(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
           FROM work_item
           WHERE id = ?
           LIMIT 1`,
            [workItemId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]

        const row = rows[0]
        if (!row) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        const stepRunsByWorkItem = yield* loadStepRuns([row.id], nowMs)
        return yield* toWorkItemRecord(
          row,
          stepRunsByWorkItem.get(row.id) ?? [],
          nowMs,
        )
      })

      const listWorkItemsForIssue = Effect.fn(
        "WorkItemLifecycle.listWorkItemsForIssue",
      )(function* (repositoryId: string, nativeId: string) {
        const nowMs = yield* Clock.currentTimeMillis
        const rows = (yield* sql
          .unsafe(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
           FROM work_item
           WHERE repository_id = ?
             AND origin = 'issue'
             AND (
               issue_native_id = ?
               OR (
                 (issue_native_id IS NULL OR issue_native_id = '')
                 AND CAST(issue_number AS TEXT) = ?
               )
             )
           ORDER BY created_at ASC, rowid ASC`,
            [repositoryId, nativeId, nativeId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]

        const stepRunsByWorkItem = yield* loadStepRuns(
          rows.map((row) => row.id),
          nowMs,
        )
        const records = []
        for (const row of rows) {
          records.push(
            yield* toWorkItemRecord(
              row,
              stepRunsByWorkItem.get(row.id) ?? [],
              nowMs,
            ),
          )
        }
        return records
      })

      const listWorkItemsForRepository = Effect.fn(
        "WorkItemLifecycle.listWorkItemsForRepository",
      )(function* (repositoryId: string, scope?: RepositoryWorkItemScope) {
        if (typeof scope === "object" && scope.issueCards.length === 0)
          return []
        const filter = repositoryWorkItemFilter(repositoryId, scope)
        const nowMs = yield* Clock.currentTimeMillis
        const rows = yield* sql
          .unsafe<WorkItemRow>(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
           FROM work_item
           WHERE ${filter.sql}
           ORDER BY created_at ASC, rowid ASC`,
            filter.params,
          )
          .pipe(Effect.mapError(toDatabaseError))

        const stepRunsByWorkItem = yield* loadStepRuns(
          rows.map((row) => row.id),
          nowMs,
        )
        const records = []
        for (const row of rows) {
          records.push(
            yield* toWorkItemRecord(
              row,
              stepRunsByWorkItem.get(row.id) ?? [],
              nowMs,
            ),
          )
        }
        return records
      })

      const listKanbanWorkItems = Effect.fn(
        "WorkItemLifecycle.listKanbanWorkItems",
      )(function* (repositoryId?: string) {
        const nowMs = yield* Clock.currentTimeMillis
        const filter = kanbanWorkItemFilter(nowMs, repositoryId)
        // Lanes sort stably, so this order decides ties: unfinished work before
        // failures, then the Repository order of DbService.listRepositories.
        const rows = yield* sql
          .unsafe<WorkItemRow>(
            `WITH repository_order AS (
               SELECT id AS ordered_repository_id,
                      ROW_NUMBER() OVER (
                        ORDER BY forge, forge_host, lower(project_path)
                      ) AS repository_position
               FROM repository
             )
             SELECT ${WORK_ITEM_SELECT_COLUMNS}
             FROM work_item
             JOIN repository_order ON ordered_repository_id = repository_id
             WHERE ${filter.sql}
             ORDER BY state = 'failed' AND failure_code IS NOT ?,
                      repository_position, created_at, work_item.rowid`,
            [...filter.params, RETRYABLE_FAILED_WORK_ITEM_CODE],
          )
          .pipe(Effect.mapError(toDatabaseError))

        const stepRunsByWorkItem = yield* loadStepRuns(
          rows.map((row) => row.id),
          nowMs,
        )
        return yield* Effect.forEach(rows, (row) =>
          toWorkItemRecord(row, stepRunsByWorkItem.get(row.id) ?? [], nowMs),
        )
      })

      /**
       * Server-side pagination for historical Completed (no 24 h window).
       * Clamps page/pageSize the same way as GraphQL so direct callers cannot
       * request an unbounded LIMIT.
       */
      const listCompletedWorkItems = Effect.fn(
        "WorkItemLifecycle.listCompletedWorkItems",
      )(function* (options: {
        readonly page: number
        readonly pageSize: number
      }) {
        const page =
          !Number.isFinite(options.page) || options.page < 1
            ? 1
            : Math.max(1, Math.trunc(options.page))
        const pageSize =
          !Number.isFinite(options.pageSize) || options.pageSize < 1
            ? COMPLETED_WORK_ITEMS_DEFAULT_PAGE_SIZE
            : Math.min(
                COMPLETED_WORK_ITEMS_MAX_PAGE_SIZE,
                Math.trunc(options.pageSize),
              )
        const offset = (page - 1) * pageSize
        const nowMs = yield* Clock.currentTimeMillis

        const countRows = (yield* sql
          .unsafe(
            `SELECT COUNT(*) AS count
             FROM work_item
             WHERE state IN ('complete', 'abandoned')`,
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly count: number
        }[]
        const totalCount = Number(countRows[0]?.count ?? 0)

        const rows = (yield* sql
          .unsafe(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
             FROM work_item
             WHERE state IN ('complete', 'abandoned')
             ORDER BY state_ready_at DESC, rowid DESC
             LIMIT ? OFFSET ?`,
            [pageSize, offset],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]

        const stepRunsByWorkItem = yield* loadStepRuns(
          rows.map((row) => row.id),
          nowMs,
        )
        const items = []
        for (const row of rows) {
          items.push(
            yield* toWorkItemRecord(
              row,
              stepRunsByWorkItem.get(row.id) ?? [],
              nowMs,
            ),
          )
        }
        return {
          items,
          page,
          pageSize,
          totalCount,
        } satisfies CompletedWorkItemsPage
      })

      const ownsSessionId = Effect.fn("WorkItemLifecycle.ownsSessionId")(
        function* (sessionId: string) {
          const rows = (yield* sql
            .unsafe(
              `SELECT 1 AS owned
               FROM work_item
               WHERE session_id = ?
               LIMIT 1`,
              [sessionId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly owned: number
          }[]
          return rows.length > 0
        },
      )

      const findWorkItemBySessionId = Effect.fn(
        "WorkItemLifecycle.findWorkItemBySessionId",
      )(function* (sessionId: string) {
        const rows = (yield* sql
          .unsafe(
            `SELECT id, repository_id, agent_backend, worktree_path, state,
                    execution_profile_present, execution_profile_build_model,
                    execution_profile_build_thinking_level,
                    execution_profile_review_same_as_build,
                    execution_profile_review_model,
                    execution_profile_review_thinking_level
             FROM work_item
             WHERE session_id = ?
             LIMIT 2`,
            [sessionId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly id: string
          readonly repository_id: string
          readonly agent_backend: string
          readonly worktree_path: string | null
          readonly state: WorkItemState
          readonly execution_profile_present: boolean | number | null
          readonly execution_profile_build_model: string | null
          readonly execution_profile_build_thinking_level: string | null
          readonly execution_profile_review_same_as_build:
            | boolean
            | number
            | null
          readonly execution_profile_review_model: string | null
          readonly execution_profile_review_thinking_level: string | null
        }[]

        const row = rows[0]
        if (row === undefined) {
          return yield* new SessionIdNotFoundError({ sessionId })
        }
        if (rows.length > 1) {
          return yield* new SessionIdAmbiguousError({ sessionId })
        }

        const runningStepRows = (yield* sql
          .unsafe(
            `SELECT step, reason_code
             FROM step_run
             WHERE work_item_id = ? AND status = 'running'
             LIMIT 1`,
            [row.id],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly step: string
          readonly reason_code: string | null
        }[]

        const explicitProfile = decodeExecutionProfile(row)
        const selection =
          explicitProfile !== null
            ? resolveExecutionProfileSelection(explicitProfile)
            : yield* Effect.gen(function* () {
                const repoPrefs = yield* db
                  .getRepositoryBackendModelPrefs(
                    row.repository_id,
                    row.agent_backend,
                  )
                  .pipe(
                    Effect.catchTag("RepositoryNotFoundError", () =>
                      Effect.succeed(null),
                    ),
                  )
                const harnessPrefs = yield* db.getBackendModelPrefs(
                  row.agent_backend,
                )
                return resolveAgentModelSelection(repoPrefs, harnessPrefs)
              }).pipe(
                Effect.catchTag("DatabaseError", () => Effect.succeed(null)),
              )
        const jumpModel = selectJumpAgentModel({
          runningStep: runningStepRows[0]?.step ?? null,
          runningStepReason: runningStepRows[0]?.reason_code ?? null,
          workItemState: row.state,
          selection,
        })

        return {
          agentBackend: row.agent_backend,
          sessionId,
          worktreePath: row.worktree_path,
          agentModel: jumpModel?.model ?? null,
          thinkingLevel: jumpModel?.thinkingLevel ?? null,
        } satisfies WorkItemSessionLookup
      })

      const countCommittedPullRequests = Effect.fn(
        "WorkItemLifecycle.countCommittedPullRequests",
      )(function* (fromMs: number, toMs: number) {
        const rows = (yield* sql
          .unsafe(
            `SELECT COUNT(DISTINCT wi.id) AS count
             FROM work_item wi
             INNER JOIN step_run sr ON sr.work_item_id = wi.id
             WHERE wi.pull_request_number IS NOT NULL
               AND sr.step = 'commit'
               AND sr.status = 'succeeded'
               AND sr.finished_at IS NOT NULL
               AND sr.finished_at >= ?
               AND sr.finished_at < ?`,
            [fromMs, toMs],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly count: number
        }[]
        return Number(rows[0]?.count ?? 0)
      })

      const loadStepRunRow = (
        stepRunId: string,
      ): Effect.Effect<StepRunRow | null, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT ${STEP_RUN_SELECT_COLUMNS}
              FROM step_run
              WHERE id = ?
              LIMIT 1`,
              [stepRunId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly StepRunRow[]
          return rows[0] ?? null
        })

      const loadWorkItemRow = (
        workItemId: string,
      ): Effect.Effect<WorkItemRow | null, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT ${WORK_ITEM_SELECT_COLUMNS}
             FROM work_item
             WHERE id = ?
             LIMIT 1`,
              [workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]
          return rows[0] ?? null
        })

      /**
       * The single seam for applying a Work Item state transition.
       *
       * Callers run this inside the transaction containing `mutation`. The
       * relation is checked only after the persisted state reaches `to`, so a
       * rejected or no-op mutation is not reported as an applied transition.
       */
      const applyLifecycleTransition = <A, E, R>(
        workItemId: string,
        to: WorkItemState,
        mutation: Effect.Effect<A, E, R>,
        didApply: (result: A) => boolean,
      ): Effect.Effect<A, E | SqlError, R> =>
        applyCheckedLifecycleTransition(
          Effect.gen(function* () {
            const rows = (yield* sql.unsafe(
              `SELECT state FROM work_item WHERE id = ? LIMIT 1`,
              [workItemId],
            )) as readonly { readonly state: WorkItemState }[]
            return rows[0]?.state
          }),
          to,
          mutation,
          didApply,
        )

      const encodeStepJob = (stepRunId: string) =>
        Schema.decodeUnknownEffect(WorkItemStepJob)({
          _tag: "work-item-step",
          stepRunId,
        }).pipe(
          Effect.mapError(
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Failed to encode work-item-step payload: ${String(error)}`,
                cause: error,
              }),
          ),
        )

      const encodeWakeJob = (workItemId: string, postponedUntil: number) =>
        Schema.decodeUnknownEffect(WorkItemWakeJob)({
          _tag: "work-item-wake",
          workItemId,
          postponedUntil,
        }).pipe(
          Effect.mapError(
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Failed to encode work-item-wake payload: ${String(error)}`,
                cause: error,
              }),
          ),
        )

      const enqueueStepRunForWorkItem = (
        workItemId: string,
        step: OperationalLifecycleStep,
        now: number,
        delay?: Duration.Duration,
      ): Effect.Effect<
        void,
        WorkItemLifecycleDatabaseError | EnqueueError | InvalidQueueNameError
      > =>
        Effect.gen(function* () {
          const nextStepRunId = makeStepRunId()
          yield* sql
            .unsafe(
              `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, ?, 'queued', NULL, ?, NULL, NULL, NULL, NULL, ?, ?)`,
              [nextStepRunId, workItemId, step, now, now, now],
            )
            .pipe(Effect.mapError(toDatabaseError))
          const payload = yield* encodeStepJob(nextStepRunId)
          const enqueue =
            delay === undefined
              ? queue.enqueue(WORK_ITEM_LIFECYCLE_QUEUE, payload, {
                  retryLimit: 1,
                })
              : queue.enqueueWithDelay(
                  WORK_ITEM_LIFECYCLE_QUEUE,
                  payload,
                  delay,
                  { retryLimit: 1 },
                )
          const jobId = yield* enqueue
          yield* sql
            .unsafe(
              `UPDATE step_run
             SET queue_job_id = ?, updated_at = ?
             WHERE id = ?`,
              [jobId, now, nextStepRunId],
            )
            .pipe(Effect.mapError(toDatabaseError))
        })

      const countAutonomousRetryPermits = (
        workItemId: string,
        step: OperationalLifecycleStep,
      ): Effect.Effect<number, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT COUNT(*) AS count FROM autonomous_retry
               WHERE work_item_id = ? AND lifecycle_step = ?`,
              [workItemId, step],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly count: number
          }[]
          return Number(rows[0]?.count ?? 0)
        })

      const insertAutonomousRetryPermit = (
        workItemId: string,
        step: OperationalLifecycleStep,
        now: number,
      ): Effect.Effect<void, WorkItemLifecycleDatabaseError> =>
        sql
          .unsafe(
            `INSERT INTO autonomous_retry (
               id, work_item_id, lifecycle_step, status, created_at, updated_at
             ) VALUES (?, ?, ?, 'reserved', ?, ?)`,
            [makeAutonomousRetryId(), workItemId, step, now, now],
          )
          .pipe(Effect.asVoid, Effect.mapError(toDatabaseError))

      const setPendingAutonomousRetry = (
        workItemId: string,
        pending: boolean,
        now: number,
      ): Effect.Effect<void, WorkItemLifecycleDatabaseError> =>
        sql
          .unsafe(
            `UPDATE work_item
             SET pending_autonomous_retry = ?, updated_at = ?
             WHERE id = ?`,
            [pending ? 1 : 0, now, workItemId],
          )
          .pipe(Effect.asVoid, Effect.mapError(toDatabaseError))

      const isPendingAutonomousRetry = (
        workItemId: string,
      ): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT pending_autonomous_retry FROM work_item WHERE id = ?`,
              [workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly pending_autonomous_retry: boolean | number | null
          }[]
          return Boolean(rows[0]?.pending_autonomous_retry)
        })

      const consumeAutonomousRetryIfPending = (
        workItemId: string,
        step: OperationalLifecycleStep,
        now: number,
      ): Effect.Effect<void, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          if (!(yield* isPendingAutonomousRetry(workItemId))) {
            return
          }
          yield* insertAutonomousRetryPermit(workItemId, step, now)
          yield* setPendingAutonomousRetry(workItemId, false, now)
        })

      const providerHoldRetryAtMs = (
        reasonDetail: string | null,
      ): number | null => {
        const retryAt = parseReasonDetail(reasonDetail)?.retryAt
        if (retryAt === undefined) {
          return null
        }
        const parsed = Date.parse(retryAt)
        return Number.isNaN(parsed) ? null : parsed
      }

      /**
       * Whether this Work Item may have its next Step Run enqueued now (must
       * run in a txn). A Closed Repository CI Gate holds an ordinary merge
       * instead. Capacity is taken later, by the work inside the Step Run.
       */
      const mayEnqueueStep = (
        workItemId: string,
        now: number,
      ): Effect.Effect<
        boolean,
        WorkItemLifecycleDatabaseError | DatabaseError
      > =>
        Effect.gen(function* () {
          const current = yield* loadWorkItemRow(workItemId)
          if (!current || current.waiting_for_ci_repair) {
            return false
          }
          if (
            yield* shouldHoldMergeForCiRepair({
              workItemId,
              repositoryId: current.repository_id,
              state: current.state,
            })
          ) {
            yield* applyCiRepairMergeHold(workItemId, now)
            return false
          }
          return true
        })

      /**
       * Upgrade path: Work Items left waiting for a Worker Slot by an earlier
       * version have no Step Run. Give each one its Step Run. New Work Items
       * never set `waiting_since`.
       */
      const resumeWorkerSlotWaiters = Effect.gen(function* () {
        const waiters = (yield* sql
          .unsafe(
            `SELECT id, state, paused FROM work_item
             WHERE waiting_since IS NOT NULL
             ORDER BY waiting_since ASC, created_at ASC, rowid ASC`,
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly id: string
          readonly state: WorkItemState
          readonly paused: boolean | number
        }[]
        const now = yield* Clock.currentTimeMillis
        for (const waiter of waiters) {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  `UPDATE work_item SET waiting_since = NULL, updated_at = ?
                   WHERE id = ?`,
                  [now, waiter.id],
                )
                if (
                  waiter.paused ||
                  isTerminalWorkItemState(waiter.state) ||
                  !(yield* mayEnqueueStep(waiter.id, now))
                ) {
                  return
                }
                const activeRows = (yield* sql.unsafe(
                  `SELECT id FROM step_run
                   WHERE work_item_id = ?
                     AND status IN ('queued', 'running')
                   LIMIT 1`,
                  [waiter.id],
                )) as readonly { readonly id: string }[]
                if (activeRows[0]) {
                  return
                }
                const step = waiter.state as OperationalLifecycleStep
                yield* enqueueStepRunForWorkItem(waiter.id, step, now)
                yield* consumeAutonomousRetryIfPending(waiter.id, step, now)
              }),
            )
            .pipe(
              Effect.catch((error) =>
                Effect.logError("Could not resume a Worker Slot waiter", {
                  workItemId: waiter.id,
                  error: String(error),
                }),
              ),
            )
        }
      })

      /**
       * Classify a held (Waiting for blockers) Work Item's Issue after
       * reconciliation. Still-blocked valid open leaves stay held — that is
       * not terminal. Mid-flight revalidation uses revalidateIssue instead.
       * Callers load the Issue store once per release pass and pass it in.
       */
      type HeldIssueClassification =
        | { readonly _tag: "still_blocked" }
        | { readonly _tag: "implementable" }
        | {
            readonly _tag: "invalid"
            readonly failureCode: string
            readonly failureMessage: string
          }

      const classifyHeldIssue = (
        issues: readonly IssueRecord[],
        workItem: Pick<
          WorkItemRow,
          "issue_number" | "issue_native_id" | "issue_tracker"
        > & { readonly issue_number: number },
      ): HeldIssueClassification => {
        const issue = findStoredIssueForWorkItem(issues, workItem)
        const issueNumber = workItem.issue_number
        const verdict = evaluateImplementableIssue(
          currentIssuePredicateInput(issue),
        )
        switch (verdict._tag) {
          case "match":
            return { _tag: "implementable" }
          case "issue_blocked":
            return { _tag: "still_blocked" }
          case "issue_missing":
            return {
              _tag: "invalid",
              failureCode: "issue_not_found",
              failureMessage: `Issue #${issueNumber} is no longer present in the Issue store`,
            }
          case "issue_not_open":
            return {
              _tag: "invalid",
              failureCode: "issue_not_open",
              failureMessage: `Issue #${issueNumber} is ${verdict.state}, not OPEN`,
            }
          case "issue_not_leaf":
            return {
              _tag: "invalid",
              failureCode: "issue_is_parent",
              failureMessage: `Issue #${issueNumber} has children and is no longer a Leaf Issue`,
            }
        }
      }

      const releaseWaitingForBlockers = Effect.fn(
        "WorkItemLifecycle.releaseWaitingForBlockers",
      )(function* (repositoryId: string) {
        // Creation order so free slots go to oldest held items first when
        // several become Implementable together.
        const heldRows = (yield* sql
          .unsafe(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
             FROM work_item
             WHERE repository_id = ?
               AND origin = 'issue'
               AND waiting_for_blockers = 1
               AND state NOT IN ('complete', 'failed', 'abandoned')
             ORDER BY created_at ASC, rowid ASC`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]

        if (heldRows.length === 0) {
          return 0
        }

        // One Issue-store snapshot per refresh release pass (not per held row).
        const issues = yield* db.listIssues(repositoryId, {
          includeBacklog: true,
        })
        let changed = 0

        for (const held of heldRows) {
          // Per-item isolation: one release failure must not abort the rest of
          // the repository pass (or skip post-reconcile Issue notification).
          // Matches syncNeedsHumanMergeHandoffs. Next refresh retries leftovers.
          const didChange = yield* Effect.gen(function* () {
            if (held.issue_number === null) {
              return false
            }
            const classification = classifyHeldIssue(issues, {
              issue_number: held.issue_number,
              issue_native_id: held.issue_native_id,
              issue_tracker: held.issue_tracker,
            })

            if (classification._tag === "still_blocked") {
              return false
            }

            const now = yield* Clock.currentTimeMillis

            if (classification._tag === "invalid") {
              const failedRows = (yield* sql
                .withTransaction(
                  applyLifecycleTransition(
                    held.id,
                    "failed",
                    sql
                      .unsafe(
                        `UPDATE work_item
                   SET state = 'failed',
                       state_ready_at = ?,
                       failure_code = ?,
                       failure_message = ?,
                       waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                       updated_at = ?
                   WHERE id = ?
                     AND waiting_for_blockers = 1
                     AND state NOT IN ('complete', 'failed', 'abandoned')
                   RETURNING id`,
                        [
                          now,
                          classification.failureCode,
                          classification.failureMessage,
                          now,
                          held.id,
                        ],
                      )
                      .pipe(
                        Effect.map(
                          (rows) => rows as readonly { readonly id: string }[],
                        ),
                      ),
                    (rows) => rows.length > 0,
                  ),
                )
                .pipe(Effect.mapError(toDatabaseError))) as readonly {
                readonly id: string
              }[]
              return Boolean(failedRows[0])
            }

            // Implementable: leave Waiting for blockers.
            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const current = yield* loadWorkItemRow(held.id)
                  if (
                    !current?.waiting_for_blockers ||
                    isTerminalWorkItemState(current.state)
                  ) {
                    return false
                  }

                  // Leave Waiting for blockers first so the row is
                  // eligible for Step Run enqueue. RETURNING
                  // gates concurrent abandon/reset that already left the hold.
                  const clearedRows = (yield* sql
                    .unsafe(
                      `UPDATE work_item
                       SET waiting_for_blockers = 0,
                           updated_at = ?
                       WHERE id = ?
                         AND waiting_for_blockers = 1
                         AND state NOT IN ('complete', 'failed', 'abandoned')
                       RETURNING id, state`,
                      [now, held.id],
                    )
                    .pipe(Effect.mapError(toDatabaseError))) as readonly {
                    readonly id: string
                    readonly state: WorkItemState
                  }[]
                  const cleared = clearedRows[0]
                  if (!cleared) {
                    return false
                  }

                  const activeRows = (yield* sql.unsafe(
                    `SELECT id FROM step_run
                     WHERE work_item_id = ?
                       AND status IN ('queued', 'running')
                     LIMIT 1`,
                    [held.id],
                  )) as readonly { readonly id: string }[]
                  if (!activeRows[0]) {
                    yield* enqueueStepRunForWorkItem(
                      held.id,
                      cleared.state as OperationalLifecycleStep,
                      now,
                    )
                  }
                  return true
                }),
              )
              .pipe(
                Effect.catch((error) => {
                  if (
                    error instanceof WorkItemLifecycleDatabaseError ||
                    error instanceof EnqueueError ||
                    error instanceof InvalidQueueNameError
                  ) {
                    return Effect.fail(error)
                  }
                  if (
                    typeof error === "object" &&
                    error !== null &&
                    "_tag" in error &&
                    (error as { _tag: string })._tag === "SqlError"
                  ) {
                    return Effect.fail(toDatabaseError(error as SqlError))
                  }
                  return Effect.fail(
                    new WorkItemLifecycleDatabaseError({
                      message: `Failed releasing Waiting for blockers Work Item: ${String(error)}`,
                      cause: error,
                    }),
                  )
                }),
              )
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Failed releasing Waiting for blockers Work Item; continuing pass",
                {
                  workItemId: held.id,
                  repositoryId,
                  error: String(error),
                },
              ).pipe(Effect.as(false)),
            ),
          )

          if (didChange) {
            changed += 1
            yield* notifyWorkItemsChanged(repositoryId)
          }
        }

        return changed
      })

      const repositoryCiGateIsClosed = (
        repositoryId: string,
      ): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT 1 AS closed
               FROM ci_gate_definition_observation
               WHERE repository_id = ?
                 AND failure_latched = 1
               LIMIT 1`,
              [repositoryId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly closed: number
          }[]
          return rows.length > 0
        })

      const loadActiveClosedCiFailureIncidentId = (
        repositoryId: string,
      ): Effect.Effect<string | null, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          if (!(yield* repositoryCiGateIsClosed(repositoryId))) {
            return null
          }
          const rows = (yield* sql
            .unsafe(
              `SELECT id
               FROM ci_failure_incident
               WHERE repository_id = ?
                 AND status = 'open'
               ORDER BY opened_at DESC, id DESC
               LIMIT 1`,
              [repositoryId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly id: string
          }[]
          return rows[0]?.id ?? null
        })

      const workItemHasActiveCiRepairAuthorization = (
        workItemId: string,
        repositoryId: string,
      ): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT 1 AS authorized
               FROM ci_repair_authorization a
               INNER JOIN ci_failure_incident i ON i.id = a.incident_id
               WHERE a.work_item_id = ?
                 AND a.repository_id = ?
                 AND i.status = 'open'
                 AND i.repository_id = a.repository_id
               LIMIT 1`,
              [workItemId, repositoryId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly authorized: number
          }[]
          return rows.length > 0
        })

      /**
       * A Closed Repository CI Gate holds only the merge of ordinary work.
       * Every earlier step, including conflict resolution, keeps running.
       */
      const shouldHoldMergeForCiRepair = (input: {
        readonly workItemId: string
        readonly repositoryId: string
        readonly state: string
      }): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          if (input.state !== "merge_pr") {
            return false
          }
          const originRows = (yield* sql
            .unsafe(`SELECT origin FROM work_item WHERE id = ? LIMIT 1`, [
              input.workItemId,
            ])
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly origin: string | null
          }[]
          const stored = originRows[0]
          if (stored !== undefined) {
            const origin = yield* storedOrigin(stored.origin)
            if (!workItemOriginPolicy(origin).heldForClosedCiGate) {
              return false
            }
          }
          if (!(yield* repositoryCiGateIsClosed(input.repositoryId))) {
            return false
          }
          return !(yield* workItemHasActiveCiRepairAuthorization(
            input.workItemId,
            input.repositoryId,
          ))
        })

      const insertCiRepairAuthorization = (input: {
        readonly workItemId: string
        readonly repositoryId: string
        readonly incidentId: string
        readonly sourceAction: "implement_ci_repair" | "authorize_as_ci_repair"
        readonly now: number
      }): Effect.Effect<void, WorkItemLifecycleDatabaseError> =>
        sql
          .unsafe(
            `INSERT INTO ci_repair_authorization (
               id, repository_id, work_item_id, incident_id,
               source_action, authorized_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(work_item_id, incident_id) DO NOTHING`,
            [
              makeCiRepairAuthorizationId(),
              input.repositoryId,
              input.workItemId,
              input.incidentId,
              input.sourceAction,
              input.now,
              input.now,
            ],
          )
          .pipe(Effect.mapError(toDatabaseError), Effect.asVoid)

      const ciRepairNotAvailable = (input: {
        readonly repositoryId: string
        readonly workItemId?: string
      }) =>
        new CiRepairNotAvailableError({
          repositoryId: input.repositoryId,
          ...(input.workItemId === undefined
            ? {}
            : { workItemId: input.workItemId }),
          message:
            "CI Gate Bypass is available only while a CI Failure Incident is active and Closed",
        })

      const cancelStepRunForCiRepairHold = (
        stepRun: {
          readonly id: string
          readonly queue_job_id: string | null
        },
        now: number,
      ): Effect.Effect<
        void,
        | WorkItemLifecycleDatabaseError
        | AcknowledgeError
        | JobNotFoundError
        | DatabaseError
      > =>
        Effect.gen(function* () {
          yield* sql
            .unsafe(
              `UPDATE step_run
               SET status = 'cancelled',
                   finished_at = COALESCE(finished_at, ?),
                   updated_at = ?
               WHERE id = ?
                 AND status IN ('queued', 'running')`,
              [now, now, stepRun.id],
            )
            .pipe(Effect.mapError(toDatabaseError))
          if (stepRun.queue_job_id !== null) {
            yield* queue
              .acknowledge(stepRun.queue_job_id)
              .pipe(Effect.catchTag("JobNotFoundError", () => Effect.void))
          }
        })

      const applyCiRepairMergeHold = (
        workItemId: string,
        now: number,
      ): Effect.Effect<
        boolean,
        WorkItemLifecycleDatabaseError | DatabaseError
      > =>
        Effect.gen(function* () {
          const updated = (yield* sql
            .unsafe(
              `UPDATE work_item
               SET waiting_for_ci_repair = 1,
                   updated_at = ?
               WHERE id = ?
                 AND state NOT IN ('complete', 'failed', 'abandoned')
               RETURNING id`,
              [now, workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly id: string
          }[]
          return Boolean(updated[0])
        })

      const releaseWaitingForCiRepair = Effect.fn(
        "WorkItemLifecycle.releaseWaitingForCiRepair",
      )(function* (repositoryId: string) {
        const heldRows = (yield* sql
          .unsafe(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
             FROM work_item
             WHERE repository_id = ?
               AND waiting_for_ci_repair = 1
               AND state NOT IN ('complete', 'failed', 'abandoned')
             ORDER BY created_at ASC, rowid ASC`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]

        if (heldRows.length === 0) {
          return 0
        }

        let changed = 0
        for (const held of heldRows) {
          const didChange = yield* Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const current = yield* loadWorkItemRow(held.id)
                  if (
                    current === null ||
                    !current.waiting_for_ci_repair ||
                    isTerminalWorkItemState(current.state)
                  ) {
                    return false
                  }

                  const clearedRows = (yield* sql
                    .unsafe(
                      `UPDATE work_item
                       SET waiting_for_ci_repair = 0,
                           updated_at = ?
                       WHERE id = ?
                         AND waiting_for_ci_repair = 1
                         AND state NOT IN ('complete', 'failed', 'abandoned')
                       RETURNING id, state, paused, created_at`,
                      [now, held.id],
                    )
                    .pipe(Effect.mapError(toDatabaseError))) as readonly {
                    readonly id: string
                    readonly state: WorkItemState
                    readonly paused: boolean | number
                    readonly created_at: number
                  }[]
                  const cleared = clearedRows[0]
                  if (!cleared) {
                    return false
                  }

                  if (cleared.paused) {
                    return true
                  }

                  if (
                    yield* resumeProviderRecoveryAfterCiHold({
                      sql,
                      queue,
                      workItemId: held.id,
                      now,
                    })
                  ) {
                    return true
                  }

                  const mayEnqueue = yield* mayEnqueueStep(held.id, now)
                  if (!mayEnqueue) {
                    return true
                  }

                  const pendingStep = cleared.state as OperationalLifecycleStep
                  const activeRows = (yield* sql.unsafe(
                    `SELECT id FROM step_run
                     WHERE work_item_id = ?
                       AND status IN ('queued', 'running')
                     LIMIT 1`,
                    [held.id],
                  )) as readonly { readonly id: string }[]
                  if (!activeRows[0]) {
                    yield* enqueueStepRunForWorkItem(held.id, pendingStep, now)
                    yield* consumeAutonomousRetryIfPending(
                      held.id,
                      pendingStep,
                      now,
                    )
                  }
                  return true
                }),
              )
              .pipe(
                Effect.catch((error) => {
                  if (
                    error instanceof WorkItemLifecycleDatabaseError ||
                    error instanceof EnqueueError ||
                    error instanceof InvalidQueueNameError
                  ) {
                    return Effect.fail(error)
                  }
                  if (
                    typeof error === "object" &&
                    error !== null &&
                    "_tag" in error &&
                    (error as { _tag: string })._tag === "SqlError"
                  ) {
                    return Effect.fail(toDatabaseError(error as SqlError))
                  }
                  return Effect.fail(
                    new WorkItemLifecycleDatabaseError({
                      message: `Failed releasing Waiting for CI Repair Work Item: ${String(error)}`,
                      cause: error,
                    }),
                  )
                }),
              )
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Failed releasing Waiting for CI Repair Work Item; continuing pass",
                {
                  workItemId: held.id,
                  repositoryId,
                  error: String(error),
                },
              ).pipe(Effect.as(false)),
            ),
          )

          if (didChange) {
            changed += 1
            yield* notifyWorkItemsChanged(repositoryId)
          }
        }

        return changed
      })

      /**
       * Upgrade path: an earlier version also held ordinary work before Merge
       * PR. Let that work continue even while its Repository CI Gate is Closed.
       */
      const releaseCiHoldsBeforeMerge = Effect.gen(function* () {
        const repositories = (yield* sql
          .unsafe(
            `SELECT DISTINCT repository_id FROM work_item
             WHERE waiting_for_ci_repair = 1
               AND state NOT IN ('merge_pr', 'complete', 'failed', 'abandoned')`,
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly repository_id: string
        }[]
        // A held merge in the same Repository is held again if still Closed.
        for (const { repository_id } of repositories) {
          yield* releaseWaitingForCiRepair(repository_id)
        }
      })

      const parkedAttentionEligibilityFromRow = (
        workItem: WorkItemRow,
        latest: {
          readonly status: string
        } | null,
        hasActiveStepRun: boolean,
        issues: readonly {
          readonly issueNumber: number
          readonly nativeId?: string
          readonly state: string
        }[],
      ): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const origin = yield* storedOrigin(workItem.origin)
          if (origin !== "issue" || workItem.issue_number === null) {
            return false
          }
          return shouldCompleteParkedAttentionWhenIssueNoLongerRelevant({
            state: workItem.state,
            paused: Boolean(workItem.paused),
            waitingForBlockers: Boolean(workItem.waiting_for_blockers),
            waitingForCiRepair: Boolean(workItem.waiting_for_ci_repair),
            pullRequestNumber: workItem.pull_request_number,
            failureCode: workItem.failure_code,
            latestStatus: latest?.status,
            hasActiveStepRun,
            issueNumber: workItem.issue_number,
            issueNativeId: workItem.issue_native_id,
            issues,
            origin,
          })
        })

      const loadLatestStepRunRow = (
        workItemId: string,
      ): Effect.Effect<StepRunRow | null, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT ${STEP_RUN_SELECT_COLUMNS}
               FROM step_run
               WHERE work_item_id = ?
               ORDER BY queued_at DESC, rowid DESC
               LIMIT 1`,
              [workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly StepRunRow[]
          return rows[0] ?? null
        })

      const loadHasActiveStepRun = (
        workItemId: string,
      ): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT id FROM step_run
               WHERE work_item_id = ?
                 AND status IN ('queued', 'running')
               LIMIT 1`,
              [workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly id: string
          }[]
          return rows[0] !== undefined
        })

      const advanceParkedAttentionWhenIssueNoLongerRelevant = Effect.fn(
        "WorkItemLifecycle.advanceParkedAttentionWhenIssueNoLongerRelevant",
      )(function* (workItemId: string) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        const issues = yield* db
          .listIssues(workItem.repository_id, { includeBacklog: true })
          .pipe(
            Effect.mapError(
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Failed reading Issue store: ${String(error)}`,
                  cause: error,
                }),
            ),
          )
        const latest = yield* loadLatestStepRunRow(workItemId)
        const hasActiveStepRun = yield* loadHasActiveStepRun(workItemId)
        if (
          !(yield* parkedAttentionEligibilityFromRow(
            workItem,
            latest,
            hasActiveStepRun,
            issues,
          ))
        ) {
          return yield* getWorkItem(workItemId)
        }

        const now = yield* Clock.currentTimeMillis

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const current = yield* loadWorkItemRow(workItemId)
              if (!current) {
                return yield* new WorkItemNotFoundError({ workItemId })
              }
              const currentLatest = yield* loadLatestStepRunRow(workItemId)
              const currentActive = yield* loadHasActiveStepRun(workItemId)
              const currentIssues = yield* db
                .listIssues(current.repository_id, { includeBacklog: true })
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new WorkItemLifecycleDatabaseError({
                        message: `Failed reading Issue store: ${String(error)}`,
                        cause: error,
                      }),
                  ),
                )
              if (
                !(yield* parkedAttentionEligibilityFromRow(
                  current,
                  currentLatest,
                  currentActive,
                  currentIssues,
                ))
              ) {
                return false
              }

              const updated = (yield* sql.unsafe(
                `UPDATE work_item
                 SET state = 'local_cleanup',
                     state_ready_at = ?,
                     paused = 0,
                     pause_before_step = NULL,
                     failure_code = NULL,
                     failure_message = NULL,
                     updated_at = ?
                 WHERE id = ?
                   AND state NOT IN ('complete', 'failed', 'abandoned', 'local_cleanup')
                   AND pull_request_number IS NULL
                 RETURNING id`,
                [now, now, workItemId],
              )) as readonly { readonly id: string }[]

              if (!updated[0]) {
                return false
              }

              const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
              if (!mayEnqueue) {
                return true
              }

              const stillActive = (yield* sql.unsafe(
                `SELECT id FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')
                 LIMIT 1`,
                [workItemId],
              )) as readonly { readonly id: string }[]
              if (stillActive[0]) {
                return true
              }

              yield* enqueueStepRunForWorkItem(workItemId, "local_cleanup", now)
              return true
            }).pipe((mutation) =>
              applyLifecycleTransition(
                workItemId,
                "local_cleanup",
                mutation,
                (applied) => applied === true,
              ),
            ),
          )
          .pipe(
            Effect.catch(
              (
                error,
              ): Effect.Effect<
                never,
                | WorkItemNotFoundError
                | WorkItemLifecycleDatabaseError
                | EnqueueError
                | InvalidQueueNameError
              > => {
                if (
                  error instanceof WorkItemNotFoundError ||
                  error instanceof WorkItemLifecycleDatabaseError ||
                  error instanceof EnqueueError ||
                  error instanceof InvalidQueueNameError
                ) {
                  return Effect.fail(error)
                }
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  (error as { _tag: string })._tag === "SqlError"
                ) {
                  return Effect.fail(toDatabaseError(error as SqlError))
                }
                return Effect.fail(
                  new WorkItemLifecycleDatabaseError({
                    message: `Failed to advance parked Attention Work Item after Issue left the store: ${String(error)}`,
                    cause: error,
                  }),
                )
              },
            ),
          )

        const advanced = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after Issue-gone cleanup advance: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* notifyWorkItemsChanged(advanced.repositoryId)
        return advanced
      })

      const completeParkedAttentionWhenIssueNoLongerRelevant = Effect.fn(
        "WorkItemLifecycle.completeParkedAttentionWhenIssueNoLongerRelevant",
      )(function* (repositoryId: string) {
        const workItems = yield* listWorkItemsForRepository(
          repositoryId,
          "unfinished",
        )
        const issues = yield* db.listIssues(repositoryId, {
          includeBacklog: true,
        })
        let advanced = 0

        for (const workItem of workItems) {
          if (!isIssueWorkItem(workItem)) {
            continue
          }
          const latest = workItem.stepRuns.at(-1)
          if (
            !shouldCompleteParkedAttentionWhenIssueNoLongerRelevant({
              state: workItem.state,
              paused: workItem.paused,
              waitingForBlockers: workItem.waitingForBlockers,
              waitingForCiRepair: workItem.waitingForCiRepair,
              pullRequestNumber: workItem.pullRequestNumber,
              failureCode: workItem.failureCode,
              latestStatus: latest?.status,
              hasActiveStepRun: workItem.stepRuns.some(
                (stepRun) =>
                  stepRun.status === "queued" || stepRun.status === "running",
              ),
              issueNumber: workItem.issueNumber,
              issueNativeId: workItem.issueSource.nativeId,
              origin: workItem.origin,
              issues,
            })
          ) {
            continue
          }

          const didAdvance =
            yield* advanceParkedAttentionWhenIssueNoLongerRelevant(
              workItem.id,
            ).pipe(
              Effect.map((updated) => updated.state === "local_cleanup"),
              Effect.catch((error) =>
                Effect.logWarning(
                  "Failed completing parked Attention after Issue left the store; continuing pass",
                  {
                    workItemId: workItem.id,
                    repositoryId,
                    error: String(error),
                  },
                ).pipe(Effect.as(false)),
              ),
            )
          if (didAdvance) {
            advanced += 1
          }
        }

        return advanced
      })

      const revalidateIssue = (
        repositoryId: string,
        issueNumber: number,
        nativeId: string | null,
        tracker: string | null,
      ): Effect.Effect<
        | { readonly ok: true }
        | {
            readonly ok: false
            readonly failureCode: string
            readonly failureMessage: string
          },
        RepositoryNotFoundError | DatabaseError
      > =>
        Effect.gen(function* () {
          const issues = yield* db.listIssues(repositoryId, {
            includeBacklog: true,
          })
          const issue = findStoredIssueForWorkItem(issues, {
            issue_number: issueNumber,
            issue_native_id: nativeId,
            issue_tracker: tracker,
          })
          const verdict = evaluateImplementableIssue(
            currentIssuePredicateInput(issue),
          )
          switch (verdict._tag) {
            case "match":
              return { ok: true as const }
            case "issue_missing":
              return {
                ok: false as const,
                failureCode: "issue_not_found",
                failureMessage: `Issue #${issueNumber} is no longer present in the Issue store`,
              }
            case "issue_not_open":
              return {
                ok: false as const,
                failureCode: "issue_not_open",
                failureMessage: `Issue #${issueNumber} is ${verdict.state}, not OPEN`,
              }
            case "issue_not_leaf":
              return {
                ok: false as const,
                failureCode: "issue_is_parent",
                failureMessage: `Issue #${issueNumber} has children and is no longer a Leaf Issue`,
              }
            case "issue_blocked":
              return {
                ok: false as const,
                failureCode: "issue_blocked",
                failureMessage: `Issue #${issueNumber} is blocked by ${verdict.blockerCount} Issue(s)`,
              }
          }
        })

      const mergeRevalidationCount = (
        workItemId: string,
      ): Effect.Effect<number, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT COUNT(*) AS count FROM step_run
               WHERE work_item_id = ?
                 AND step = 'merge_pr'
                 AND status = 'succeeded'
                 AND reason_code = ?`,
              [workItemId, STEP_RUN_REASON.mergeRevalidation],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly count: number
          }[]
          return Number(rows[0]?.count ?? 0)
        })

      /**
       * Live Repository waitForReadyForReviewChecks policy. Missing row → true.
       */
      const loadWaitForReadyForReviewChecks = (
        repositoryId: string,
      ): Effect.Effect<boolean, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT wait_for_ready_for_review_checks AS wait_for_ready
               FROM repository WHERE id = ?`,
              [repositoryId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly wait_for_ready: number | boolean | null
          }[]
          return decodeWaitForReadyForReviewChecks(rows[0]?.wait_for_ready)
        })

      /**
       * Live Repository Merge Policy. Missing row → off (human merge).
       */
      const loadRepositoryMergePolicy = (
        repositoryId: string,
      ): Effect.Effect<MergePolicy, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(`SELECT merge_policy FROM repository WHERE id = ?`, [
              repositoryId,
            ])
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly merge_policy: string | null
          }[]
          return decodeMergePolicy(rows[0]?.merge_policy)
        })

      const loadEffectiveMergePolicy = (
        workItem: WorkItemRow,
      ): Effect.Effect<MergePolicy, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const repositoryMergePolicy = yield* loadRepositoryMergePolicy(
            workItem.repository_id,
          )
          return resolveEffectiveMergePolicy({
            repositoryMergePolicy,
            workItemMergeMode: workItem.merge_mode,
            workItemAutoMergeOverride: workItem.auto_merge_override,
          })
        })

      /** The checkout was reported lost and has not been replaced since. */
      const isCheckoutReportedLost = (workItemId: string) =>
        sql
          .unsafe<{ id: string }>(
            `SELECT id FROM step_run
             WHERE work_item_id = ? AND status = 'failed' AND reason_code = ?
               AND rowid > COALESCE((
                 SELECT MAX(rowid) FROM step_run
                 WHERE work_item_id = ? AND step = 'create_worktree'
                   AND status = 'succeeded'
               ), 0)
             LIMIT 1`,
            [workItemId, STEP_RUN_REASON.remoteCheckoutLost, workItemId],
          )
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.map((rows) => rows.length > 0),
          )

      const runHandler = (
        step: OperationalLifecycleStep,
        context: LifecycleStepContext,
        workItem: WorkItemRow,
      ): Effect.Effect<
        {
          readonly worktreePath?: string | null
          readonly startingCommitOid?: string | null
          readonly completionSummary?: string | null
          readonly specValidationFindings?: string
          readonly specValidationInput?: string
          readonly holdForSpec?: "hierarchy"
          readonly publicationTitle?: string | null
          readonly publicationBody?: string | null
          readonly pauseBeforeStep?: OperationalLifecycleStep | null
          readonly sessionId?: string
          readonly pullRequestNumber?: number
          readonly handledCheckIds?: readonly string[]
          readonly refreshCheckStartAnchor?: boolean
          readonly checkStartLastObservedIsDraft?: number | null
          readonly stepRunReasonCode?: StepRunReasonCode
          readonly stepRunNote?: string
          readonly stepRunReasonDetail?: string
          readonly holdForCiRepair?: boolean
          readonly transition?: {
            readonly nextState:
              | OperationalLifecycleStep
              | "complete"
              | "needs_human"
            readonly delay?: Duration.Duration
            readonly reason?: string
            readonly failureCode?: string
          }
        },
        RunHandlerError
      > => {
        switch (step) {
          case "create_worktree":
            return steps.createWorktree(context).pipe(
              Effect.map((result) => ({
                worktreePath: result.worktreePath,
                startingCommitOid: result.startingCommitOid,
                ...(!context.remote
                  ? {}
                  : context.pullRequestNumber === undefined
                    ? // Written for work that a lost checkout may have taken.
                      {
                        completionSummary: null,
                        publicationTitle: null,
                        publicationBody: null,
                      }
                    : {
                        transition: {
                          nextState: "watch_pr_status_checks" as const,
                        },
                        stepRunReasonCode: STEP_RUN_REASON.remoteCheckoutLost,
                        stepRunNote:
                          "Replaced the lost remote checkout with one of the pull request's branch.",
                      }),
                ...(context.origin === "spec_validation"
                  ? {
                      transition: { nextState: "validate_spec" as const },
                      stepRunReasonCode: STEP_RUN_REASON.native,
                    }
                  : {}),
              })),
            )
          case "validate_spec":
            return Effect.gen(function* () {
              if (
                context.origin !== "spec_validation" ||
                steps.validateSpec === undefined
              ) {
                return yield* new LifecycleStepFailedError({
                  message:
                    "Validate Spec requires a Spec Validation Work Item and validator.",
                })
              }
              const input = yield* Schema.decodeUnknownEffect(
                SpecValidationInput,
              )(workItem.spec_validation_input).pipe(
                Effect.mapError(
                  (cause) =>
                    new LifecycleStepFailedError({
                      message:
                        "This Work Item does not have a readable Spec validation input.",
                      cause,
                    }),
                ),
              )
              const result = yield* steps.validateSpec(context, input)
              const persistedInput =
                "evidenceInput" in result
                  ? yield* Schema.encodeEffect(SpecValidationInput)(
                      result.evidenceInput,
                    ).pipe(
                      Effect.mapError(
                        (cause) =>
                          new LifecycleStepFailedError({
                            message:
                              "Could not save the Spec validation evidence input.",
                            cause,
                          }),
                      ),
                    )
                  : undefined
              switch (result.kind) {
                case "waiting":
                  return { holdForSpec: "hierarchy" as const }
                case "decision_needed":
                  return {
                    ...result,
                    ...(persistedInput === undefined
                      ? {}
                      : { specValidationInput: persistedInput }),
                    ...decisionNeededHandlerOutput({
                      request: result.request,
                      originatingStep: "validate_spec",
                      sessionId: result.sessionId,
                      ...("completionSummary" in result &&
                      typeof result.completionSummary === "string"
                        ? { findingsAtDecision: result.completionSummary }
                        : {}),
                      specWaiverOptions: result.specWaiverOptions,
                    }),
                  }
                case "recorded":
                  return {
                    sessionId: result.sessionId,
                    startingCommitOid: result.startingCommitOid,
                    completionSummary: result.completionSummary,
                    specValidationFindings: result.specValidationFindings,
                    ...(persistedInput === undefined
                      ? {}
                      : { specValidationInput: persistedInput }),
                    stepRunReasonCode: STEP_RUN_REASON.native,
                    ...(!("passing" in result)
                      ? {}
                      : {
                          transition: { nextState: "close_issue" as const },
                        }),
                  }
              }
            })
          case "install_dependencies":
            return steps.installDependencies(context).pipe(Effect.as({}))
          case "implement":
            return steps.implement(context).pipe(
              Effect.map((result) => {
                if (typeof result === "string") {
                  return { sessionId: result }
                }
                if (result._tag === "retry_pending") {
                  return {
                    ...(result.sessionId === null
                      ? {}
                      : { sessionId: result.sessionId }),
                    stepRunNote: result.note,
                    transition: {
                      nextState: "implement" as const,
                      delay: Duration.millis(result.delayMs),
                    },
                  }
                }
                return decisionNeededHandlerOutput({
                  request: result.request,
                  originatingStep: "implement",
                  sessionId: result.sessionId,
                })
              }),
            )
          case "assess_changes":
            return Effect.gen(function* () {
              const policy = workItemOriginPolicy(
                yield* storedOrigin(workItem.origin),
              )
              const result = yield* steps.assessChanges(context)
              if (result._tag === "decision_needed") {
                return decisionNeededHandlerOutput({
                  request: result.request,
                  originatingStep: "assess_changes",
                })
              }
              if (result._tag === "changes") {
                return {}
              }
              return {
                completionSummary: result.completionSummary,
                pauseBeforeStep: policy.pauseTargetAfterNoChange(
                  workItem.pause_before_step,
                ),
                transition: {
                  nextState: policy.noChangeNextState,
                },
              }
            })
          case "pre_commit":
            return steps.preCommit(context).pipe(
              Effect.map((result) =>
                result !== undefined &&
                typeof result === "object" &&
                result._tag === "decision_needed"
                  ? decisionNeededHandlerOutput({
                      request: result.request,
                      originatingStep: "pre_commit",
                    })
                  : {},
              ),
            )
          case "review":
            return steps.review(context).pipe(
              Effect.map((result) => {
                if (result._tag === "decision_needed") {
                  return decisionNeededHandlerOutput({
                    request: result.request,
                    originatingStep: "review",
                  })
                }
                if (result._tag === "deferred") {
                  return {
                    stepRunReasonCode: STEP_RUN_REASON.reviewDeferred,
                    stepRunNote: formatDeferredReviewSummary(
                      result.severity,
                      result.reason,
                    ),
                  }
                }
                if (result._tag === "cleared") {
                  return {
                    stepRunReasonCode: STEP_RUN_REASON.reviewCleared,
                    stepRunNote: result.reason,
                  }
                }
                if (result._tag === "accepted") {
                  return {
                    stepRunReasonCode: STEP_RUN_REASON.reviewAccepted,
                    stepRunNote: formatAcceptedReviewSummary(
                      result.reason,
                      result.deferred,
                    ),
                  }
                }
                if (result._tag === "needs_human") {
                  return {
                    transition: {
                      nextState: "needs_human" as const,
                      reason: result.reason,
                    },
                  }
                }
                return {}
              }),
            )
          case "commit":
            return Effect.gen(function* () {
              const policy = workItemOriginPolicy(
                yield* storedOrigin(workItem.origin),
              )
              const result = yield* steps.commit(context)
              if (result._tag === "decision_needed") {
                return decisionNeededHandlerOutput({
                  request: result.request,
                  originatingStep: "commit",
                })
              }
              if (result._tag === "no_changes") {
                return {
                  completionSummary: result.completionSummary,
                  pauseBeforeStep: policy.pauseTargetAfterNoChange(
                    workItem.pause_before_step,
                  ),
                  transition: {
                    nextState: policy.noChangeNextState,
                  },
                  stepRunReasonCode: STEP_RUN_REASON.native,
                }
              }
              return {
                publicationTitle: result.publicationTitle,
                publicationBody: result.publicationBody,
                stepRunReasonCode:
                  result.completion === "native"
                    ? STEP_RUN_REASON.native
                    : STEP_RUN_REASON.agentFallback,
                stepRunNote:
                  result.publicationCopySource === "harness_fallback"
                    ? "Harness publication-copy fallback"
                    : undefined,
              }
            })
          case "create_pr":
            return steps.createPr(context).pipe(
              Effect.map((result) => ({
                pullRequestNumber: result.pullRequestNumber,
                // Hard-persist copy used this step (includes HEAD seed).
                publicationTitle: result.publicationTitle,
                publicationBody: result.publicationBody,
                // Create PR opens a draft; persist so an external ready before
                // the first Watch poll still gets a ready-phase anchor.
                checkStartLastObservedIsDraft: 1,
                stepRunReasonCode:
                  result.completion === "native"
                    ? STEP_RUN_REASON.native
                    : STEP_RUN_REASON.agentFallback,
              })),
            )
          case "watch_pr_status_checks":
            return (
              context.pullRequestNumber === undefined
                ? Effect.void
                : pullRequestEvents.beforeRead({
                    workItemId: workItem.id,
                    repositoryId: workItem.repository_id,
                    pullRequestNumber: context.pullRequestNumber,
                  })
            ).pipe(
              Effect.andThen(steps.watchPrStatusChecks(context)),
              Effect.flatMap((status) =>
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis
                  const waitForReadyForReviewChecks =
                    yield* loadWaitForReadyForReviewChecks(
                      workItem.repository_id,
                    )
                  const effectivePolicy =
                    yield* loadEffectiveMergePolicy(workItem)
                  const rawHeadSha =
                    "headSha" in status ? (status.headSha ?? null) : null
                  const headSha =
                    typeof rawHeadSha === "string" && rawHeadSha.trim() !== ""
                      ? rawHeadSha
                      : null
                  const createdAt =
                    "createdAt" in status ? (status.createdAt ?? null) : null
                  const headPushedAt =
                    "headPushedAt" in status
                      ? (status.headPushedAt ?? null)
                      : null
                  const observedIsDraft =
                    "isDraft" in status ? (status.isDraft ?? null) : null
                  // Unknown draft status is neither draft nor ready; do not
                  // Mark Ready or Decide until GitHub reports a boolean.
                  const isDraft = observedIsDraft === true
                  const isReady = observedIsDraft === false
                  let observedHeadSha = workItem.check_start_observed_head_sha
                  let observedHeadAt = workItem.check_start_observed_head_at
                  const pushedMs = validInstantMs(headPushedAt)
                  if (headSha !== null) {
                    if (observedHeadSha !== headSha) {
                      observedHeadSha = headSha
                      // First-observation fallback only when GitHub omits a
                      // valid push time for this head.
                      observedHeadAt = pushedMs === null ? now : null
                    } else if (pushedMs !== null) {
                      // Authoritative push evidence supersedes any earlier
                      // observation fallback for the same head.
                      observedHeadAt = null
                    }
                  } else if (
                    observedHeadSha !== null &&
                    workItem.check_start_anchor_head_sha !== null &&
                    observedHeadSha !== workItem.check_start_anchor_head_sha
                  ) {
                    observedHeadSha = null
                    observedHeadAt = null
                  }

                  const lastChange = lastPrChangeMs({
                    createdAt,
                    headPushedAt,
                    observedHeadAt: pushedMs === null ? observedHeadAt : null,
                    nowMs: now,
                  })

                  let anchorAt = workItem.check_start_anchor_at
                  let anchorHeadSha = workItem.check_start_anchor_head_sha
                  const headChanged =
                    headSha !== null &&
                    anchorHeadSha !== null &&
                    headSha !== anchorHeadSha
                  if (headChanged) {
                    // Replacement head must not inherit the prior head's anchor.
                    anchorAt = lastChange
                    anchorHeadSha = headSha
                  } else if (anchorAt === null) {
                    anchorAt = lastChange
                    if (headSha !== null) {
                      anchorHeadSha = headSha
                    }
                  } else {
                    // Keep a conservative persisted anchor (e.g. migration
                    // backfill); only move it forward for newer Last PR Change.
                    if (lastChange > anchorAt) {
                      anchorAt = lastChange
                    }
                    if (headSha !== null && anchorHeadSha === null) {
                      anchorHeadSha = headSha
                    }
                  }

                  // External draft→ready is a Check-Start Anchor by default.
                  // When waitForReadyForReviewChecks is disabled, only a failed
                  // aggregate forces a Ready-Phase round (recovery may start);
                  // settled non-failing may Decide immediately, and pending
                  // continues without a new ready-phase anchor (matches Mark Ready).
                  const previouslyDraft =
                    workItem.check_start_last_observed_is_draft === 1
                  const knownDraftToReady =
                    previouslyDraft && !isDraft && observedIsDraft === false
                  const skipReadyPhaseStartupWait =
                    !waitForReadyForReviewChecks &&
                    knownDraftToReady &&
                    isSettledNonFailingPrStatus(status._tag)
                  const forceReadyPhaseAnchor =
                    knownDraftToReady &&
                    (waitForReadyForReviewChecks || status._tag === "failed")
                  if (forceReadyPhaseAnchor) {
                    if (anchorAt === null || now > anchorAt) {
                      anchorAt = now
                    }
                  }

                  const lastObservedIsDraft =
                    observedIsDraft === null
                      ? workItem.check_start_last_observed_is_draft
                      : observedIsDraft
                        ? 1
                        : 0

                  yield* sql
                    .unsafe(
                      `UPDATE work_item
                       SET check_start_anchor_at = ?,
                           check_start_anchor_head_sha = ?,
                           check_start_observed_head_sha = ?,
                           check_start_observed_head_at = ?,
                           check_start_last_observed_is_draft = ?,
                           updated_at = ?
                       WHERE id = ?`,
                      [
                        anchorAt,
                        anchorHeadSha,
                        observedHeadSha,
                        observedHeadAt,
                        lastObservedIsDraft,
                        now,
                        workItem.id,
                      ],
                    )
                    .pipe(Effect.mapError(toDatabaseError))

                  const deadlineMs = (anchorAt ?? now) + CHECK_START_DEADLINE_MS
                  const pastDeadline = now >= deadlineMs
                  // GitHub sends no event when it has worked out mergeability
                  // or draft status, so those keep the normal cadence.
                  const eventsCoverWait =
                    observedIsDraft !== null &&
                    !(
                      status._tag === "pending" &&
                      status.mergeabilityUnknown === true
                    ) &&
                    (yield* pullRequestEvents.isListening(workItem.id))
                  const requeueDelay = pollDelayUntilDeadline(
                    now,
                    deadlineMs,
                    eventsCoverWait
                      ? PULL_REQUEST_EVENTS_SAFETY_INTERVAL
                      : PR_STATUS_CHECKS_POLL_DELAY,
                  )

                  if (status._tag === "conflict") {
                    return {
                      handledCheckIds: status.retiredCheckIds,
                      transition: {
                        nextState: "resolve_pr_merge_conflict" as const,
                      },
                    }
                  }
                  if (status._tag === "handoff_needed") {
                    return {
                      transition: {
                        nextState: "investigate_pr_status_checks" as const,
                      },
                    }
                  }
                  if (status._tag === "closed") {
                    return {
                      transition: {
                        nextState: "needs_human" as const,
                        reason:
                          "The pull request was closed before its status checks succeeded",
                      },
                    }
                  }
                  // Actual pending executions and unknown mergeability keep polling.
                  if (status._tag === "pending") {
                    return {
                      transition: {
                        nextState: "watch_pr_status_checks" as const,
                        delay: requeueDelay,
                      },
                    }
                  }
                  if (status._tag === "failed") {
                    // Known draft or ready: poll until the deadline, then fail
                    // retryably. Unknown draft status keeps polling.
                    if ((isDraft || isReady) && pastDeadline) {
                      return yield* new PrStatusChecksUnresolvedError({
                        message:
                          "Manual fixing may be required. Status checks remained failed without a new check execution to investigate. Please fix or rerun the checks on the pull request, then click Retry checks.",
                      })
                    }
                    return {
                      transition: {
                        nextState: "watch_pr_status_checks" as const,
                        delay: requeueDelay,
                      },
                    }
                  }
                  // Settled: no_checks, expected, and all-terminal success.
                  if (
                    status._tag === "no_checks" ||
                    status._tag === "expected" ||
                    status._tag === "succeeded"
                  ) {
                    // Green draft advances immediately. Check-less / EXPECTED
                    // drafts poll until the deadline, then mark ready (no-CI).
                    if (isDraft) {
                      if (status._tag !== "succeeded" && !pastDeadline) {
                        return {
                          transition: {
                            nextState: "watch_pr_status_checks" as const,
                            delay: requeueDelay,
                          },
                        }
                      }
                      return {
                        transition: {
                          nextState: "mark_pr_ready_for_review" as const,
                        },
                      }
                    }
                    // Unknown draft status: keep polling until GitHub reports it.
                    if (!isReady) {
                      return {
                        transition: {
                          nextState: "watch_pr_status_checks" as const,
                          delay: requeueDelay,
                        },
                      }
                    }
                    // Known draft→ready with opt-out: reuse settled draft evidence.
                    if (skipReadyPhaseStartupWait) {
                      if (
                        shouldHandOffMissingSuccessfulChecks({
                          effectivePolicy,
                          statusTag: status._tag,
                        })
                      ) {
                        return missingSuccessfulChecksHandoff(status._tag)
                      }
                      if (
                        isAlwaysNoChecksCarveOut(
                          effectivePolicy,
                          status._tag,
                        ) &&
                        !pastDeadline
                      ) {
                        return {
                          transition: {
                            nextState: "watch_pr_status_checks" as const,
                            delay: requeueDelay,
                          },
                        }
                      }
                      return {
                        transition: {
                          nextState:
                            nextStateAfterReadyForMerge(effectivePolicy),
                        },
                      }
                    }
                    // Ready phase waits for the Check-Start Deadline, then Decide
                    // (or Merge PR when effective Merge Policy is Always).
                    if (!pastDeadline) {
                      return {
                        transition: {
                          nextState: "watch_pr_status_checks" as const,
                          delay: requeueDelay,
                        },
                      }
                    }
                    if (
                      shouldHandOffMissingSuccessfulChecks({
                        effectivePolicy,
                        statusTag: status._tag,
                      })
                    ) {
                      return missingSuccessfulChecksHandoff(status._tag)
                    }
                    return {
                      transition: {
                        nextState: nextStateAfterReadyForMerge(effectivePolicy),
                      },
                    }
                  }
                  return {
                    transition: {
                      nextState: isReady
                        ? nextStateAfterReadyForMerge(effectivePolicy)
                        : ("watch_pr_status_checks" as const),
                    },
                  }
                }),
              ),
            )
          case "resolve_pr_merge_conflict":
            return steps.resolvePrMergeConflict(context).pipe(
              Effect.map((result) => ({
                transition:
                  result._tag === "processed"
                    ? {
                        nextState: "watch_pr_status_checks" as const,
                        delay: PR_STATUS_CHECKS_POLL_DELAY,
                      }
                    : {
                        nextState: "needs_human" as const,
                        reason: result.reason,
                      },
              })),
            )
          case "investigate_pr_status_checks":
            return steps.investigatePrStatusChecks(context).pipe(
              Effect.map((result) => {
                if (result._tag === "checks_triggered") {
                  return {
                    handledCheckIds: result.handledCheckIds,
                    // Do not overwrite an anchor already recorded at the
                    // trigger event (authorized review rerun API success).
                    refreshCheckStartAnchor: !result.checkStartAnchorRecorded,
                    transition: {
                      nextState: "watch_pr_status_checks" as const,
                      delay: PR_STATUS_CHECKS_POLL_DELAY,
                    },
                  }
                }
                if (result._tag === "processed") {
                  return {
                    handledCheckIds: result.handledCheckIds,
                    stepRunReasonCode: result.reasonCode,
                    stepRunNote: result.reasonNote,
                    transition: {
                      nextState: "watch_pr_status_checks" as const,
                    },
                  }
                }
                return {
                  handledCheckIds: result.handledCheckIds,
                  transition: {
                    nextState: "needs_human" as const,
                    reason: result.reason,
                  },
                }
              }),
            )
          case "mark_pr_ready_for_review":
            return steps.markPrReadyForReview(context).pipe(
              Effect.flatMap((markReadyResult) =>
                Effect.gen(function* () {
                  const waitForReadyForReviewChecks =
                    yield* loadWaitForReadyForReviewChecks(
                      workItem.repository_id,
                    )
                  const effectivePolicy =
                    yield* loadEffectiveMergePolicy(workItem)

                  if (waitForReadyForReviewChecks) {
                    return {
                      // Fresh ready-phase Check-Start Anchor; return to Watch so
                      // ready_for_review workflows get the full catch-up window.
                      refreshCheckStartAnchor: true,
                      checkStartLastObservedIsDraft: 0 as const,
                      transition: {
                        nextState: "watch_pr_status_checks" as const,
                      },
                    }
                  }

                  // Setting disabled: re-observe after ready. Only skip the
                  // Ready-Phase round when checks are settled and non-failing.
                  const status = yield* steps.watchPrStatusChecks(context)
                  if (status._tag === "conflict") {
                    return {
                      handledCheckIds: status.retiredCheckIds,
                      checkStartLastObservedIsDraft: 0 as const,
                      transition: {
                        nextState: "resolve_pr_merge_conflict" as const,
                      },
                    }
                  }
                  if (status._tag === "handoff_needed") {
                    return {
                      checkStartLastObservedIsDraft: 0 as const,
                      transition: {
                        nextState: "investigate_pr_status_checks" as const,
                      },
                    }
                  }
                  if (status._tag === "closed") {
                    return {
                      checkStartLastObservedIsDraft: 0 as const,
                      transition: {
                        nextState: "needs_human" as const,
                        reason:
                          "The pull request was closed before its status checks succeeded",
                      },
                    }
                  }
                  if (isSettledNonFailingPrStatus(status._tag)) {
                    if (
                      shouldHandOffMissingSuccessfulChecks({
                        effectivePolicy,
                        statusTag: status._tag,
                      })
                    ) {
                      return {
                        checkStartLastObservedIsDraft: 0 as const,
                        ...missingSuccessfulChecksHandoff(status._tag),
                      }
                    }
                    if (
                      isAlwaysNoChecksCarveOut(effectivePolicy, status._tag)
                    ) {
                      // Preserve the original Check-Start Deadline; Watch
                      // applies the Always + no_checks carve-out when due.
                      return {
                        checkStartLastObservedIsDraft: 0 as const,
                        transition: {
                          nextState: "watch_pr_status_checks" as const,
                        },
                      }
                    }
                    return {
                      checkStartLastObservedIsDraft: 0 as const,
                      transition: {
                        nextState: nextStateAfterReadyForMerge(effectivePolicy),
                      },
                    }
                  }
                  // Failed aggregate forces a Ready-Phase round so recovery may
                  // start. Pending is not short-cut to Decide and continues
                  // watching without a new ready-phase anchor.
                  return {
                    refreshCheckStartAnchor: status._tag === "failed",
                    checkStartLastObservedIsDraft: 0 as const,
                    transition: {
                      nextState: "watch_pr_status_checks" as const,
                    },
                  }
                }).pipe(
                  Effect.map((branch) => {
                    const withReasonCode = branch as typeof branch & {
                      readonly stepRunReasonCode?: StepRunReasonCode
                    }
                    // Only the branches that return to Watch PR Status Checks
                    // are declared in the ontology under both a native and an
                    // agent-fallback reason for this exact (fromStep, toStep)
                    // pair (`MarkReadyWaitTransition` /
                    // `MarkReadyAgentFallbackTransition` /
                    // `MarkReadyContinueWatchingTransition`). Every other
                    // branch (merge conflict, Status Check Handoff, closed,
                    // settled ready-for-merge) already carries its own
                    // ontology-declared reason — or, for
                    // `missingSuccessfulChecksHandoff`, its own explicit
                    // `stepRunReasonCode` — that must not be overwritten by
                    // how the native mark-ready mutation itself completed.
                    if (
                      withReasonCode.stepRunReasonCode !== undefined ||
                      withReasonCode.transition?.nextState !==
                        "watch_pr_status_checks"
                    ) {
                      return withReasonCode
                    }
                    return {
                      ...withReasonCode,
                      stepRunReasonCode:
                        markReadyResult.completion === "native"
                          ? STEP_RUN_REASON.native
                          : STEP_RUN_REASON.agentFallback,
                    }
                  }),
                ),
              ),
            )
          case "decide_pr_merge":
            // Defensive: effective Always should never enter this step; if it
            // does, skip the agent risk decision and advance to Merge PR.
            return Effect.gen(function* () {
              const effectivePolicy = yield* loadEffectiveMergePolicy(workItem)
              if (effectivePolicy === "always") {
                return {
                  transition: { nextState: "merge_pr" as const },
                }
              }
              const result = yield* steps.decidePrMerge(context)
              if (result._tag === "clanker_merge") {
                return {}
              }
              return {
                stepRunNote: result.reason,
                transition: {
                  nextState: "needs_human" as const,
                  reason: result.reason,
                },
              }
            })
          case "merge_pr":
            return Effect.gen(function* () {
              if (
                yield* shouldHoldMergeForCiRepair({
                  workItemId: workItem.id,
                  repositoryId: workItem.repository_id,
                  state: workItem.state,
                })
              ) {
                return { holdForCiRepair: true as const }
              }
              const result = yield* steps.mergePr(context)
              if (result._tag === "merged") {
                if (
                  nextStateAfterConfirmedMerge({
                    origin: context.origin,
                    issueSource: context.issueSource,
                  }) === "close_issue"
                ) {
                  return {
                    completionSummary: linearMergeCompletionSummary(
                      context.completionSummary,
                    ),
                    transition: {
                      nextState: "close_issue" as const,
                    },
                  }
                }
                return {}
              }
              if (result._tag === "needs_human") {
                if (result.reason === "missing_successful_checks") {
                  return {
                    stepRunReasonCode: STEP_RUN_REASON.missingSuccessfulChecks,
                    transition: {
                      nextState: "needs_human" as const,
                      reason: MISSING_SUCCESSFUL_CHECKS_REASON,
                    },
                  }
                }
                return {
                  transition: {
                    nextState: "needs_human" as const,
                    reason: result.message,
                  },
                }
              }
              const priorOutcomes = yield* mergeRevalidationCount(workItem.id)
              const outcomeNumber = priorOutcomes + 1
              return {
                stepRunReasonCode: STEP_RUN_REASON.mergeRevalidation,
                stepRunNote: result.message,
                transition:
                  outcomeNumber <= 3
                    ? {
                        nextState: "watch_pr_status_checks" as const,
                      }
                    : {
                        nextState: "needs_human" as const,
                        reason:
                          "Merge revalidation requires human intervention after four changed merge attempts",
                      },
              }
            })
          case "close_issue":
            if (context.origin === "spec_validation") {
              return Effect.gen(function* () {
                const specInput = yield* Schema.decodeUnknownEffect(
                  SpecValidationInput,
                )(workItem.spec_validation_input).pipe(
                  Effect.mapError(
                    (cause) =>
                      new LifecycleStepFailedError({
                        message:
                          "Could not read the passing Spec hierarchy for close-out.",
                        cause,
                      }),
                  ),
                )
                const result = yield* closePassingSpec(context, specInput).pipe(
                  Effect.provideService(DbService, db),
                  Effect.provideService(GitHubService, github),
                  Effect.provideService(LinearService, linear),
                )
                switch (result) {
                  case "waiting":
                    return { holdForSpec: "hierarchy" as const }
                  case "stale":
                    return {
                      stepRunReasonCode: STEP_RUN_REASON.native,
                      stepRunNote:
                        "The Spec hierarchy changed after validation; the verdict must be revalidated.",
                      transition: { nextState: "validate_spec" as const },
                    }
                  case "closed":
                    return {
                      stepRunReasonCode: STEP_RUN_REASON.native,
                      transition: { nextState: "complete" as const },
                    }
                  case "reopened":
                    return {
                      stepRunReasonCode: STEP_RUN_REASON.native,
                      stepRunNote:
                        "The parent Spec was reopened; its previous verdict cannot close the new opening.",
                      transition: { nextState: "complete" as const },
                    }
                }
              })
            }
            return steps.closeIssue(context).pipe(Effect.as({}))
          case "local_cleanup":
            return steps.localCleanup(context).pipe(
              Effect.as({
                worktreePath: null,
                stepRunReasonCode: STEP_RUN_REASON.native,
              }),
            )
        }
      }

      const catchTransactionError = <A>(
        error: unknown,
      ): Effect.Effect<A, RunStepError> => {
        if (error instanceof WorkItemLifecycleDatabaseError) {
          return Effect.fail(error)
        }
        if (error instanceof EnqueueError) {
          return Effect.fail(error)
        }
        if (error instanceof InvalidQueueNameError) {
          return Effect.fail(error)
        }
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          (error as { _tag: string })._tag === "SqlError"
        ) {
          return Effect.fail(toDatabaseError(error as SqlError))
        }
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          ((error as { _tag: string })._tag === "AcknowledgeError" ||
            (error as { _tag: string })._tag === "JobNotFoundError")
        ) {
          return Effect.fail(error as AcknowledgeError | JobNotFoundError)
        }
        if (error instanceof LinearRequestError) {
          return Effect.fail(error)
        }
        if (error instanceof LinearNotConfiguredError) {
          return Effect.fail(error)
        }
        return Effect.fail(
          new WorkItemLifecycleDatabaseError({
            message: `Unexpected transaction failure: ${String(error)}`,
            cause: error,
          }),
        )
      }

      /**
       * When Issue revalidation fails only with issue_not_open / issue_not_found
       * and a Work Item PR is owned, inspect PR lifecycle to decide stop shape.
       * Lookup failures fail closed to a visible open-PR pause (never silent park).
       */
      const inspectOwnedPrLifecycleStatus = (
        row: WorkItemRow,
      ): Effect.Effect<
        PullRequestLifecycleStatus | null,
        GitHubThrottledError | WorkItemLifecycleDatabaseError
      > =>
        Effect.gen(function* () {
          const repositories = yield* db.listRepositories
          const repository = repositories.find(
            (candidate) => candidate.id === row.repository_id,
          )
          if (repository === undefined) {
            return null
          }
          const headRefName = workItemBranchName({
            projectPath: repository.projectPath,
            issueNumber: row.issue_number,
            workItemId: row.id,
            origin: yield* storedOrigin(row.origin),
          })
          return yield* resolveForgeObservation(repository.forge, {
            github,
            gitlab,
            azureDevOps,
          }).getPullRequestLifecycleStatus(
            repository,
            headRefName,
            row.pull_request_number ?? undefined,
          )
        }).pipe(
          Effect.catch((error) =>
            isGitHubThrottledError(error)
              ? Effect.fail(error)
              : Effect.logWarning(
                  "Owned-PR lifecycle lookup failed after Issue revalidation; failing closed to pause",
                  {
                    workItemId: row.id,
                    error: String(error),
                  },
                ).pipe(Effect.as(null)),
          ),
        )

      type OwnedPrIssueStop =
        | {
            readonly _tag: "merged"
            readonly observedNumber: number | undefined
            readonly reasonCode: StepRunReasonCode
            readonly reasonMessage: string
          }
        | {
            readonly _tag: "pause"
            readonly reasonCode: StepRunReasonCode
            readonly reasonMessage: string
          }

      const resolveOwnedPrIssueStop = (
        row: WorkItemRow,
        pullRequestNumber: number,
      ): Effect.Effect<
        OwnedPrIssueStop,
        GitHubThrottledError | WorkItemLifecycleDatabaseError
      > =>
        Effect.gen(function* () {
          const issueNumber = row.issue_number
          if (issueNumber === null) {
            return {
              _tag: "pause" as const,
              reasonCode: STEP_RUN_REASON.issueClosedWhilePrOpen,
              reasonMessage:
                "This Work Item has no Issue, so a closed or missing Issue cannot be confirmed",
            }
          }
          const status = yield* inspectOwnedPrLifecycleStatus(row)
          if (
            status?._tag === "merged" &&
            (status.number === undefined || status.number === pullRequestNumber)
          ) {
            return {
              _tag: "merged" as const,
              observedNumber: status.number,
              reasonCode: STEP_RUN_REASON.prMerged,
              reasonMessage: formatIssueClosedPrMergedMessage(
                issueNumber,
                pullRequestNumber,
              ),
            }
          }
          if (status !== null && status._tag === "closed") {
            return {
              _tag: "pause" as const,
              reasonCode: STEP_RUN_REASON.issueClosedPrClosedUnmerged,
              reasonMessage: formatIssueClosedPrClosedUnmergedMessage(
                issueNumber,
                pullRequestNumber,
              ),
            }
          }
          if (status !== null && status._tag === "open") {
            return {
              _tag: "pause" as const,
              reasonCode: STEP_RUN_REASON.issueClosedWhilePrOpen,
              reasonMessage: formatIssueClosedWhilePrOpenMessage(
                issueNumber,
                pullRequestNumber,
              ),
            }
          }
          // not_found or lookup failed → pause (fail closed, never silent park)
          return {
            _tag: "pause" as const,
            reasonCode: STEP_RUN_REASON.issueClosedWhilePrOpen,
            reasonMessage: formatIssueClosedPrStatusIndeterminateMessage(
              issueNumber,
              pullRequestNumber,
            ),
          }
        })

      const specDecisionPublications = new Set<string>()
      const publishPendingSpecDecisions = (workItemId: string) =>
        Effect.suspend(() => {
          if (specDecisionPublications.has(workItemId)) return Effect.void
          specDecisionPublications.add(workItemId)
          return Effect.gen(function* () {
            // The decision run, not the current Work Item state, owns the
            // pending comment. Resume may advance before the tracker recovers.
            const pending = yield* sql.unsafe<{
              repository_id: string
              spec_validation_input: string
              findings_at_decision: string | null
              step_run_id: string
              request: string
            }>(
              `SELECT w.repository_id, w.spec_validation_input,
                      json_extract(s.reason_detail, '$.findingsAtDecision') AS findings_at_decision,
                      s.id AS step_run_id, s.reason_message AS request
                 FROM work_item w JOIN step_run s ON s.work_item_id = w.id
                 WHERE w.id = ? AND w.origin = 'spec_validation'
                   AND s.step = 'validate_spec' AND s.status = 'succeeded'
                   AND s.reason_code = ? AND s.reason_message IS NOT NULL
                   AND json_extract(s.reason_detail, '$.parentCommentPublished') IS NULL
                 ORDER BY s.queued_at, s.rowid`,
              [workItemId, STEP_RUN_REASON.decisionNeeded],
            )
            const first = pending[0]
            if (first === undefined) return
            const { spec } = yield* Schema.decodeUnknownEffect(
              SpecValidationInput,
            )(first.spec_validation_input)
            for (const decision of pending) {
              const published = yield* notifySpecValidationDecision({
                repositoryId: decision.repository_id,
                spec,
                workItemId,
                stepRunId: decision.step_run_id,
                request: decision.request,
                ...(decision.findings_at_decision === null
                  ? {}
                  : { findings: decision.findings_at_decision }),
              }).pipe(
                Effect.provideService(DbService, db),
                Effect.provideService(GitHubService, github),
                Effect.provideService(LinearService, linear),
              )
              if (!published) return
              yield* sql.unsafe(
                `UPDATE step_run
                  SET reason_detail = json_set(reason_detail, '$.parentCommentPublished', 1)
                WHERE id = ?`,
                [decision.step_run_id],
              )
            }
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Could not publish Spec validation decision on the parent",
                {
                  workItemId,
                  error,
                },
              ),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                specDecisionPublications.delete(workItemId)
              }),
            ),
          )
        })

      const completeSuccessfulStep = (input: {
        readonly stepRun: StepRunRow
        readonly workItem: WorkItemRow
        readonly stopToConsume: string | null
        readonly ciRepairRetry:
          | Parameters<
              NonNullable<LifecycleStepContext["stageCiRepairRetry"]>
            >[0]
          | undefined
        readonly output: {
          readonly worktreePath?: string | null
          readonly startingCommitOid?: string | null
          readonly completionSummary?: string | null
          readonly specValidationFindings?: string
          readonly specValidationInput?: string
          readonly publicationTitle?: string | null
          readonly publicationBody?: string | null
          readonly pauseBeforeStep?: OperationalLifecycleStep | null
          readonly sessionId?: string
          readonly pullRequestNumber?: number
          readonly handledCheckIds?: readonly string[]
          readonly refreshCheckStartAnchor?: boolean
          readonly checkStartLastObservedIsDraft?: number | null
          readonly stepRunReasonCode?: StepRunReasonCode
          readonly stepRunNote?: string
          readonly stepRunReasonDetail?: string
          readonly holdForCiRepair?: boolean
          readonly transition?: {
            readonly nextState:
              | OperationalLifecycleStep
              | "complete"
              | "needs_human"
            readonly delay?: Duration.Duration
            readonly reason?: string
            readonly failureCode?: string
          }
        }
        readonly revalidation:
          | { readonly ok: true }
          | {
              readonly ok: false
              readonly failureCode: string
              readonly failureMessage: string
            }
      }): Effect.Effect<WorkItemRecord, RunStepError | GitHubThrottledError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const { stepRun, workItem, output, revalidation } = input
          const transition = output.transition
          const worktreePath =
            output.worktreePath === undefined
              ? workItem.worktree_path
              : output.worktreePath
          const startingCommitOid =
            output.startingCommitOid === undefined
              ? workItem.starting_commit_oid
              : output.startingCommitOid
          const completionSummary =
            output.completionSummary === undefined
              ? workItem.completion_summary
              : output.completionSummary
          const publicationTitle =
            output.publicationTitle === undefined
              ? workItem.publication_title
              : output.publicationTitle
          const publicationBody =
            output.publicationBody === undefined
              ? workItem.publication_body
              : output.publicationBody
          const sessionId = output.sessionId ?? workItem.session_id
          const pullRequestNumber =
            output.pullRequestNumber ?? workItem.pull_request_number

          // A merged Work Item PR often closes the Issue. Do not Failed the Work
          // Item for issue_not_open / issue_not_found when a PR is already owned;
          // branch on PR lifecycle (open → Pause, merged → cleanup, closed → Pause).
          const deferIssueRevalidationForOwnedPr =
            !revalidation.ok &&
            pullRequestNumber !== null &&
            (revalidation.failureCode === "issue_not_found" ||
              revalidation.failureCode === "issue_not_open")
          const ownedPrIssueStop = deferIssueRevalidationForOwnedPr
            ? yield* resolveOwnedPrIssueStop(workItem, pullRequestNumber)
            : null
          const nextStep =
            transition?.nextState ?? nextOperationalStep(stepRun.step)
          // Assess Changes or late Commit NO_CHANGES intentionally routes to
          // Close Issue, which accepts already-closed Issues. When the agent
          // closed the Issue during Implement (tracker/decision work), post-step
          // revalidation sees issue_not_open — allow that transition only;
          // missing/blocked/parent still fail terminally.
          const allowClosedIssueForNoChangeClose =
            !revalidation.ok &&
            revalidation.failureCode === "issue_not_open" &&
            (stepRun.step === "assess_changes" || stepRun.step === "commit") &&
            transition?.nextState === "close_issue"
          const revalidationBlocksProgress =
            !revalidation.ok && !allowClosedIssueForNoChangeClose
          const stepRunReasonCode =
            ownedPrIssueStop?.reasonCode ?? output.stepRunReasonCode ?? null
          const stepRunReasonMessage =
            ownedPrIssueStop?.reasonMessage ?? output.stepRunNote ?? null
          const mergeNextState = yield* confirmedMergeNextState(workItem)
          const appliedNextState =
            ownedPrIssueStop?._tag === "merged"
              ? mergeNextState
              : ownedPrIssueStop?._tag === "pause"
                ? null
                : revalidationBlocksProgress
                  ? ("failed" as const)
                  : nextStep
          const parkingNeedsHuman = appliedNextState === "needs_human"
          const attentionReason = parkingNeedsHuman
            ? (transition?.reason ??
              `${agentBackendLabel(workItem.agent_backend)} requested human intervention`)
            : null
          if (attentionReason !== null && stepRun.step !== "validate_spec") {
            const attentionOrigin = yield* storedOrigin(workItem.origin)
            yield* notifyLinearHumanAttention({
              issueSource: storedIssueSource(workItem, attentionOrigin),
              workItemId: workItem.id,
              reason: attentionReason,
            }).pipe(Effect.provideService(LinearService, linear))
          }

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                if (input.stopToConsume !== null) {
                  yield* replaceImplementStop(
                    workItem.id,
                    stepRun.id,
                    input.stopToConsume,
                    null,
                  )
                }
                if (input.ciRepairRetry !== undefined) {
                  yield* requestCiRepairRetry(
                    workItem.id,
                    input.ciRepairRetry.sessionId,
                    input.ciRepairRetry,
                  ).pipe(
                    Effect.provideService(SqlClient.SqlClient, sql),
                    Effect.mapError(
                      (cause) =>
                        new WorkItemLifecycleDatabaseError({
                          message:
                            "Could not record the CI Repair retry with the Implement outcome.",
                          cause,
                        }),
                    ),
                  )
                }
                yield* sql.unsafe(
                  `UPDATE step_run
                 SET status = 'succeeded',
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = ?,
                     reason_detail = COALESCE(?, reason_detail),
                     updated_at = ?
                  WHERE id = ? AND status = 'running'`,
                  [
                    now,
                    stepRunReasonCode,
                    stepRunReasonMessage,
                    output.stepRunReasonDetail ?? null,
                    now,
                    stepRun.id,
                  ],
                )

                // Clear only on success so failed or deferred attempts retain the
                // answer. Preparing a checkout does not use it.
                if (
                  workItem.resume_answer !== null &&
                  stepRun.step !== "create_worktree" &&
                  stepRun.step !== "install_dependencies"
                ) {
                  yield* sql.unsafe(
                    "UPDATE work_item SET resume_answer = NULL WHERE id = ?",
                    [workItem.id],
                  )
                }

                yield* closeOpenProviderRecovery(
                  sql,
                  workItem.id,
                  now,
                  appliedNextState === "needs_human" ||
                    appliedNextState === "failed"
                    ? "cancelled"
                    : "recovered",
                  queue,
                )

                if (output.specValidationFindings !== undefined) {
                  yield* sql.unsafe(
                    `UPDATE work_item SET spec_validation_findings = ?,
                       spec_validation_input = COALESCE(?, spec_validation_input) WHERE id = ?`,
                    [
                      output.specValidationFindings,
                      output.specValidationInput ?? null,
                      workItem.id,
                    ],
                  )
                }
                for (const checkId of output.handledCheckIds ?? []) {
                  yield* sql.unsafe(
                    `UPDATE pr_status_check
                       SET handled_at = ?, handled_by_step_run_id = ?, updated_at = ?
                       WHERE id = ? AND work_item_id = ? AND handled_at IS NULL`,
                    [now, stepRun.id, now, checkId, workItem.id],
                  )
                }

                if (
                  output.refreshCheckStartAnchor === true ||
                  output.checkStartLastObservedIsDraft !== undefined
                ) {
                  // Clearing the head binding with a fresh anchor prevents a
                  // later head change from replacing the ready-phase instant
                  // with an older Last PR Change timestamp.
                  yield* sql.unsafe(
                    `UPDATE work_item
                     SET check_start_anchor_at = CASE
                           WHEN ? = 1 THEN ?
                           ELSE check_start_anchor_at
                         END,
                         check_start_anchor_head_sha = CASE
                           WHEN ? = 1 THEN NULL
                           ELSE check_start_anchor_head_sha
                         END,
                         check_start_last_observed_is_draft = CASE
                           WHEN ? = 1 THEN ?
                           ELSE check_start_last_observed_is_draft
                         END,
                         updated_at = ?
                     WHERE id = ?`,
                    [
                      output.refreshCheckStartAnchor === true ? 1 : 0,
                      now,
                      output.refreshCheckStartAnchor === true ? 1 : 0,
                      output.checkStartLastObservedIsDraft !== undefined
                        ? 1
                        : 0,
                      output.checkStartLastObservedIsDraft ?? null,
                      now,
                      workItem.id,
                    ],
                  )
                }

                if (ownedPrIssueStop?._tag === "merged") {
                  // Confirmed merge at revalidation seam: same destination as
                  // Refresh / continueAfterHumanPrOutcome (Close Issue for
                  // Linear, otherwise local cleanup).
                  const mergeSummary =
                    mergeNextState === "close_issue"
                      ? linearMergeCompletionSummary(completionSummary)
                      : completionSummary
                  yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                       paused = 0,
                       failure_code = NULL,
                       failure_message = NULL,
                       worktree_path = ?,
                       starting_commit_oid = ?,
                       completion_summary = ?,
                       publication_title = ?,
                       publication_body = ?,
                       session_id = ?,
                       pull_request_number = ?,
                       confirmed_merge_pr_number = coalesce(?, confirmed_merge_pr_number),
                       waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                       updated_at = ?
                   WHERE id = ?`,
                    [
                      mergeNextState,
                      now,
                      worktreePath,
                      startingCommitOid,
                      mergeSummary,
                      publicationTitle,
                      publicationBody,
                      sessionId,
                      pullRequestNumber,
                      ownedPrIssueStop.observedNumber ?? null,
                      now,
                      workItem.id,
                    ],
                  )
                  const mayEnqueue = yield* mayEnqueueStep(workItem.id, now)
                  if (mayEnqueue) {
                    yield* enqueueStepRunForWorkItem(
                      workItem.id,
                      mergeNextState,
                      now,
                    )
                  }
                } else if (ownedPrIssueStop?._tag === "pause") {
                  // Pause Work Item: keep current operational state, release
                  // slot, no next step. Operator Start resumes after reopen.
                  // waiting_for_blockers cannot apply on this seam (blocked
                  // Issues fail revalidation without owned-PR deferral) but
                  // clear it for symmetry with merged/failed paths.
                  yield* sql.unsafe(
                    `UPDATE work_item
                   SET paused = 1,
                       failure_code = NULL,
                       failure_message = ?,
                       worktree_path = ?,
                       starting_commit_oid = ?,
                       completion_summary = ?,
                       publication_title = ?,
                       publication_body = ?,
                       session_id = ?,
                       pull_request_number = ?,
                       waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                       updated_at = ?
                   WHERE id = ?`,
                    [
                      ownedPrIssueStop.reasonMessage,
                      worktreePath,
                      startingCommitOid,
                      completionSummary,
                      publicationTitle,
                      publicationBody,
                      sessionId,
                      pullRequestNumber,
                      now,
                      workItem.id,
                    ],
                  )
                } else if (revalidationBlocksProgress) {
                  yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = 'failed',
                       state_ready_at = ?,
                       failure_code = ?,
                       failure_message = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                        completion_summary = ?,
                        publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                        updated_at = ?
                   WHERE id = ?`,
                    [
                      now,
                      revalidation.failureCode,
                      revalidation.failureMessage,
                      worktreePath,
                      startingCommitOid,
                      completionSummary,
                      publicationTitle,
                      publicationBody,
                      sessionId,
                      pullRequestNumber,
                      now,
                      workItem.id,
                    ],
                  )
                } else if (nextStep === "complete") {
                  yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = 'complete',
                       state_ready_at = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                        completion_summary = ?,
                        publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                        updated_at = ?
                   WHERE id = ?`,
                    [
                      now,
                      worktreePath,
                      startingCommitOid,
                      completionSummary,
                      publicationTitle,
                      publicationBody,
                      sessionId,
                      pullRequestNumber,
                      now,
                      workItem.id,
                    ],
                  )
                } else if (nextStep === "needs_human") {
                  yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = 'needs_human',
                       state_ready_at = ?,
                       failure_code = ?,
                       failure_message = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                         completion_summary = ?,
                         spec_validation_findings = COALESCE(?, spec_validation_findings),
                         publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                        updated_at = ?
                   WHERE id = ?`,
                    [
                      now,
                      transition?.failureCode ?? "needs_human",
                      attentionReason ??
                        `${agentBackendLabel(workItem.agent_backend)} requested human intervention`,
                      worktreePath,
                      startingCommitOid,
                      completionSummary,
                      output.specValidationFindings ?? null,
                      publicationTitle,
                      publicationBody,
                      sessionId,
                      pullRequestNumber,
                      now,
                      workItem.id,
                    ],
                  )
                } else {
                  const stateReadyAt =
                    nextStep === workItem.state ? workItem.state_ready_at : now
                  // Re-read: Pause may land while this Step Run was draining.
                  const pausedRows = (yield* sql.unsafe(
                    `SELECT paused, pause_before_step FROM work_item WHERE id = ? LIMIT 1`,
                    [workItem.id],
                  )) as readonly {
                    readonly paused: boolean | number
                    readonly pause_before_step: OperationalLifecycleStep | null
                  }[]
                  const isPaused = Boolean(pausedRows[0]?.paused)
                  const currentPauseBefore =
                    pausedRows[0]?.pause_before_step ?? null
                  const pauseBeforeStep =
                    output.pauseBeforeStep === undefined
                      ? currentPauseBefore
                      : output.pauseBeforeStep
                  const shouldPauseBeforeNext =
                    pauseBeforeStep !== null && pauseBeforeStep === nextStep
                  // Do not clear operator Pause; only set paused when auto-pausing.
                  const stayPaused = isPaused || shouldPauseBeforeNext
                  const holdMergeForCiRepair =
                    !stayPaused &&
                    nextStep === "merge_pr" &&
                    (yield* shouldHoldMergeForCiRepair({
                      workItemId: workItem.id,
                      repositoryId: workItem.repository_id,
                      state: nextStep,
                    }))

                  if (shouldPauseBeforeNext) {
                    yield* sql.unsafe(
                      `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                       paused = 1,
                        pause_before_step = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                        completion_summary = ?,
                        publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        updated_at = ?
                   WHERE id = ?`,
                      [
                        nextStep,
                        stateReadyAt,
                        pauseBeforeStep,
                        worktreePath,
                        startingCommitOid,
                        completionSummary,
                        publicationTitle,
                        publicationBody,
                        sessionId,
                        pullRequestNumber,
                        now,
                        workItem.id,
                      ],
                    )
                  } else if (stayPaused) {
                    // Operator Pause while Step Run was draining: release slot.
                    yield* sql.unsafe(
                      `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                        pause_before_step = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                        completion_summary = ?,
                        publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        updated_at = ?
                   WHERE id = ?`,
                      [
                        nextStep,
                        stateReadyAt,
                        pauseBeforeStep,
                        worktreePath,
                        startingCommitOid,
                        completionSummary,
                        publicationTitle,
                        publicationBody,
                        sessionId,
                        pullRequestNumber,
                        now,
                        workItem.id,
                      ],
                    )
                  } else if (holdMergeForCiRepair) {
                    yield* sql.unsafe(
                      `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                       waiting_for_ci_repair = 1,
                        pause_before_step = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                        completion_summary = ?,
                        publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        updated_at = ?
                   WHERE id = ?`,
                      [
                        nextStep,
                        stateReadyAt,
                        pauseBeforeStep,
                        worktreePath,
                        startingCommitOid,
                        completionSummary,
                        publicationTitle,
                        publicationBody,
                        sessionId,
                        pullRequestNumber,
                        now,
                        workItem.id,
                      ],
                    )
                  } else {
                    yield* sql.unsafe(
                      `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                        pause_before_step = ?,
                        worktree_path = ?,
                        starting_commit_oid = ?,
                        completion_summary = ?,
                        publication_title = ?,
                        publication_body = ?,
                        session_id = ?,
                        pull_request_number = ?,
                        updated_at = ?
                   WHERE id = ?`,
                      [
                        nextStep,
                        stateReadyAt,
                        pauseBeforeStep,
                        worktreePath,
                        startingCommitOid,
                        completionSummary,
                        publicationTitle,
                        publicationBody,
                        sessionId,
                        pullRequestNumber,
                        now,
                        workItem.id,
                      ],
                    )
                  }

                  if (!stayPaused && !holdMergeForCiRepair) {
                    yield* enqueueStepRunForWorkItem(
                      workItem.id,
                      nextStep,
                      now,
                      transition?.delay,
                    )
                  }
                }

                const baselineEvent = ciRepairBaselineEvent({
                  origin: yield* storedOrigin(workItem.origin),
                  step: stepRun.step,
                  nextState: appliedNextState,
                  ownedPrMerged: ownedPrIssueStop?._tag === "merged",
                })
                if (baselineEvent._tag === "no_change") {
                  yield* recordCiRepairNoChangeBaseline(
                    sql,
                    workItem.repository_id,
                  ).pipe(Effect.mapError(toDatabaseError))
                } else if (baselineEvent._tag === "merged") {
                  yield* recordCiRepairMergeFloor(
                    sql,
                    workItem.repository_id,
                    parseCiRepairFailingRuns(workItem.ci_repair_failing_runs),
                  ).pipe(Effect.mapError(toDatabaseError))
                }

                if (stepRun.queue_job_id !== null) {
                  yield* queue.acknowledge(stepRun.queue_job_id)
                }
              }).pipe((mutation) =>
                appliedNextState === null
                  ? mutation
                  : applyLifecycleTransition(
                      workItem.id,
                      appliedNextState,
                      mutation,
                      () => true,
                    ),
              ),
            )
            .pipe(Effect.catch(catchTransactionError))

          const completed = yield* getWorkItem(workItem.id).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after step completion: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(workItem.repository_id)
          if (stepRun.step === "validate_spec" && parkingNeedsHuman) {
            yield* publishPendingSpecDecisions(workItem.id)
          }
          return completed
        })

      const completeFailedStep = (input: {
        readonly stepRun: StepRunRow
        readonly workItem: WorkItemRow
        readonly reasonCode: string
        readonly reasonMessage: string
        readonly cause: Cause.Cause<unknown>
        readonly terminalFailure?: {
          readonly failureCode: string
          readonly failureMessage: string
        }
        /**
         * Provider and model known to the lifecycle but not already on the
         * nested Agent Backend error. Applied only when that error was
         * classified.
         */
        readonly identity?: {
          readonly provider?: AgentBackendProvider | null
          readonly model?: string
        }
      }): Effect.Effect<WorkItemRecord, RunStepError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const {
            stepRun,
            workItem,
            reasonCode,
            reasonMessage,
            terminalFailure,
          } = input

          const failureSource = Cause.squash(input.cause)
          const failureAnnotations = logErrorAnnotations(
            failureSource,
            reasonMessage,
          )
          const reasonDetail = serializeReasonDetail(
            withKnownProviderIdentity(buildReasonDetail(failureSource), {
              provider: input.identity?.provider,
              model:
                input.identity?.model ??
                capturedModelForStep(workItem, stepRun.step),
            }),
          )
          const failureDetail = parseReasonDetail(reasonDetail)

          yield* Effect.logError("Lifecycle Step handler failed", {
            workItemId: workItem.id,
            stepRunId: stepRun.id,
            step: stepRun.step,
            reasonCode,
            reasonMessage,
            classification: failureDetail?.classification,
            terminal: terminalFailure !== undefined,
            causeChain: failureAnnotations.causeChain,
            ...(failureAnnotations.code !== undefined
              ? { code: failureAnnotations.code }
              : {}),
          })

          const classifiedTransient =
            failureDetail?.classification === PROVIDER_RECOVERY_CLASSIFICATION
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const current = yield* loadWorkItemRow(workItem.id)
                const paused = Boolean(current?.paused)
                const episode = classifiedTransient
                  ? yield* loadProviderRecoveryEpisode(sql, workItem.id)
                  : null
                const maxWaitMs = classifiedTransient
                  ? yield* readProviderRecoveryMaxWaitMs(sql)
                  : null
                const plan =
                  classifiedTransient && terminalFailure === undefined
                    ? planTransientProviderFailure({
                        now,
                        workItemId: workItem.id,
                        paused,
                        episode,
                        maxWaitMs,
                        providerRetryAt: providerHoldRetryAtMs(reasonDetail),
                        provider: failureDetail?.provider ?? null,
                        model:
                          failureDetail?.model ??
                          input.identity?.model ??
                          capturedModelForStep(workItem, stepRun.step) ??
                          null,
                        providerCode: failureDetail?.providerCode ?? null,
                        reasonMessage,
                      })
                    : ({ _tag: "skip" } as const)
                const storedReasonCode =
                  plan._tag === "schedule" || plan._tag === "exhaust"
                    ? plan.reasonCode
                    : classifiedTransient
                      ? TRANSIENT_PROVIDER_ERROR_REASON
                      : reasonCode
                const storedReasonMessage =
                  plan._tag === "exhaust"
                    ? `${reasonMessage} Automatic provider recovery stopped after the configured maximum wait.`
                    : reasonMessage

                const failedRows = (yield* sql.unsafe(
                  `UPDATE step_run
                 SET status = 'failed',
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = ?,
                     reason_detail = CASE
                       WHEN step = 'implement' AND json_valid(reason_detail)
                         THEN json_patch(reason_detail, COALESCE(?, '{}'))
                       ELSE ?
                     END,
                     updated_at = ?
                 WHERE id = ? AND status = 'running'
                 RETURNING id`,
                  [
                    now,
                    storedReasonCode,
                    storedReasonMessage,
                    reasonDetail,
                    reasonDetail,
                    now,
                    stepRun.id,
                  ],
                )) as readonly { readonly id: string }[]

                if (terminalFailure !== undefined) {
                  yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = 'failed',
                       state_ready_at = ?,
                       failure_code = ?,
                       failure_message = ?,
                       waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                       updated_at = ?
                   WHERE id = ?`,
                    [
                      now,
                      terminalFailure.failureCode,
                      terminalFailure.failureMessage,
                      now,
                      workItem.id,
                    ],
                  )
                }

                if (failedRows[0]) {
                  if (terminalFailure !== undefined) {
                    yield* closeOpenProviderRecovery(
                      sql,
                      workItem.id,
                      now,
                      "cancelled",
                      queue,
                    )
                  } else if (!classifiedTransient) {
                    yield* closeOpenProviderRecovery(
                      sql,
                      workItem.id,
                      now,
                      "exited",
                      queue,
                    )
                  } else if (plan._tag === "skip") {
                    yield* closeOpenProviderRecovery(
                      sql,
                      workItem.id,
                      now,
                      "cancelled",
                      queue,
                    )
                  } else {
                    yield* applyTransientProviderFailurePlan({
                      sql,
                      queue,
                      workItemId: workItem.id,
                      step: stepRun.step,
                      now,
                      backend: workItem.agent_backend,
                      accountId: readAccountIdFromCause(failureSource),
                      maxWaitMs,
                      providerRetryAt: providerHoldRetryAtMs(reasonDetail),
                      plan,
                    })
                  }
                }

                if (stepRun.queue_job_id !== null) {
                  yield* queue.fail(stepRun.queue_job_id, {
                    retryable: false,
                  })
                }
              }).pipe((mutation) =>
                terminalFailure === undefined
                  ? mutation
                  : applyLifecycleTransition(
                      workItem.id,
                      "failed",
                      mutation,
                      () => true,
                    ),
              ),
            )
            .pipe(Effect.catch(catchTransactionError))

          const failed = yield* getWorkItem(workItem.id).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after step failure: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(workItem.repository_id)
          return failed
        })

      const loadCiRepairRetryForScheduling = (workItemId: string) =>
        loadCiRepairRetryRequest(sql, workItemId).pipe(
          Effect.catchTag("CiRepairRetryError", (error) =>
            Effect.logWarning("Could not schedule from the stored CI retry", {
              workItemId,
              message: error.message,
            }).pipe(Effect.as(null)),
          ),
        )

      /**
       * A GitHub throttle is a finished, non-failing lifecycle attempt. The
       * wake is deliberately a queue job rather than a queued Step Run so the
       * derived Waiting for GitHub hold owns neither capacity nor active
       * execution history.
       */
      const completePostponedStep = (input: {
        readonly stepRun: StepRunRow
        readonly workItem: WorkItemRow
        readonly retryAt: number
      }): Effect.Effect<WorkItemRecord, RunStepError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const { stepRun, workItem, retryAt } = input
          const retry =
            workItem.origin === "ci_repair" && stepRun.step === "implement"
              ? yield* loadCiRepairRetryForScheduling(workItem.id).pipe(
                  Effect.mapError(toDatabaseError),
                )
              : null
          const wakeAt =
            retry !== null && retry.phase.kind !== "observed"
              ? Math.min(retryAt, ciRepairRetryDeadline(retry.requestedAt))
              : retryAt
          const wakeDelay = Duration.millis(Math.max(0, wakeAt - now))
          const throttleMessage = `GitHub throttled until ${new Date(retryAt).toISOString()}`

          yield* Effect.logWarning("Postponing Lifecycle Step for GitHub", {
            workItemId: workItem.id,
            stepRunId: stepRun.id,
            step: stepRun.step,
            retryAt,
            wakeAt,
          })

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const postponedRows = yield* sql
                  .unsafe(
                    `UPDATE step_run
                   SET status = 'postponed',
                       finished_at = ?,
                       reason_code = ?,
                       reason_message = ?,
                       postponed_until = ?,
                       updated_at = ?
                   WHERE id = ? AND status = 'running'
                   RETURNING id`,
                    [
                      now,
                      STEP_RUN_REASON.githubThrottled,
                      wakeAt < retryAt
                        ? `${throttleMessage}; CI retry deadline is ${new Date(wakeAt).toISOString()}`
                        : throttleMessage,
                      wakeAt,
                      now,
                      stepRun.id,
                    ],
                  )
                  .pipe(Effect.flatMap(decodePostponedStepRunIdRows))
                if (!postponedRows[0]) {
                  return
                }

                const wakePayload = yield* encodeWakeJob(workItem.id, wakeAt)
                yield* queue.enqueueWithDelay(
                  WORK_ITEM_LIFECYCLE_QUEUE,
                  wakePayload,
                  wakeDelay,
                  { retryLimit: 1 },
                )

                if (stepRun.queue_job_id !== null) {
                  yield* queue.acknowledge(stepRun.queue_job_id)
                }
              }),
            )
            .pipe(Effect.catch(catchTransactionError))

          const postponed = yield* getWorkItem(workItem.id).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after postponement: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(workItem.repository_id)
          return postponed
        })

      /** Resume polling or deliver a saved CI result to the existing session. */
      const rescheduleInterruptedCiRetry = (
        workItemId: string,
        step: string,
        now: number,
      ) =>
        Effect.gen(function* () {
          if (step !== "implement") return false
          const [candidate] = yield* sql.unsafe<{ id: string }>(
            `SELECT id FROM work_item
             WHERE id = ? AND origin = 'ci_repair'
               AND state = 'implement' AND paused = 0
               AND ci_repair_retry IS NOT NULL`,
            [workItemId],
          )
          if (candidate === undefined) return false
          const retry = yield* loadCiRepairRetryForScheduling(workItemId)
          if (retry === null) return false
          yield* enqueueStepRunForWorkItem(workItemId, "implement", now)
          return true
        })

      const completeInterruptedStep = (input: {
        readonly stepRun: StepRunRow
        readonly reasonCode?: StepRunReasonCode
        readonly reasonMessage: string
        readonly cause?: Cause.Cause<unknown>
      }): Effect.Effect<void, RunStepError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const { stepRun, reasonMessage } = input
          const reasonCode = input.reasonCode ?? STEP_RUN_REASON.interrupted

          yield* Effect.logWarning("Lifecycle Step interrupted", {
            workItemId: stepRun.work_item_id,
            stepRunId: stepRun.id,
            step: stepRun.step,
            reasonCode,
            reasonMessage,
          })

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const interrupted = yield* sql.unsafe<{ id: string }>(
                  `UPDATE step_run
                 SET status = 'interrupted',
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = ?,
                     updated_at = ?
                  WHERE id = ? AND status = 'running'
                  RETURNING id`,
                  [now, reasonCode, reasonMessage, now, stepRun.id],
                )
                if (interrupted.length === 0) return

                if (stepRun.queue_job_id !== null) {
                  yield* queue
                    .acknowledge(stepRun.queue_job_id)
                    .pipe(
                      Effect.catchTag("JobNotFoundError", () => Effect.void),
                    )
                }
                if (reasonCode !== STEP_RUN_REASON.paused) {
                  yield* rescheduleInterruptedCiRetry(
                    stepRun.work_item_id,
                    stepRun.step,
                    now,
                  )
                }
              }),
            )
            .pipe(Effect.catch(catchTransactionError))

          const workItem = yield* loadWorkItemRow(stepRun.work_item_id)
          if (workItem) {
            yield* notifyWorkItemsChanged(workItem.repository_id)
          }
        })

      const acknowledgeStaleDelivery = (
        stepRun: StepRunRow,
      ): Effect.Effect<void, RunStepError> =>
        Effect.gen(function* () {
          if (stepRun.queue_job_id === null) {
            return
          }
          yield* queue.acknowledge(stepRun.queue_job_id).pipe(
            Effect.catchTag("JobNotFoundError", () => Effect.void),
            Effect.mapError((error): RunStepError => error),
          )
        })

      const interruptSelectedRunningStepRuns = (input: {
        readonly reasonCode: StepRunReasonCode
        readonly reasonMessage: string
        readonly selectSql: string
        readonly selectParams: readonly unknown[]
      }): Effect.Effect<number, WorkItemLifecycleDatabaseError> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const candidates = (yield* sql
            .unsafe(input.selectSql, [...input.selectParams])
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly id: string
            readonly work_item_id: string
            readonly queue_job_id: string | null
            readonly repository_id: string
          }[]

          if (candidates.length === 0) {
            return 0
          }

          const interrupted: {
            readonly workItemId: string
            readonly repositoryId: string
          }[] = []

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                for (const row of candidates) {
                  const updated = yield* sql.unsafe<{ step: string }>(
                    `UPDATE step_run
                     SET status = 'interrupted',
                         finished_at = ?,
                         reason_code = ?,
                         reason_message = ?,
                         updated_at = ?
                      WHERE id = ? AND status = 'running'
                      RETURNING step`,
                    [now, input.reasonCode, input.reasonMessage, now, row.id],
                  )
                  const [interruptedRun] = updated
                  if (interruptedRun === undefined) continue

                  if (row.queue_job_id !== null) {
                    yield* queue
                      .acknowledge(row.queue_job_id)
                      .pipe(
                        Effect.catchTag("JobNotFoundError", () => Effect.void),
                      )
                  }

                  yield* rescheduleInterruptedCiRetry(
                    row.work_item_id,
                    interruptedRun.step,
                    now,
                  )

                  interrupted.push({
                    workItemId: row.work_item_id,
                    repositoryId: row.repository_id,
                  })
                }
              }),
            )
            .pipe(
              Effect.catch((error) =>
                catchTransactionError(error).pipe(
                  Effect.mapError(
                    (mapped): WorkItemLifecycleDatabaseError =>
                      mapped instanceof WorkItemLifecycleDatabaseError
                        ? mapped
                        : new WorkItemLifecycleDatabaseError({
                            message: `Failed to interrupt running Step Runs: ${String(mapped)}`,
                            cause: mapped,
                          }),
                  ),
                ),
              ),
            )

          if (interrupted.length === 0) {
            return 0
          }

          const repositoryIds = new Set(
            interrupted.map((row) => row.repositoryId),
          )
          yield* Effect.forEach(
            [...repositoryIds],
            (repositoryId) => notifyWorkItemsChanged(repositoryId),
            { discard: true },
          )

          return interrupted.length
        })

      const recoverOrphanedStepRuns = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        return yield* interruptSelectedRunningStepRuns({
          reasonCode: STEP_RUN_REASON.interrupted,
          reasonMessage: "Lifecycle Step lost its queue delivery",
          selectSql: `SELECT step_run.id,
                             step_run.work_item_id,
                             step_run.queue_job_id,
                             work_item.repository_id
                      FROM step_run
                      INNER JOIN work_item ON work_item.id = step_run.work_item_id
                      WHERE step_run.status = 'running'
                        AND (
                          step_run.queue_job_id IS NULL
                          OR NOT EXISTS (
                            SELECT 1 FROM job_queue
                            WHERE job_queue.id = step_run.queue_job_id
                          )
                          OR EXISTS (
                            SELECT 1 FROM job_queue
                            WHERE job_queue.id = step_run.queue_job_id
                              AND job_queue.job_attempts >= job_queue.job_retry_limit
                              AND (
                                job_queue.locked_until IS NULL
                                OR job_queue.locked_until <= ?
                              )
                          )
                        )`,
          selectParams: [now],
        })
      })

      const interruptRunningStepRunsFromPriorWorker = Effect.gen(function* () {
        const interrupted = yield* interruptSelectedRunningStepRuns({
          reasonCode: STEP_RUN_REASON.workerRestarted,
          reasonMessage:
            "Harness job worker stopped or restarted while the Step Run was still Running",
          selectSql: `SELECT step_run.id,
                             step_run.work_item_id,
                             step_run.queue_job_id,
                             work_item.repository_id
                      FROM step_run
                      INNER JOIN work_item ON work_item.id = step_run.work_item_id
                      WHERE step_run.status = 'running'`,
          selectParams: [],
        })
        const now = yield* Clock.currentTimeMillis
        // A Step Run waiting for its first capacity is still Queued, but its
        // delivery was claimed by the stopped process. Offer it again.
        yield* sql
          .unsafe(
            `UPDATE job_queue
             SET locked_until = NULL, job_attempts = 0, updated_at = ?
             WHERE locked_until IS NOT NULL
               AND id IN (
                 SELECT queue_job_id FROM step_run WHERE status = 'queued'
               )`,
            [now],
          )
          .pipe(Effect.mapError(toDatabaseError))
        yield* resumeWorkerSlotWaiters
        yield* releaseCiHoldsBeforeMerge
        const maxWaitMs = yield* readProviderRecoveryMaxWaitMs(sql).pipe(
          Effect.mapError(toDatabaseError),
        )
        yield* reconcileAbandonedProviderRecoveryProbes({
          sql,
          queue,
          now,
          maxWaitMs,
        }).pipe(
          Effect.mapError(
            (error): WorkItemLifecycleDatabaseError =>
              new WorkItemLifecycleDatabaseError({
                message: `Failed to recover abandoned Provider Recovery probes: ${String(error)}`,
                cause: error,
              }),
          ),
        )
        return interrupted
      })

      const wakePostponedStep = Effect.fn(
        "WorkItemLifecycle.wakePostponedStep",
      )(function* ({
        workItemId,
        postponedUntil,
      }: {
        readonly workItemId: WorkItemId
        readonly postponedUntil: number
      }) {
        const preAdmissionNow = yield* Clock.currentTimeMillis
        const latestBeforeAdmission = yield* sql
          .unsafe(
            `SELECT step, status, postponed_until
           FROM step_run
           WHERE work_item_id = ?
           ORDER BY queued_at DESC, rowid DESC
           LIMIT 1`,
            [workItemId],
          )
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.flatMap(decodeLatestStepRunStatusRows),
          )
        const beforeAdmission = latestBeforeAdmission[0]
        if (
          beforeAdmission?.status !== "postponed" ||
          beforeAdmission.postponed_until !== postponedUntil
        ) {
          return { _tag: "stale" as const }
        }
        if (postponedUntil > preAdmissionNow) {
          return { _tag: "not_due" as const }
        }

        const now = yield* Clock.currentTimeMillis
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const latestRows = yield* sql
                .unsafe(
                  `SELECT step, status, postponed_until
                 FROM step_run
                 WHERE work_item_id = ?
                 ORDER BY queued_at DESC, rowid DESC
                 LIMIT 1`,
                  [workItemId],
                )
                .pipe(Effect.flatMap(decodeLatestStepRunStatusRows))
              const latest = latestRows[0]
              if (
                latest?.status !== "postponed" ||
                latest.postponed_until !== postponedUntil
              ) {
                return { _tag: "stale" as const }
              }
              if (postponedUntil > now) {
                return { _tag: "not_due" as const }
              }

              const workItem = yield* loadWorkItemRow(workItemId)
              if (
                workItem?.state !== latest.step ||
                workItem.paused ||
                workItem.waiting_for_blockers ||
                workItem.waiting_for_ci_repair
              ) {
                return { _tag: "stale" as const }
              }

              const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
              if (!mayEnqueue) {
                return { _tag: "woke" as const }
              }
              yield* enqueueStepRunForWorkItem(workItemId, latest.step, now)
              return { _tag: "woke" as const }
            }),
          )
          .pipe(
            Effect.catch(catchTransactionError),
            Effect.map((value): WakePostponedStepResult => {
              if (
                typeof value === "object" &&
                value !== null &&
                "_tag" in value &&
                value._tag === "woke"
              ) {
                return { _tag: "woke" }
              }
              if (
                typeof value === "object" &&
                value !== null &&
                "_tag" in value &&
                value._tag === "not_due"
              ) {
                return { _tag: "not_due" }
              }
              return { _tag: "stale" }
            }),
          )

        const workItem = yield* loadWorkItemRow(workItemId)
        if (workItem) {
          yield* notifyWorkItemsChanged(workItem.repository_id)
        }
        return result
      })

      const wakeProviderRecovery = Effect.fn(
        "WorkItemLifecycle.wakeProviderRecovery",
      )(function* ({
        workItemId,
        generation,
        nextAttemptAt,
      }: {
        readonly workItemId: WorkItemId
        readonly generation: number
        readonly nextAttemptAt: number
      }) {
        const preAdmissionNow = yield* Clock.currentTimeMillis
        if (nextAttemptAt > preAdmissionNow) {
          return { _tag: "not_due" as const }
        }

        const now = yield* Clock.currentTimeMillis
        const maxWaitMs = yield* readProviderRecoveryMaxWaitMs(sql).pipe(
          Effect.mapError(toDatabaseError),
        )
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const gate = yield* gateProviderRecoveryProbe({
                sql,
                workItemId,
                generation,
                nextAttemptAt,
                now,
              })
              if (gate._tag === "not_due") {
                return { _tag: "not_due" as const }
              }
              // Deferred wakes are acknowledged and not re-enqueued. The item
              // stays scheduled until the current probe fails (realign),
              // succeeds (release), or is dropped (promote).
              if (gate._tag === "deferred") {
                return { _tag: "deferred" as const }
              }
              const claim = yield* claimProviderRecoveryWake({
                sql,
                workItemId,
                generation,
                nextAttemptAt,
                now,
                maxWaitMs,
              })
              if (claim._tag === "exhausted") {
                yield* settleProviderRecoveryCooldown({
                  sql,
                  queue,
                  workItemId,
                  now,
                  outcome: "exhausted",
                  maxWaitMs,
                })
              }
              if (claim._tag !== "claimed") {
                return claim
              }

              const workItem = yield* loadWorkItemRow(workItemId)
              const activeRows = (yield* sql.unsafe(
                `SELECT id FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')
                 LIMIT 1`,
                [workItemId],
              )) as readonly { readonly id: string }[]
              if (
                workItem === null ||
                workItem.paused ||
                workItem.waiting_for_blockers ||
                isTerminalWorkItemState(workItem.state) ||
                workItem.state !== claim.step ||
                activeRows[0] !== undefined
              ) {
                yield* closeOpenProviderRecovery(
                  sql,
                  workItemId,
                  now,
                  workItem?.paused ? "cancelled" : "exited",
                  queue,
                )
                return { _tag: "stale" as const }
              }

              const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
              if (!mayEnqueue) {
                return { _tag: "woke" as const }
              }
              yield* enqueueStepRunForWorkItem(
                workItemId,
                claim.step as OperationalLifecycleStep,
                now,
              )
              return { _tag: "woke" as const }
            }),
          )
          .pipe(
            Effect.catch(catchTransactionError),
            Effect.map((value): ProviderRecoveryWakeResult => {
              if (
                typeof value === "object" &&
                value !== null &&
                "_tag" in value &&
                (value._tag === "woke" ||
                  value._tag === "stale" ||
                  value._tag === "not_due" ||
                  value._tag === "exhausted" ||
                  value._tag === "deferred")
              ) {
                return { _tag: value._tag }
              }
              return { _tag: "stale" }
            }),
          )

        const workItem = yield* loadWorkItemRow(workItemId)
        if (workItem) {
          yield* notifyWorkItemsChanged(workItem.repository_id)
        }
        return result
      })

      /** The delivery may have expired while its Step Run waited in line. */
      const renewStepJobLease = (stepRun: StepRunRow, now: number) =>
        sql
          .unsafe(
            `UPDATE job_queue
             SET locked_until = ?, job_attempts = 1, updated_at = ?
             WHERE id = ?`,
            [now + stepJobLeaseMs, now, stepRun.queue_job_id],
          )
          .pipe(Effect.mapError(toDatabaseError))

      /**
       * The Step Run asked for its first capacity and has to wait, so it has
       * not started. Put it back to Queued, or cancel it if Pause arrived in
       * the meantime.
       */
      const requeueForCapacity = (stepRun: StepRunRow, workItem: WorkItemRow) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                // No model ran. The next start resolves and records its own.
                yield* sql.unsafe(
                  "DELETE FROM step_run_agent_model WHERE step_run_id = ?",
                  [stepRun.id],
                )
                const requeued = yield* sql.unsafe<{ id: string }>(
                  `UPDATE step_run
                   SET status = 'queued', started_at = NULL,
                       reason_code = NULL, reason_message = NULL,
                       updated_at = ?
                   WHERE id = ? AND status = 'running'
                     AND EXISTS (
                       SELECT 1 FROM work_item
                       WHERE id = step_run.work_item_id AND paused = 0
                     )
                   RETURNING id`,
                  [now, stepRun.id],
                )
                if (requeued.length > 0) return
                const cancelled = yield* sql.unsafe<{ id: string }>(
                  `UPDATE step_run
                   SET status = 'cancelled', finished_at = ?,
                       reason_code = ?, reason_message = ?, updated_at = ?
                   WHERE id = ? AND status = 'running'
                   RETURNING id`,
                  [
                    now,
                    STEP_RUN_REASON.paused,
                    "Work Item was paused before the Step Run started",
                    now,
                    stepRun.id,
                  ],
                )
                if (cancelled.length === 0) return
                if (stepRun.queue_job_id !== null) {
                  yield* queue
                    .acknowledge(stepRun.queue_job_id)
                    .pipe(
                      Effect.catchTag("JobNotFoundError", () => Effect.void),
                    )
                }
                yield* withdrawCapacityWaits(workItem.id)
              }),
            )
            .pipe(Effect.catch(catchTransactionError))
          yield* notifyWorkItemsChanged(workItem.repository_id)
        })

      const showQueuedCapacityWait = (
        stepRunId: string,
        repositoryId: string,
        resource: LimitingResource,
      ) =>
        Effect.gen(function* () {
          const reason = capacityWaitReason(resource)
          yield* sql
            .unsafe(
              `UPDATE step_run
               SET reason_code = ?, reason_message = ?, updated_at = ?
               WHERE id = ? AND status = 'queued'`,
              [
                reason.code,
                reason.message,
                yield* Clock.currentTimeMillis,
                stepRunId,
              ],
            )
            .pipe(Effect.mapError(toDatabaseError))
          yield* notifyWorkItemsChanged(repositoryId)
        })

      const runStep = Effect.fn("WorkItemLifecycle.runStep")(function* (
        stepRunId: string,
      ) {
        const stepRun = yield* loadStepRunRow(stepRunId)
        if (!stepRun) {
          return yield* new StepRunNotFoundError({ stepRunId })
        }

        const workItem = yield* loadWorkItemRow(stepRun.work_item_id)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({
            workItemId: stepRun.work_item_id,
          })
        }

        const cancel = yield* Deferred.make<void>()
        const finished = yield* Deferred.make<void>()
        const controller = {
          workItemId: workItem.id,
          cancel,
          finished,
          reasonCode: STEP_RUN_REASON.interrupted as StepRunReasonCode,
          waitingForCapacity: false,
        }

        let admission = makeStepRunAdmission()

        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            if (
              resettingWorkItems.has(workItem.id) ||
              mergeSupersedingWorkItems.has(workItem.id) ||
              competingPrStoppingWorkItems.has(workItem.id) ||
              activeStepExecutions.has(stepRunId)
            ) {
              return false
            }
            activeStepExecutions.set(stepRunId, controller)
            return true
          }),
          (registered): Effect.Effect<RunStepResult, RunStepError> => {
            if (!registered) {
              return Effect.succeed({ _tag: "noop" as const })
            }

            const attempt = Effect.gen(function* () {
              const stepRun = yield* loadStepRunRow(stepRunId)
              if (!stepRun) {
                return { _tag: "noop" as const }
              }
              const workItem = yield* loadWorkItemRow(stepRun.work_item_id)
              if (!workItem) {
                return { _tag: "noop" as const }
              }
              if (
                // The gate may have Closed since this was enqueued.
                stepRun.step === "merge_pr" &&
                stepRun.status === "queued" &&
                !workItem.paused
              ) {
                if (
                  yield* shouldHoldMergeForCiRepair({
                    workItemId: workItem.id,
                    repositoryId: workItem.repository_id,
                    state: workItem.state,
                  })
                ) {
                  const holdAt = yield* Clock.currentTimeMillis
                  yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        yield* cancelStepRunForCiRepairHold(stepRun, holdAt)
                        yield* applyCiRepairMergeHold(workItem.id, holdAt)
                      }),
                    )
                    .pipe(Effect.catch(catchTransactionError))
                  const held = yield* getWorkItem(workItem.id).pipe(
                    Effect.catchTag(
                      "WorkItemNotFoundError",
                      (error) =>
                        new WorkItemLifecycleDatabaseError({
                          message: `Work Item missing after CI Repair merge hold: ${error.workItemId}`,
                          cause: error,
                        }),
                    ),
                  )
                  yield* notifyWorkItemsChanged(workItem.repository_id)
                  return { _tag: "processed" as const, workItem: held }
                }
              }

              const startedAt = yield* Clock.currentTimeMillis
              const startedRows = (yield* sql
                .unsafe(
                  `UPDATE step_run
            SET status = 'running', started_at = ?, updated_at = ?,
                reason_code = NULL, reason_message = NULL
            WHERE id = ?
              AND status = 'queued'
              AND step = ?
              AND EXISTS (
                SELECT 1 FROM work_item
                WHERE work_item.id = step_run.work_item_id
                  AND work_item.state = step_run.step
                  AND work_item.paused = 0
                  AND work_item.waiting_for_ci_repair = 0
                  AND work_item.state NOT IN ('complete', 'failed', 'abandoned', 'needs_human')
              )
              AND NOT EXISTS (
                SELECT 1 FROM step_run AS other
                 WHERE other.work_item_id = step_run.work_item_id
                   AND other.status = 'running'
                   AND other.id != step_run.id
               )
              RETURNING ${STEP_RUN_SELECT_COLUMNS}`,
                  [startedAt, startedAt, stepRunId, stepRun.step],
                )
                .pipe(
                  Effect.mapError(toDatabaseError),
                )) as readonly StepRunRow[]

              const afterStart = startedRows[0]
              if (!afterStart) {
                const current = yield* loadStepRunRow(stepRunId)
                if (current?.status === "running") {
                  const recovered =
                    current.session_wait_started_at === null
                      ? current
                      : ((
                          (yield* sql
                            .unsafe(
                              `UPDATE step_run
                             SET session_wait_started_at = NULL,
                                 reason_code = NULL,
                                 reason_message = NULL,
                                 updated_at = ?
                             WHERE id = ?
                               AND status = 'running'
                             RETURNING ${STEP_RUN_SELECT_COLUMNS}`,
                              [startedAt, current.id],
                            )
                            .pipe(
                              Effect.mapError(toDatabaseError),
                            )) as readonly StepRunRow[]
                        )[0] ?? current)
                  // A duplicate delivery in this process exits before this point
                  // because activeStepExecutions already contains the Step Run.
                  // An open wait here therefore belongs to a stopped process.
                  const maxDurationMs = Duration.toMillis(
                    maxDurationFor(recovered.step, workItem),
                  )
                  const nowMs = yield* Clock.currentTimeMillis
                  const timeoutElapsedMs = computeStepTimeoutElapsedMs(
                    recovered.step,
                    recovered,
                    nowMs,
                  )
                  const leaseExpired = timeoutElapsedMs >= maxDurationMs
                  if (leaseExpired) {
                    if (recovered.step === "review") {
                      const recoveredWorkItem = yield* loadWorkItemRow(
                        recovered.work_item_id,
                      )
                      if (recoveredWorkItem !== null) {
                        const failed = yield* completeFailedStep({
                          stepRun: recovered,
                          workItem: recoveredWorkItem,
                          reasonCode: STEP_RUN_REASON.timeout,
                          reasonMessage: formatReviewNoProgressTimeoutMessage({
                            interval: maxDurations.review,
                            checkpointKind: recovered.progress_checkpoint_kind,
                            checkpointAt: recovered.progress_checkpoint_at,
                          }),
                          cause: Cause.fail(new Cause.TimeoutError()),
                        })
                        return {
                          _tag: "processed" as const,
                          workItem: failed,
                        }
                      }
                    }
                    yield* completeInterruptedStep({
                      stepRun: recovered,
                      reasonMessage:
                        "Visibility lease expired while the Step Run was still Running",
                    })
                  }
                  return { _tag: "noop" as const }
                }
                if (
                  current &&
                  (current.status === "succeeded" ||
                    current.status === "failed" ||
                    current.status === "interrupted" ||
                    current.status === "cancelled")
                ) {
                  yield* acknowledgeStaleDelivery(current)
                }
                return { _tag: "noop" as const }
              }

              if (admission.request !== undefined) {
                yield* renewStepJobLease(afterStart, startedAt)
              }
              yield* notifyWorkItemsChanged(workItem.repository_id)

              if (
                afterStart.step === "merge_pr" &&
                (yield* shouldHoldMergeForCiRepair({
                  workItemId: workItem.id,
                  repositoryId: workItem.repository_id,
                  state: workItem.state,
                }))
              ) {
                const holdAt = yield* Clock.currentTimeMillis
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      yield* cancelStepRunForCiRepairHold(afterStart, holdAt)
                      yield* applyCiRepairMergeHold(workItem.id, holdAt)
                    }),
                  )
                  .pipe(Effect.catch(catchTransactionError))
                const held = yield* getWorkItem(workItem.id).pipe(
                  Effect.catchTag(
                    "WorkItemNotFoundError",
                    (error) =>
                      new WorkItemLifecycleDatabaseError({
                        message: `Work Item missing after CI Repair merge hold: ${error.workItemId}`,
                        cause: error,
                      }),
                  ),
                )
                yield* notifyWorkItemsChanged(workItem.repository_id)
                return { _tag: "processed" as const, workItem: held }
              }

              // Stop recovery is read-only. A model catalog problem must not
              // prevent recovering a queued prompt's reply.
              const pendingStop =
                stepRun.step === "implement"
                  ? workItem.pending_implement_stop
                  : null
              const recovery =
                stepRun.step !== "implement"
                  ? undefined
                  : yield* Effect.exit(
                      Effect.raceFirst(
                        Effect.gen(function* () {
                          // The saved reply only counts with its files.
                          if (
                            pendingStop !== null &&
                            workItem.remote &&
                            workItem.worktree_path !== null
                          )
                            yield* steps.requireRemoteConnection?.(
                              workItem.worktree_path,
                            ) ?? Effect.void
                          return pendingStop == null
                            ? yield* retryWithoutCheckpoint(
                                workItem,
                                afterStart.id,
                              )
                            : yield* reconcileImplementStop(
                                workItem,
                                pendingStop,
                              )
                        }),
                        Deferred.await(cancel).pipe(
                          Effect.andThen(Effect.interrupt),
                        ),
                      ),
                    ).pipe(
                      Effect.onInterrupt(() =>
                        completeInterruptedStep({
                          stepRun: afterStart,
                          reasonMessage:
                            "Retry was interrupted while checking the pending OpenCode Implement stop.",
                        }),
                      ),
                    )
              const needsAgentTurn =
                isAgentDependentLifecycleStep(stepRun.step) &&
                (recovery === undefined ||
                  (Exit.isSuccess(recovery) &&
                    (recovery.value?.reply === undefined ||
                      recovery.value.clarify)))
              if (needsAgentTurn) {
                // Fail closed on corrupt capture: getBackendStatus normalizes
                // unknown ids to the default backend, which would silently
                // evaluate the wrong backend's readiness.
                if (!isSelectableAgentBackendId(workItem.agent_backend)) {
                  const reasonMessage = `Work Item captured Agent Backend is not selectable: ${workItem.agent_backend}`
                  const failed = yield* completeFailedStep({
                    stepRun: afterStart,
                    workItem,
                    reasonCode: STEP_RUN_REASON.agentBackendUnavailable,
                    reasonMessage,
                    cause: Cause.fail(reasonMessage),
                  })
                  return { _tag: "processed" as const, workItem: failed }
                }
                const readiness = yield* activeAgentBackend.getBackendStatus(
                  workItem.agent_backend as AgentBackendId,
                )
                if (readiness === null || readiness.kind === "unavailable") {
                  const reasonMessage =
                    readiness?.reason ??
                    (readiness === null
                      ? "Agent Backend is not Active"
                      : "Agent Backend is unavailable")
                  const failed = yield* completeFailedStep({
                    stepRun: afterStart,
                    workItem,
                    reasonCode: STEP_RUN_REASON.agentBackendUnavailable,
                    reasonMessage,
                    cause: Cause.fail(reasonMessage),
                  })
                  return { _tag: "processed" as const, workItem: failed }
                }
              }

              const maxDuration = maxDurationFor(stepRun.step, workItem)
              const explicitProfile = decodeExecutionProfile(workItem)
              const modelOutcome =
                explicitProfile !== null
                  ? ({
                      _tag: "ok" as const,
                      selection:
                        resolveExecutionProfileSelection(explicitProfile),
                    } as const)
                  : yield* resolveModelsForBackend(
                      workItem.repository_id,
                      workItem.agent_backend,
                    ).pipe(
                      Effect.map(
                        (
                          selection,
                        ):
                          | {
                              readonly _tag: "ok"
                              readonly selection: AgentModelSelection
                            }
                          | {
                              readonly _tag: "failed"
                              readonly workItem: WorkItemRecord
                            } => ({ _tag: "ok", selection }),
                      ),
                      Effect.catchTag(
                        "BuildModelNotConfiguredError",
                        (
                          error,
                        ): Effect.Effect<
                          | {
                              readonly _tag: "ok"
                              readonly selection: AgentModelSelection
                            }
                          | {
                              readonly _tag: "failed"
                              readonly workItem: WorkItemRecord
                            },
                          RunStepError
                        > => {
                          if (!needsAgentTurn) {
                            return Effect.succeed({
                              _tag: "ok",
                              selection: EMPTY_AGENT_MODEL_SELECTION,
                            })
                          }
                          return completeFailedStep({
                            stepRun: afterStart,
                            workItem,
                            reasonCode: STEP_RUN_REASON.buildModelNotConfigured,
                            reasonMessage: error.message,
                            cause: Cause.fail(error.message),
                          }).pipe(
                            Effect.map((failed) => ({
                              _tag: "failed" as const,
                              workItem: failed,
                            })),
                          )
                        },
                      ),
                    )
              if (modelOutcome._tag === "failed") {
                return {
                  _tag: "processed" as const,
                  workItem: modelOutcome.workItem,
                }
              }
              const selection = modelOutcome.selection

              // Pre-Agent-Turn catalog admission (issue #838): a Work Item
              // configured with a model the backend no longer offers fails
              // here with actionable guidance instead of spawning the CLI and
              // burning an Agent Turn on a certain failure.
              if (needsAgentTurn) {
                const catalogStatus =
                  yield* activeAgentBackend.getBackendStatus(
                    workItem.agent_backend as AgentBackendId,
                  )
                const violation =
                  catalogStatus === null || catalogStatus.kind !== "ready"
                    ? null
                    : resolvedSelectionCatalogViolation({
                        backendLabel: catalogStatus.backend.label,
                        catalog: catalogStatus.models,
                        selection,
                        includeReviewModel: stepRun.step === "review",
                        explicitProfile: explicitProfile !== null,
                      })
                if (violation !== null) {
                  const failed = yield* completeFailedStep({
                    stepRun: afterStart,
                    workItem,
                    reasonCode:
                      violation.kind === "thinking_level"
                        ? STEP_RUN_REASON.thinkingLevelNotInCatalog
                        : STEP_RUN_REASON.agentModelNotInCatalog,
                    reasonMessage: violation.message,
                    cause: Cause.fail(violation.message),
                  })
                  return { _tag: "processed" as const, workItem: failed }
                }
              }

              if (needsAgentTurn) {
                // Record only after admission, and only on this fresh start.
                // Recovery of an already-running Step Run must not re-resolve
                // models from later settings.
                const recordedAt = yield* Clock.currentTimeMillis
                yield* recordStepRunAgentModels(sql, {
                  stepRunId: afterStart.id,
                  step: stepRun.step,
                  selection,
                  nowMs: recordedAt,
                })
              }

              const origin = yield* storedOrigin(workItem.origin)
              const mergeAssessmentResume =
                stepRun.step === "decide_pr_merge"
                  ? yield* loadPriorMergeAssessment(workItem.id, afterStart.id)
                  : null
              // A reply remains recoverable until its outcome is committed. A
              // follow-up turn can atomically replace the previous prompt guard.
              // The adapters await each callback in order. Each write also
              // compares the expected record and running Step Run in SQL.
              let stopToConsume: string | null = null
              let attemptForSession:
                | ((sessionId: string) => ImplementAttempt)
                | undefined
              const snapshotImplementWorktree = () =>
                steps.implementFingerprint && workItem.worktree_path
                  ? steps.implementFingerprint(workItem.worktree_path)
                  : Effect.succeed(null)
              const checkpointImplementReply = (
                sessionId: string,
                reply: AgentTurnResult | null,
                stage?: "terminal",
              ) =>
                Effect.gen(function* () {
                  const attempt = attemptForSession?.(sessionId)
                  if (!attempt)
                    return yield* new WorkItemLifecycleDatabaseError({
                      message: "Missing Implement turn identity for recovery.",
                    })
                  const next = JSON.stringify({
                    backend: workItem.agent_backend,
                    sessionId,
                    attempt:
                      reply === null || stage === "terminal"
                        ? attempt
                        : {
                            ...attempt,
                            worktree: yield* snapshotImplementWorktree(),
                          },
                    reply,
                  })
                  yield* replaceImplementStop(
                    workItem.id,
                    afterStart.id,
                    stopToConsume,
                    next,
                  )
                  stopToConsume = next
                })
              const saveTurn = (
                target: PendingImplementStop,
                stopped: boolean,
              ) =>
                Effect.gen(function* () {
                  const attempt = attemptForSession?.(target.sessionId)
                  const tracked =
                    attempt !== undefined &&
                    (target.promptDigest !== undefined ||
                      "queuedPromptId" in target)
                  const running = JSON.stringify(
                    tracked ? { ...target, attempt } : target,
                  )
                  const snapshot =
                    stopped && tracked
                      ? yield* snapshotImplementWorktree()
                      : null
                  const next = !stopped
                    ? running
                    : tracked
                      ? JSON.stringify({
                          ...target,
                          attempt: { ...attempt, worktree: snapshot },
                        })
                      : null
                  yield* replaceImplementStop(
                    workItem.id,
                    afterStart.id,
                    stopped ? running : stopToConsume,
                    next,
                  )
                  stopToConsume = stopped ? next : null
                })
              let ciRepairRetry:
                | Parameters<
                    NonNullable<LifecycleStepContext["stageCiRepairRetry"]>
                  >[0]
                | undefined
              const context: LifecycleStepContext = {
                pullRequestNumber: workItem.pull_request_number ?? undefined,
                workItemId: workItem.id as WorkItemId,
                repositoryId: workItem.repository_id,
                issueNumber: origin === "issue" ? workItem.issue_number : null,
                origin,
                ...ciRepairContext(workItem),
                issueSource: storedIssueSource(workItem, origin),
                issueTitle: workItem.issue_title,
                agentBackend: workItem.agent_backend,
                remote: Boolean(workItem.remote),
                model: selection.model,
                thinkingLevel: selection.thinkingLevel,
                reviewModel: selection.reviewModel,
                reviewThinkingLevel: selection.reviewThinkingLevel,
                worktreePath: workItem.worktree_path,
                startingCommitOid: workItem.starting_commit_oid,
                completionSummary: workItem.completion_summary,
                publicationTitle: workItem.publication_title,
                publicationBody: workItem.publication_body,
                sessionId: workItem.session_id,
                ...(workItem.resume_answer === null
                  ? {}
                  : { resumeAnswer: workItem.resume_answer }),
                autoMergeOverride:
                  workItem.auto_merge_override === null ||
                  workItem.auto_merge_override === undefined
                    ? null
                    : Boolean(workItem.auto_merge_override),
                mergeMode: decodeMergeMode(workItem.merge_mode),
                maxDuration,
                ...(stepRun.step === "implement"
                  ? {
                      prepareImplementAttempt: (forSession) => {
                        attemptForSession = forSession
                      },
                      ...(workItem.agent_backend === "opencode"
                        ? {}
                        : { checkpointImplementReply }),
                      trackImplementStop: {
                        started: (target) => saveTurn(target, false),
                        stopped: (target) => saveTurn(target, true),
                        replyReady: (target) => {
                          if (attemptForSession) return saveTurn(target, true)
                          stopToConsume = JSON.stringify(target)
                          return undefined
                        },
                      },
                      stageCiRepairRetry: (request) => {
                        if (stopToConsume === null) return false
                        ciRepairRetry = request
                        return true
                      },
                    }
                  : {}),
                ...(mergeAssessmentResume === null
                  ? {}
                  : { mergeAssessmentResume }),
              }

              const productiveTimeout: Effect.Effect<
                never,
                Cause.TimeoutError | WorkItemLifecycleDatabaseError
              > = Effect.gen(function* () {
                const maxDurationMs = Duration.toMillis(maxDuration)
                for (;;) {
                  const nowMs = yield* Clock.currentTimeMillis
                  const current = yield* loadStepRunRow(afterStart.id)
                  if (current === null || current.status !== "running") {
                    return yield* Effect.never
                  }
                  const timeoutElapsedMs = computeStepTimeoutElapsedMs(
                    current.step,
                    current,
                    nowMs,
                  )
                  if (timeoutElapsedMs >= maxDurationMs) {
                    return yield* new Cause.TimeoutError()
                  }
                  const remainingMs = maxDurationMs - timeoutElapsedMs
                  const waitingForSession =
                    current.session_wait_started_at !== null ||
                    isCapacityWaitReason(current.reason_code)
                  // While session-slot wait freezes the clock, poll; otherwise
                  // sleep up to the remaining productive budget (capped).
                  const sleepMs = waitingForSession
                    ? Math.min(500, Math.max(remainingMs, 50))
                    : Math.min(remainingMs, 50)
                  yield* Effect.sleep(Duration.millis(Math.max(1, sleepMs)))
                }
              })

              const result = yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  const handlerExit = yield* Effect.exit(
                    restore(
                      Effect.raceFirst(
                        Effect.gen(function* () {
                          const recovered =
                            recovery === undefined ? undefined : yield* recovery
                          if (recovered === undefined) {
                            if (
                              (needsAgentTurn
                                ? stepRun.step !== "implement"
                                : stepRun.step === "create_worktree") &&
                              workItem.pending_implement_stop !== null
                            ) {
                              yield* settleEarlierTurn(
                                workItem,
                                afterStart.id,
                                workItem.pending_implement_stop,
                              )
                            }
                            const handled = runHandler(
                              stepRun.step,
                              context,
                              workItem,
                            )
                            if (
                              !workItem.remote ||
                              (stepRun.step !==
                                "investigate_pr_status_checks" &&
                                stepRun.step !== "resolve_pr_merge_conflict" &&
                                stepRun.step !== "decide_pr_merge")
                            )
                              return yield* handled
                            // These steps can often finish without a checkout.
                            // Once the loss was reported, only an explicit
                            // Retry gets here, so it asked for a replacement.
                            return yield* handled.pipe(
                              Effect.catchIf(
                                isRemoteCheckoutLost,
                                (error): typeof handled =>
                                  isCheckoutReportedLost(workItem.id).pipe(
                                    Effect.flatMap((reported) =>
                                      reported
                                        ? Effect.succeed({
                                            transition: {
                                              nextState: "create_worktree",
                                            },
                                            stepRunReasonCode:
                                              STEP_RUN_REASON.remoteCheckoutLost,
                                            stepRunNote:
                                              "This step needs a checkout, so the lost one is being replaced first.",
                                          })
                                        : Effect.fail(error),
                                    ),
                                  ),
                              ),
                            )
                          }
                          const { sessionId, reply, retry } = recovered
                          stopToConsume = pendingStop
                          // Release the lost session and its obsolete checkpoint
                          // together so an interrupted fresh start can persist
                          // its replacement via the normal session observer.
                          if (
                            retry.reason === "session_missing" &&
                            (pendingStop !== null ||
                              workItem.session_id !== null)
                          ) {
                            yield* replaceImplementStop(
                              workItem.id,
                              afterStart.id,
                              pendingStop,
                              null,
                              workItem.session_id,
                            )
                            stopToConsume = null
                          }
                          return yield* runHandler(
                            "implement",
                            {
                              ...context,
                              sessionId,
                              implementRetry: retry,
                              ...(reply === undefined
                                ? {}
                                : { recoveredImplementReply: reply }),
                            },
                            workItem,
                          )
                        }).pipe(
                          Effect.provideService(CurrentStepRun, {
                            stepRunId: afterStart.id,
                            repositoryId: workItem.repository_id,
                            step: stepRun.step,
                            ciRepair: origin === "ci_repair",
                            remote: Boolean(workItem.remote),
                            workItemCreatedAt: workItem.created_at,
                            admission,
                          }),
                          Effect.provideService(
                            CurrentCapturedAgentBackendId,
                            workItem.agent_backend,
                          ),
                          Effect.provideService(
                            CurrentTurnStopTracker,
                            workItem.agent_backend === "opencode"
                              ? {
                                  started: (target) => saveTurn(target, false),
                                  stopped: (target) => saveTurn(target, true),
                                }
                              : undefined,
                          ),
                          Effect.raceFirst(productiveTimeout),
                        ),
                        Effect.raceFirst(
                          Deferred.await(cancel),
                          Deferred.await(admission.deferred),
                        ).pipe(Effect.andThen(Effect.interrupt)),
                      ),
                    ),
                  )

                  if (Exit.isFailure(handlerExit)) {
                    if (
                      Deferred.isDoneUnsafe(admission.deferred) &&
                      !Deferred.isDoneUnsafe(cancel)
                    ) {
                      controller.waitingForCapacity = true
                      yield* requeueForCapacity(afterStart, workItem)
                      return { _tag: "waiting_for_capacity" as const }
                    }
                    const handlerError = Cause.findErrorOption(
                      handlerExit.cause,
                    )
                    if (
                      Option.isSome(handlerError) &&
                      isGitHubThrottledError(handlerError.value)
                    ) {
                      const postponed = yield* completePostponedStep({
                        stepRun: afterStart,
                        workItem,
                        retryAt: handlerError.value.retryAt,
                      })
                      return {
                        _tag: "processed" as const,
                        workItem: postponed,
                      }
                    }
                    const capturedBackendId = isSelectableAgentBackendId(
                      workItem.agent_backend,
                    )
                      ? (workItem.agent_backend as AgentBackendId)
                      : undefined
                    const capturedStatus =
                      capturedBackendId === undefined
                        ? null
                        : yield* activeAgentBackend.getBackendStatus(
                            capturedBackendId,
                          )
                    const classification = classifyHandlerFailure(
                      handlerExit.cause,
                      {
                        ...(capturedBackendId !== undefined
                          ? { backendId: capturedBackendId }
                          : {}),
                        provider: capturedStatus?.provider ?? null,
                      },
                    )
                    const notInstalled = findAgentBackendNotInstalledError(
                      Cause.squash(handlerExit.cause),
                    )
                    if (
                      notInstalled !== undefined &&
                      isSelectableAgentBackendId(workItem.agent_backend)
                    ) {
                      const inspectCwd =
                        workItem.worktree_path !== null &&
                        workItem.worktree_path.trim() !== ""
                          ? workItem.worktree_path
                          : process.cwd()
                      yield* activeAgentBackend
                        .recheck(workItem.agent_backend, { cwd: inspectCwd })
                        .pipe(
                          Effect.catchCause((recheckCause) =>
                            Effect.logWarning(
                              "Failed to recheck Agent Backend after CLI not found",
                              { cause: recheckCause },
                            ),
                          ),
                        )
                    }
                    const isTimeout =
                      classification.reasonCode === STEP_RUN_REASON.timeout
                    if (
                      !isTimeout &&
                      Cause.hasInterruptsOnly(handlerExit.cause)
                    ) {
                      yield* completeInterruptedStep({
                        stepRun: afterStart,
                        reasonCode: controller.reasonCode,
                        reasonMessage: yield* withUnconfirmedStop(
                          workItem.id,
                          controller.reasonCode === STEP_RUN_REASON.paused
                            ? interruptReasonMessage
                            : "Lifecycle Step was interrupted before an outcome could be established",
                        ),
                        cause: handlerExit.cause,
                      })
                      const interrupted = yield* getWorkItem(workItem.id).pipe(
                        Effect.catchTag(
                          "WorkItemNotFoundError",
                          (error) =>
                            new WorkItemLifecycleDatabaseError({
                              message: `Work Item missing after interruption: ${error.workItemId}`,
                              cause: error,
                            }),
                        ),
                      )
                      return {
                        _tag: "processed" as const,
                        workItem: interrupted,
                      }
                    }

                    const eligibility = closeIssueEligibilityFailure(
                      handlerExit.cause,
                    )
                    const timeoutRow =
                      isTimeout && afterStart.step === "review"
                        ? ((yield* loadStepRunRow(afterStart.id)) ?? afterStart)
                        : afterStart
                    const timeoutMessage =
                      isTimeout && afterStart.step === "review"
                        ? formatReviewNoProgressTimeoutMessage({
                            interval: maxDuration,
                            checkpointKind: timeoutRow.progress_checkpoint_kind,
                            checkpointAt: timeoutRow.progress_checkpoint_at,
                          })
                        : classification.reasonMessage
                    const failed = yield* completeFailedStep({
                      stepRun: afterStart,
                      workItem,
                      reasonCode: classification.reasonCode,
                      reasonMessage: isTimeout
                        ? yield* withUnconfirmedStop(
                            workItem.id,
                            timeoutMessage,
                          )
                        : classification.reasonCode ===
                              STEP_RUN_REASON.remoteCheckoutLost &&
                            steps.describeRemoteRecovery
                          ? `${timeoutMessage} ${yield* steps.describeRemoteRecovery(context)}`
                          : timeoutMessage,
                      cause: handlerExit.cause,
                      identity: {
                        provider: capturedStatus?.provider ?? null,
                      },
                      terminalFailure:
                        eligibility === null
                          ? undefined
                          : {
                              failureCode: eligibility.failureCode,
                              failureMessage: eligibility.failureMessage,
                            },
                    })
                    return { _tag: "processed" as const, workItem: failed }
                  }

                  if (handlerExit.value.holdForSpec !== undefined) {
                    yield* completeInterruptedStep({
                      stepRun: afterStart,
                      reasonCode: STEP_RUN_REASON.waitingForSpecHierarchy,
                      reasonMessage:
                        "Waiting for the original Issue Tracker to confirm all Spec descendants are closed",
                    })
                    const held = yield* getWorkItem(workItem.id)
                    return { _tag: "processed" as const, workItem: held }
                  }

                  if (handlerExit.value.holdForCiRepair === true) {
                    const holdAt = yield* Clock.currentTimeMillis
                    yield* sql
                      .withTransaction(
                        Effect.gen(function* () {
                          yield* cancelStepRunForCiRepairHold(
                            afterStart,
                            holdAt,
                          )
                          yield* applyCiRepairMergeHold(workItem.id, holdAt)
                        }),
                      )
                      .pipe(Effect.catch(catchTransactionError))
                    const held = yield* getWorkItem(workItem.id).pipe(
                      Effect.catchTag(
                        "WorkItemNotFoundError",
                        (error) =>
                          new WorkItemLifecycleDatabaseError({
                            message: `Work Item missing after CI Repair merge hold: ${error.workItemId}`,
                            cause: error,
                          }),
                      ),
                    )
                    yield* notifyWorkItemsChanged(workItem.repository_id)
                    return { _tag: "processed" as const, workItem: held }
                  }

                  const revalidation =
                    stepRun.step === "local_cleanup" ||
                    stepRun.step === "close_issue" ||
                    workItemOriginPolicy(origin).skipsIssueRevalidation ||
                    workItem.issue_number === null
                      ? ({ ok: true } as const)
                      : yield* revalidateIssue(
                          workItem.repository_id,
                          workItem.issue_number,
                          workItem.issue_native_id,
                          workItem.issue_tracker,
                        )

                  const completed = yield* completeSuccessfulStep({
                    stepRun: afterStart,
                    workItem,
                    stopToConsume,
                    ciRepairRetry,
                    output: handlerExit.value,
                    revalidation,
                  }).pipe(
                    Effect.catch((error) =>
                      isGitHubThrottledError(error)
                        ? completePostponedStep({
                            stepRun: afterStart,
                            workItem,
                            retryAt: error.retryAt,
                          })
                        : Effect.fail(error),
                    ),
                  )

                  return { _tag: "processed" as const, workItem: completed }
                }),
              )

              return result
            })

            return Effect.gen(function* () {
              for (;;) {
                const outcome = yield* attempt
                if (outcome._tag !== "waiting_for_capacity") {
                  return outcome
                }
                const { request } = admission
                if (request === undefined) {
                  return { _tag: "noop" as const }
                }
                const granted = yield* Effect.raceFirst(
                  request
                    .awaitGrant((resource) =>
                      showQueuedCapacityWait(
                        stepRunId,
                        workItem.repository_id,
                        resource,
                      ),
                    )
                    .pipe(Effect.as(true)),
                  Deferred.await(cancel).pipe(Effect.as(false)),
                )
                controller.waitingForCapacity = false
                if (!granted) {
                  // Whoever cancelled settles the queued row. On shutdown it
                  // stays Queued and the next process picks it up.
                  return { _tag: "noop" as const }
                }
                admission = makeStepRunAdmission(request)
              }
            })
          },
          () =>
            Effect.gen(function* () {
              if (admission.request !== undefined) {
                yield* admission.request.release
              }
              if (activeStepExecutions.get(stepRunId) === controller) {
                activeStepExecutions.delete(stepRunId)
              }
              yield* Deferred.succeed(finished, undefined)
            }),
        )
      })

      const pause = Effect.fn("WorkItemLifecycle.pause")(function* (
        workItemId: string,
      ) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        if (isTerminalWorkItemState(workItem.state)) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: workItem.state,
          })
        }

        if (workItem.waiting_for_blockers) {
          return yield* new WorkItemWaitingForBlockersError({
            workItemId,
            operation: "pause",
          })
        }

        if (workItem.paused) {
          return yield* getWorkItem(workItemId)
        }

        const now = yield* Clock.currentTimeMillis

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const pausedRows = (yield* sql.unsafe(
                `UPDATE work_item
                  SET paused = 1,
                      updated_at = ?
                  WHERE id = ?
                    AND state NOT IN ('complete', 'failed', 'abandoned', 'needs_human')
                  RETURNING id`,
                [now, workItemId],
              )) as readonly { readonly id: string }[]

              if (!pausedRows[0]) {
                const current = yield* loadWorkItemRow(workItemId)
                if (!current) {
                  return yield* new WorkItemNotFoundError({ workItemId })
                }
                if (isTerminalWorkItemState(current.state)) {
                  return yield* new WorkItemTerminalError({
                    workItemId,
                    state: current.state,
                  })
                }
              }

              const cancelledRows = (yield* sql.unsafe(
                `UPDATE step_run
                 SET status = 'cancelled',
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = ?,
                     updated_at = ?
                 WHERE work_item_id = ? AND status = 'queued'
                 RETURNING queue_job_id`,
                [
                  now,
                  STEP_RUN_REASON.paused,
                  "Work Item was paused before the Step Run started",
                  now,
                  workItemId,
                ],
              )) as readonly { readonly queue_job_id: string | null }[]

              for (const cancelled of cancelledRows) {
                if (cancelled.queue_job_id !== null) {
                  yield* queue
                    .acknowledge(cancelled.queue_job_id)
                    .pipe(
                      Effect.catchTag("JobNotFoundError", () => Effect.void),
                    )
                }
              }

              yield* closeOpenProviderRecovery(
                sql,
                workItemId,
                now,
                "cancelled",
                queue,
              )
            }),
          )
          .pipe(
            Effect.catch((error): Effect.Effect<never, PauseError> => {
              if (
                error instanceof WorkItemNotFoundError ||
                error instanceof WorkItemTerminalError
              ) {
                return Effect.fail(error)
              }
              if (error instanceof WorkItemLifecycleDatabaseError) {
                return Effect.fail(error)
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error as { _tag: string })._tag === "SqlError"
              ) {
                return Effect.fail(toDatabaseError(error as SqlError))
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                ((error as { _tag: string })._tag === "AcknowledgeError" ||
                  (error as { _tag: string })._tag === "JobNotFoundError")
              ) {
                return Effect.fail(
                  error as unknown as AcknowledgeError | JobNotFoundError,
                )
              }
              return Effect.fail(
                new WorkItemLifecycleDatabaseError({
                  message: `Unexpected transaction failure: ${String(error)}`,
                  cause: error,
                }),
              )
            }),
          )

        const paused = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after pause: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* withdrawCapacityWaits(workItemId)
        yield* notifyWorkItemsChanged(paused.repositoryId)
        return paused
      })

      const interrupt = Effect.fn("WorkItemLifecycle.interrupt")(function* (
        workItemId: string,
      ) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        if (isTerminalWorkItemState(workItem.state)) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: workItem.state,
          })
        }

        if (workItem.waiting_for_blockers) {
          return yield* new WorkItemWaitingForBlockersError({
            workItemId,
            operation: "interrupt",
          })
        }

        if (!workItem.paused) {
          return yield* new InterruptNotEligibleError({
            workItemId,
            reason: "not_paused",
          })
        }

        const runningRows = (yield* sql
          .unsafe(
            `SELECT id, queue_job_id FROM step_run
             WHERE work_item_id = ? AND status = 'running'
             ORDER BY queued_at DESC, rowid DESC
             LIMIT 1`,
            [workItemId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly id: string
          readonly queue_job_id: string | null
        }[]
        const running = runningRows[0]
        if (!running) {
          return yield* new InterruptNotEligibleError({
            workItemId,
            reason: "no_running_step",
          })
        }

        const activeExecutions = [...activeStepExecutions.values()].filter(
          (execution) => execution.workItemId === workItemId,
        )
        for (const execution of activeExecutions) {
          execution.reasonCode = STEP_RUN_REASON.paused
        }
        yield* Effect.forEach(
          activeExecutions,
          ({ cancel }) => Deferred.succeed(cancel, undefined),
          { discard: true },
        )
        yield* Effect.forEach(
          activeExecutions,
          ({ finished }) => Deferred.await(finished),
          { discard: true },
        )

        const now = yield* Clock.currentTimeMillis
        const reasonMessage = yield* withUnconfirmedStop(
          workItemId,
          interruptReasonMessage,
        )
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const current = yield* loadWorkItemRow(workItemId)
              if (!current) {
                return yield* new WorkItemNotFoundError({ workItemId })
              }
              if (isTerminalWorkItemState(current.state)) {
                return yield* new WorkItemTerminalError({
                  workItemId,
                  state: current.state,
                })
              }

              const interruptedRows = (yield* sql.unsafe(
                `UPDATE step_run
                 SET status = 'interrupted',
                     finished_at = COALESCE(finished_at, ?),
                     reason_code = ?,
                     reason_message = ?,
                     updated_at = ?
                 WHERE id = ?
                   AND status IN ('running', 'interrupted')
                 RETURNING id`,
                [now, STEP_RUN_REASON.paused, reasonMessage, now, running.id],
              )) as readonly { readonly id: string }[]

              if (interruptedRows[0] === undefined) {
                return
              }

              if (running.queue_job_id !== null) {
                yield* queue
                  .acknowledge(running.queue_job_id)
                  .pipe(Effect.catchTag("JobNotFoundError", () => Effect.void))
              }

              yield* sql.unsafe(
                `UPDATE work_item
                 SET paused = 0,
                     updated_at = ?
                 WHERE id = ?`,
                [now, workItemId],
              )
              yield* closeOpenProviderRecovery(
                sql,
                workItemId,
                now,
                "cancelled",
                queue,
              )
            }),
          )
          .pipe(
            Effect.catch((error): Effect.Effect<never, InterruptError> => {
              if (
                error instanceof WorkItemNotFoundError ||
                error instanceof WorkItemTerminalError
              ) {
                return Effect.fail(error)
              }
              if (error instanceof WorkItemLifecycleDatabaseError) {
                return Effect.fail(error)
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error as { _tag: string })._tag === "SqlError"
              ) {
                return Effect.fail(toDatabaseError(error as SqlError))
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                ((error as { _tag: string })._tag === "AcknowledgeError" ||
                  (error as { _tag: string })._tag === "JobNotFoundError")
              ) {
                return Effect.fail(
                  error as unknown as AcknowledgeError | JobNotFoundError,
                )
              }
              return Effect.fail(
                new WorkItemLifecycleDatabaseError({
                  message: `Unexpected transaction failure: ${String(error)}`,
                  cause: error,
                }),
              )
            }),
          )

        const interrupted = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after interrupt: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* notifyWorkItemsChanged(interrupted.repositoryId)
        return interrupted
      })

      const start = Effect.fn("WorkItemLifecycle.start")(function* (
        workItemId: string,
      ) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        if (isTerminalWorkItemState(workItem.state)) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: workItem.state,
          })
        }

        if (workItem.waiting_for_blockers) {
          return yield* new WorkItemWaitingForBlockersError({
            workItemId,
            operation: "start",
          })
        }

        const startIssues = yield* db
          .listIssues(workItem.repository_id, { includeBacklog: true })
          .pipe(
            Effect.mapError(
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Failed reading Issue store: ${String(error)}`,
                  cause: error,
                }),
            ),
          )
        const startLatest = yield* loadLatestStepRunRow(workItemId)
        const startHasActive = yield* loadHasActiveStepRun(workItemId)
        if (
          workItem.paused &&
          (yield* parkedAttentionEligibilityFromRow(
            workItem,
            startLatest,
            startHasActive,
            startIssues,
          ))
        ) {
          return yield* advanceParkedAttentionWhenIssueNoLongerRelevant(
            workItemId,
          )
        }

        const now = yield* Clock.currentTimeMillis
        if (!workItem.paused) {
          const latestRows = yield* sql
            .unsafe(
              `SELECT step, status, postponed_until FROM step_run
               WHERE work_item_id = ?
               ORDER BY queued_at DESC, rowid DESC
               LIMIT 1`,
              [workItemId],
            )
            .pipe(
              Effect.mapError(toDatabaseError),
              Effect.flatMap(decodeLatestStepRunStatusRows),
            )
          const latest = latestRows[0]
          if (
            latest?.status !== "postponed" ||
            latest.step !== workItem.state ||
            latest.postponed_until === null ||
            latest.postponed_until > now
          ) {
            return yield* getWorkItem(workItemId)
          }
        }

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const startedRows = yield* sql
                .unsafe(
                  `UPDATE work_item
                  SET paused = 0,
                      failure_code = NULL,
                      failure_message = NULL,
                      updated_at = ?
                  WHERE id = ?
                    AND state NOT IN ('complete', 'failed', 'abandoned', 'needs_human')
                    AND (
                      paused = 1
                      OR (
                        (
                          SELECT step FROM step_run
                          WHERE work_item_id = ?
                          ORDER BY queued_at DESC, rowid DESC
                          LIMIT 1
                        ) = state
                        AND (
                          SELECT status FROM step_run
                          WHERE work_item_id = ?
                          ORDER BY queued_at DESC, rowid DESC
                          LIMIT 1
                        ) = 'postponed'
                        AND (
                          SELECT postponed_until FROM step_run
                          WHERE work_item_id = ?
                          ORDER BY queued_at DESC, rowid DESC
                          LIMIT 1
                        ) <= ?
                      )
                    )
                  RETURNING id, state`,
                  [now, workItemId, workItemId, workItemId, workItemId, now],
                )
                .pipe(Effect.flatMap(decodeStartedWorkItemRows))

              if (!startedRows[0]) {
                const current = yield* loadWorkItemRow(workItemId)
                if (!current) {
                  return yield* new WorkItemNotFoundError({ workItemId })
                }
                if (isTerminalWorkItemState(current.state)) {
                  return yield* new WorkItemTerminalError({
                    workItemId,
                    state: current.state,
                  })
                }
                return
              }

              const pendingStep = startedRows[0].state

              const activeRows = yield* sql
                .unsafe(
                  `SELECT id FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')
                 LIMIT 1`,
                  [workItemId],
                )
                .pipe(Effect.flatMap(decodeActiveStepRunRows))
              if (activeRows[0]) {
                // Running Step Run still holds the slot from Pause-while-running.
                return
              }

              const latestRows = yield* sql
                .unsafe(
                  `SELECT status, postponed_until FROM step_run
                 WHERE work_item_id = ?
                   AND step = ?
                 ORDER BY queued_at DESC, rowid DESC
                 LIMIT 1`,
                  [workItemId, pendingStep],
                )
                .pipe(Effect.flatMap(decodeLatestStepRunDeadlineRows))
              const latestStatus = latestRows[0]?.status
              if (latestStatus === "failed" || latestStatus === "interrupted") {
                return
              }
              const postponedUntil = latestRows[0]?.postponed_until
              if (
                latestStatus === "postponed" &&
                typeof postponedUntil === "number" &&
                postponedUntil > now
              ) {
                // Start may clear an explicit Pause, but never lets an
                // operator bypass GitHub's authoritative retry deadline.
                return
              }

              if (
                yield* shouldHoldMergeForCiRepair({
                  workItemId,
                  repositoryId: workItem.repository_id,
                  state: pendingStep,
                })
              ) {
                yield* applyCiRepairMergeHold(workItemId, now)
                return
              }

              const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
              if (!mayEnqueue) {
                return
              }

              yield* enqueueStepRunForWorkItem(workItemId, pendingStep, now)
            }),
          )
          .pipe(
            Effect.catch((error): Effect.Effect<never, StartError> => {
              if (
                error instanceof WorkItemNotFoundError ||
                error instanceof WorkItemTerminalError
              ) {
                return Effect.fail(error)
              }
              if (error instanceof WorkItemLifecycleDatabaseError) {
                return Effect.fail(error)
              }
              if (error instanceof EnqueueError) {
                return Effect.fail(error)
              }
              if (error instanceof InvalidQueueNameError) {
                return Effect.fail(error)
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error as { _tag: string })._tag === "SqlError"
              ) {
                return Effect.fail(toDatabaseError(error as SqlError))
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                ((error as { _tag: string })._tag === "AcknowledgeError" ||
                  (error as { _tag: string })._tag === "JobNotFoundError")
              ) {
                return Effect.fail(
                  error as unknown as AcknowledgeError | JobNotFoundError,
                )
              }
              return Effect.fail(
                new WorkItemLifecycleDatabaseError({
                  message: `Unexpected transaction failure: ${String(error)}`,
                  cause: error,
                }),
              )
            }),
          )

        const started = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after start: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* notifyWorkItemsChanged(started.repositoryId)
        return started
      })

      const toLifecycleStepContext = (
        row: WorkItemRow,
        models: AgentModelSelection = EMPTY_AGENT_MODEL_SELECTION,
      ): LifecycleStepContext => ({
        workItemId: row.id as WorkItemId,
        repositoryId: row.repository_id,
        origin:
          row.origin === "spec_validation" || row.origin === "ci_repair"
            ? row.origin
            : "issue",
        issueNumber: row.origin === "issue" ? row.issue_number : null,
        issueSource:
          row.origin !== "issue" || row.issue_number === null
            ? undefined
            : toIssueSource(row, row.issue_number),
        issueTitle: row.issue_title,
        agentBackend: row.agent_backend,
        remote: Boolean(row.remote),
        model: models.model,
        thinkingLevel: models.thinkingLevel,
        reviewModel: models.reviewModel,
        reviewThinkingLevel: models.reviewThinkingLevel,
        worktreePath: row.worktree_path,
        startingCommitOid: row.starting_commit_oid,
        completionSummary: row.completion_summary,
        publicationTitle: row.publication_title,
        publicationBody: row.publication_body,
        sessionId: row.session_id,
      })

      const isMergeNeedsHumanHandoff = (
        row: WorkItemRow,
        latestStep: OperationalLifecycleStep | null,
      ): boolean =>
        row.state === "needs_human" &&
        row.pull_request_number !== null &&
        (latestStep === "decide_pr_merge" || latestStep === "merge_pr")

      const isResolveNeedsHumanHandoff = (
        row: WorkItemRow,
        latestStep: OperationalLifecycleStep | null,
      ): boolean =>
        row.state === "needs_human" &&
        row.pull_request_number !== null &&
        latestStep === "resolve_pr_merge_conflict"

      /** Closed-unmerged Abandon eligibility (ADR 0039 / 0046). */
      const isClosedUnmergedAbandonHandoff = (
        row: WorkItemRow,
        latestStep: OperationalLifecycleStep | null,
      ): boolean =>
        isMergeNeedsHumanHandoff(row, latestStep) ||
        isResolveNeedsHumanHandoff(row, latestStep)

      const loadPriorMergeAssessment = (
        workItemId: string,
        currentStepRunId: string,
      ): Effect.Effect<
        { readonly recordedReason: string | null } | null,
        WorkItemLifecycleDatabaseError
      > =>
        Effect.gen(function* () {
          // Only an explicit Resume leaves Decide PR Merge as the latest
          // succeeded step. Revalidation and conflict recovery succeed Watch
          // (or Resolve) before the next assessment, so those turns stay
          // ordinary risk decisions.
          const rows = (yield* sql
            .unsafe(
              `SELECT step, reason_message FROM step_run
               WHERE work_item_id = ?
                 AND status = 'succeeded'
                 AND id != ?
               ORDER BY finished_at DESC, rowid DESC
               LIMIT 1`,
              [workItemId, currentStepRunId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly step: string
            readonly reason_message: string | null
          }[]
          const prior = rows[0]
          if (prior === undefined || prior.step !== "decide_pr_merge") {
            return null
          }
          const recorded = prior.reason_message?.trim() ?? ""
          return { recordedReason: recorded === "" ? null : recorded }
        })

      const loadLatestStep = (
        workItemId: string,
      ): Effect.Effect<
        OperationalLifecycleStep | null,
        WorkItemLifecycleDatabaseError
      > =>
        Effect.gen(function* () {
          const rows = (yield* sql
            .unsafe(
              `SELECT step FROM step_run
               WHERE work_item_id = ?
               ORDER BY queued_at DESC, rowid DESC
               LIMIT 1`,
              [workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly step: OperationalLifecycleStep
          }[]
          return rows[0]?.step ?? null
        })

      const cleanupAbandonedCheckout = (
        row: WorkItemRow,
      ): Effect.Effect<void, AbandonCleanupError> =>
        steps.localCleanup(toLifecycleStepContext(row)).pipe(
          Effect.mapError(
            (cause) =>
              new AbandonCleanupError({
                workItemId: row.id,
                message: row.remote
                  ? `The Work Item is not abandoned. ${conciseMessage(cause, "Remote cleanup failed.")} Abandon again to retry.`
                  : `Failed to clean up worktree for Needs Human Work Item ${row.id}`,
                cause,
              }),
          ),
        )

      const captureAbandonedSpecOpening = Effect.fn(
        "captureAbandonedSpecOpening",
      )(
        function* (workItem: WorkItemRow) {
          if (workItem.origin !== "spec_validation") return undefined
          const input = yield* Schema.decodeUnknownEffect(SpecValidationInput)(
            workItem.spec_validation_input,
          )
          // The GitHub history read is the cutoff, not the local commit.
          // A new opening after the read can qualify even while abandonment
          // is finishing. GitHub timestamps cannot order same-second events.
          if (input.spec.tracker !== "github") return undefined
          const repository = (yield* db.listRepositories).find(
            ({ id }) => id === workItem.repository_id,
          )
          if (!repository || !github.readSpecReopenEventId) {
            return yield* Effect.fail(
              new Error("No GitHub Spec history connection"),
            )
          }
          const eventId = yield* github.readSpecReopenEventId(
            {
              forge: "github",
              forgeHost: repository.forgeHost,
              projectPath: repository.projectPath,
            },
            Number(input.spec.nativeId),
          )
          return yield* Schema.encodeEffect(SpecValidationInput)({
            ...input,
            abandonedWithReopenEventId: eventId,
          })
        },
        (effect, workItem) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new AbandonSpecHistoryError({
                  workItemId: workItem.id,
                  message:
                    "Could not confirm GitHub Spec reopening history. No abandonment was recorded. Retry Abandon when GitHub is available.",
                  cause,
                }),
            ),
          ),
      )

      const loadRunningStepRunId = (workItemId: string) =>
        sql
          .unsafe<{ id: string }>(
            `SELECT id FROM step_run
             WHERE work_item_id = ? AND status = 'running' LIMIT 1`,
            [workItemId],
          )
          .pipe(
            Effect.mapError(toDatabaseError),
            Effect.map((rows) => rows[0]?.id ?? null),
          )

      const abandon = Effect.fn("WorkItemLifecycle.abandon")(function* (
        workItemId: string,
      ) {
        const remote = (yield* loadWorkItemRow(workItemId))?.remote
        if (!remote) return yield* abandonWorkItem(workItemId)
        // Ending the machine takes a while. No step may start on it meanwhile.
        const acquired = yield* Effect.sync(() => {
          if (resettingWorkItems.has(workItemId)) return false
          resettingWorkItems.add(workItemId)
          return true
        })
        if (!acquired) {
          const message =
            "Reset or Abandon is already in progress for this Work Item."
          return yield* new AbandonCleanupError({
            workItemId,
            message,
            cause: message,
          })
        }
        return yield* abandonWorkItem(workItemId).pipe(
          Effect.ensuring(
            Effect.sync(() => resettingWorkItems.delete(workItemId)),
          ),
        )
      })

      const abandonWorkItem = Effect.fnUntraced(function* (workItemId: string) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        if (
          workItem.state !== "needs_human" &&
          isTerminalWorkItemState(workItem.state)
        ) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: workItem.state,
          })
        }
        const abandonedSpecInput = yield* captureAbandonedSpecOpening(workItem)

        if (workItem.state === "needs_human") {
          const current = yield* loadWorkItemRow(workItemId)
          if (!current) {
            return yield* new WorkItemNotFoundError({ workItemId })
          }
          yield* cleanupAbandonedCheckout(current)
        } else if (workItem.remote) {
          const running = yield* loadRunningStepRunId(workItemId)
          if (running !== null)
            return yield* new WorkItemHasRunningStepError({
              workItemId,
              stepRunId: running,
            })
          yield* cleanupAbandonedCheckout(workItem)
        }

        const now = yield* Clock.currentTimeMillis
        const clearFailure = workItem.state === "needs_human"

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const abandonedRows = (yield* sql.unsafe(
                clearFailure
                  ? `UPDATE work_item
                  SET state = 'abandoned',
                      state_ready_at = ?,
                      failure_code = NULL,
                      failure_message = NULL,
                      worktree_path = NULL,
                      waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                      spec_validation_input = COALESCE(?, spec_validation_input),
                      updated_at = ?
                  WHERE id = ?
                    AND state = 'needs_human'
                    AND NOT EXISTS (
                      SELECT 1 FROM step_run
                      WHERE step_run.work_item_id = work_item.id
                        AND step_run.status = 'running'
                    )
                  RETURNING id`
                  : `UPDATE work_item
                  SET state = 'abandoned',
                      state_ready_at = ?,
                      waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                      spec_validation_input = COALESCE(?, spec_validation_input),
                      updated_at = ?
                  WHERE id = ?
                    AND state NOT IN ('complete', 'failed', 'abandoned', 'needs_human')
                    AND NOT EXISTS (
                      SELECT 1 FROM step_run
                      WHERE step_run.work_item_id = work_item.id
                        AND step_run.status = 'running'
                    )
                  RETURNING id`,
                [now, abandonedSpecInput ?? null, now, workItemId],
              )) as readonly { readonly id: string }[]

              if (!abandonedRows[0]) {
                const current = yield* loadWorkItemRow(workItemId)
                if (!current) {
                  return yield* new WorkItemNotFoundError({ workItemId })
                }
                if (
                  isTerminalWorkItemState(current.state) &&
                  current.state !== "needs_human"
                ) {
                  return yield* new WorkItemTerminalError({
                    workItemId,
                    state: current.state,
                  })
                }
                if (current.state === "needs_human" && !clearFailure) {
                  return yield* new WorkItemTerminalError({
                    workItemId,
                    state: current.state,
                  })
                }

                const runningRows = (yield* sql.unsafe(
                  `SELECT id FROM step_run
                   WHERE work_item_id = ? AND status = 'running'
                   ORDER BY queued_at DESC, rowid DESC
                   LIMIT 1`,
                  [workItemId],
                )) as readonly { readonly id: string }[]
                return yield* new WorkItemHasRunningStepError({
                  workItemId,
                  stepRunId: runningRows[0]?.id ?? "unknown",
                })
              }

              const cancelledRows = (yield* sql.unsafe(
                `UPDATE step_run
                 SET status = 'cancelled',
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = ?,
                     updated_at = ?
                 WHERE work_item_id = ? AND status = 'queued'
                 RETURNING queue_job_id`,
                [
                  now,
                  STEP_RUN_REASON.abandoned,
                  "Work Item was abandoned before the Step Run started",
                  now,
                  workItemId,
                ],
              )) as readonly { readonly queue_job_id: string | null }[]

              for (const cancelled of cancelledRows) {
                if (cancelled.queue_job_id !== null) {
                  yield* queue
                    .acknowledge(cancelled.queue_job_id)
                    .pipe(
                      Effect.catchTag("JobNotFoundError", () => Effect.void),
                    )
                }
              }

              yield* closeOpenProviderRecovery(
                sql,
                workItemId,
                now,
                "cancelled",
                queue,
              )

              if (
                workItemOriginPolicy(yield* storedOrigin(workItem.origin))
                  .recordsCiRepairAbandonSuppress
              ) {
                yield* recordCiRepairAbandonSuppress(
                  sql,
                  workItem.repository_id,
                  parseCiRepairFailingRuns(workItem.ci_repair_failing_runs),
                ).pipe(Effect.mapError(toDatabaseError))
              }
            }).pipe((mutation) =>
              applyLifecycleTransition(
                workItemId,
                "abandoned",
                mutation,
                () => true,
              ),
            ),
          )
          .pipe(
            Effect.catch((error): Effect.Effect<never, AbandonError> => {
              if (
                error instanceof WorkItemNotFoundError ||
                error instanceof WorkItemTerminalError ||
                error instanceof WorkItemHasRunningStepError ||
                error instanceof AbandonCleanupError
              ) {
                return Effect.fail(error)
              }
              if (error instanceof WorkItemLifecycleDatabaseError) {
                return Effect.fail(error)
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                ((error as { _tag: string })._tag === "AcknowledgeError" ||
                  (error as { _tag: string })._tag === "JobNotFoundError")
              ) {
                return Effect.fail(error as AcknowledgeError | JobNotFoundError)
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error as { _tag: string })._tag === "SqlError"
              ) {
                return Effect.fail(toDatabaseError(error as SqlError))
              }
              return Effect.fail(
                new WorkItemLifecycleDatabaseError({
                  message: `Unexpected transaction failure: ${String(error)}`,
                  cause: error,
                }),
              )
            }),
          )

        const abandoned = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after abandon: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* withdrawCapacityWaits(workItemId)
        yield* notifyWorkItemsChanged(abandoned.repositoryId)
        return abandoned
      })

      const mapContinueAfterHumanPrOutcomeTransactionError = (
        error: unknown,
      ): Effect.Effect<never, ContinueAfterHumanPrOutcomeError> => {
        if (
          error instanceof NeedsHumanHandoffNotEligibleError ||
          error instanceof WorkItemNotFoundError ||
          error instanceof WorkItemLifecycleDatabaseError ||
          error instanceof EnqueueError ||
          error instanceof InvalidQueueNameError
        ) {
          return Effect.fail(error)
        }
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          ((error as { _tag: string })._tag === "AcknowledgeError" ||
            (error as { _tag: string })._tag === "JobNotFoundError")
        ) {
          return Effect.fail(
            new WorkItemLifecycleDatabaseError({
              message: `Failed to acknowledge superseded Step Run jobs after merge: ${String(error)}`,
              cause: error,
            }),
          )
        }
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          (error as { _tag: string })._tag === "SqlError"
        ) {
          return Effect.fail(toDatabaseError(error as SqlError))
        }
        return Effect.fail(
          new WorkItemLifecycleDatabaseError({
            message: `Unexpected failure resuming after human merge: ${String(error)}`,
            cause: error,
          }),
        )
      }

      const continueAfterHumanPrOutcome = Effect.fn(
        "WorkItemLifecycle.continueAfterHumanPrOutcome",
      )(function* (workItemId: string, outcome: HumanPrOutcome) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        if (outcome === "closed_unmerged") {
          const latestStep = yield* loadLatestStep(workItemId)
          if (!isClosedUnmergedAbandonHandoff(workItem, latestStep)) {
            return yield* new NeedsHumanHandoffNotEligibleError({
              workItemId,
              reason:
                "Work Item is not a Decide/Merge/Resolve Needs Human handoff with a Work Item PR",
            })
          }
          return yield* abandon(workItemId).pipe(
            Effect.mapError((error): ContinueAfterHumanPrOutcomeError => {
              if (
                error instanceof WorkItemNotFoundError ||
                error instanceof AbandonCleanupError ||
                error instanceof WorkItemLifecycleDatabaseError
              ) {
                return error
              }
              return new WorkItemLifecycleDatabaseError({
                message: `Failed to abandon Needs Human Work Item after closed PR: ${String(error)}`,
                cause: error,
              })
            }),
          )
        }

        if (
          outcome === "merge_conflict" ||
          outcome === "merge_conflict_cleared"
        ) {
          const latestStep = yield* loadLatestStep(workItemId)
          const eligible =
            outcome === "merge_conflict"
              ? isMergeNeedsHumanHandoff(workItem, latestStep)
              : isResolveNeedsHumanHandoff(workItem, latestStep)
          if (!eligible) {
            return yield* new NeedsHumanHandoffNotEligibleError({
              workItemId,
              reason:
                outcome === "merge_conflict"
                  ? "Work Item is not a Decide/Merge Needs Human handoff with a Work Item PR"
                  : "Work Item is not a Resolve PR Merge Conflict Needs Human handoff with a Work Item PR",
            })
          }

          const nextState =
            outcome === "merge_conflict"
              ? ("resolve_pr_merge_conflict" as const)
              : ("watch_pr_status_checks" as const)

          const now = yield* Clock.currentTimeMillis

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const current = yield* loadWorkItemRow(workItemId)
                if (!current) {
                  return yield* new WorkItemNotFoundError({ workItemId })
                }
                const currentLatest = yield* loadLatestStep(workItemId)
                const stillEligible =
                  outcome === "merge_conflict"
                    ? isMergeNeedsHumanHandoff(current, currentLatest)
                    : isResolveNeedsHumanHandoff(current, currentLatest)
                if (!stillEligible) {
                  return yield* new NeedsHumanHandoffNotEligibleError({
                    workItemId,
                    reason:
                      "Work Item is no longer eligible for mergeability advance",
                  })
                }

                const updated = (yield* sql.unsafe(
                  `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                       failure_code = NULL,
                       failure_message = NULL,
                       updated_at = ?
                   WHERE id = ?
                     AND state = 'needs_human'
                   RETURNING id`,
                  [nextState, now, now, workItemId],
                )) as readonly { readonly id: string }[]

                if (!updated[0]) {
                  return yield* new NeedsHumanHandoffNotEligibleError({
                    workItemId,
                    reason:
                      "Work Item is no longer eligible for mergeability advance",
                  })
                }

                const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
                if (!mayEnqueue) {
                  return true
                }

                const stillActive = (yield* sql.unsafe(
                  `SELECT id FROM step_run
                   WHERE work_item_id = ?
                     AND status IN ('queued', 'running')
                   LIMIT 1`,
                  [workItemId],
                )) as readonly { readonly id: string }[]
                if (stillActive[0]) {
                  return true
                }

                yield* enqueueStepRunForWorkItem(workItemId, nextState, now)
                return true
              }).pipe((mutation) =>
                applyLifecycleTransition(
                  workItemId,
                  nextState,
                  mutation,
                  (applied) => applied === true,
                ),
              ),
            )
            .pipe(Effect.catch(mapContinueAfterHumanPrOutcomeTransactionError))

          const advanced = yield* getWorkItem(workItemId).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after mergeability advance: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(advanced.repositoryId)
          return advanced
        }

        // Merged: supersede any unfinished Work Item that owns a Work Item PR.
        if (
          workItem.state === "complete" ||
          workItem.state === "failed" ||
          workItem.state === "abandoned"
        ) {
          return yield* new NeedsHumanHandoffNotEligibleError({
            workItemId,
            reason: "Work Item is already terminal",
          })
        }
        if (workItem.pull_request_number === null) {
          return yield* new NeedsHumanHandoffNotEligibleError({
            workItemId,
            reason: "Work Item has no Work Item PR",
          })
        }
        const mergeNextState = yield* confirmedMergeNextState(workItem)
        if (
          workItem.state === "local_cleanup" ||
          workItem.state === mergeNextState
        ) {
          return yield* getWorkItem(workItemId)
        }

        yield* Effect.sync(() => mergeSupersedingWorkItems.add(workItemId))

        return yield* Effect.gen(function* () {
          // Snapshot active Step Runs before interrupt so we can label them
          // pr_merged even when in-process interrupt finishes them first.
          const supersedingStepRuns = (yield* sql
            .unsafe(
              `SELECT id, status, queue_job_id FROM step_run
               WHERE work_item_id = ?
                 AND status IN ('queued', 'running')`,
              [workItemId],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly id: string
            readonly status: string
            readonly queue_job_id: string | null
          }[]

          const activeExecutions = [...activeStepExecutions.values()].filter(
            (execution) => execution.workItemId === workItemId,
          )
          yield* Effect.forEach(
            activeExecutions,
            ({ cancel }) => Deferred.succeed(cancel, undefined),
            { discard: true },
          )
          yield* Effect.forEach(
            activeExecutions,
            ({ finished }) => Deferred.await(finished),
            { discard: true },
          )

          const now = yield* Clock.currentTimeMillis

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const current = yield* loadWorkItemRow(workItemId)
                if (!current) {
                  return yield* new WorkItemNotFoundError({ workItemId })
                }
                yield* closeOpenProviderRecovery(
                  sql,
                  workItemId,
                  now,
                  "cancelled",
                  queue,
                )
                if (
                  current.state === "complete" ||
                  current.state === "failed" ||
                  current.state === "abandoned"
                ) {
                  return yield* new NeedsHumanHandoffNotEligibleError({
                    workItemId,
                    reason: "Work Item is already terminal",
                  })
                }
                if (current.pull_request_number === null) {
                  return yield* new NeedsHumanHandoffNotEligibleError({
                    workItemId,
                    reason: "Work Item has no Work Item PR",
                  })
                }
                const origin = yield* storedOrigin(current.origin)
                const policy = workItemOriginPolicy(origin)
                const mergeNextState = policy.nextStateAfterConfirmedMerge(
                  storedIssueSource(current, origin),
                )
                if (
                  current.state === "local_cleanup" ||
                  current.state === mergeNextState
                ) {
                  return
                }

                yield* Effect.gen(function* () {
                  for (const active of supersedingStepRuns) {
                    // Label by id from the pre-interrupt snapshot. A snapshotted
                    // queued row may become interrupted if it started before
                    // cancel landed; never overwrite a terminal Effect outcome.
                    yield* sql.unsafe(
                      `UPDATE step_run
                     SET status = CASE
                           WHEN status IN ('queued', 'cancelled') THEN 'cancelled'
                           ELSE 'interrupted'
                         END,
                         finished_at = COALESCE(finished_at, ?),
                         reason_code = ?,
                         reason_message = CASE
                           WHEN status IN ('queued', 'cancelled')
                             THEN ?
                           ELSE ?
                         END,
                         updated_at = ?
                     WHERE id = ?
                       AND status IN (
                         'queued',
                         'running',
                         'interrupted',
                         'cancelled'
                       )`,
                      [
                        now,
                        STEP_RUN_REASON.prMerged,
                        "Work Item PR was merged before the Step Run started",
                        "Work Item PR was merged; Step Run superseded",
                        now,
                        active.id,
                      ],
                    )
                    if (active.queue_job_id !== null) {
                      yield* queue
                        .acknowledge(active.queue_job_id)
                        .pipe(
                          Effect.catchTag(
                            "JobNotFoundError",
                            () => Effect.void,
                          ),
                        )
                    }
                  }

                  // Catch any Step Run that became active after the snapshot.
                  yield* sql.unsafe(
                    `UPDATE step_run
                   SET status = 'interrupted',
                       finished_at = COALESCE(finished_at, ?),
                       reason_code = ?,
                       reason_message = ?,
                       updated_at = ?
                   WHERE work_item_id = ? AND status = 'running'`,
                    [
                      now,
                      STEP_RUN_REASON.prMerged,
                      "Work Item PR was merged; Step Run superseded",
                      now,
                      workItemId,
                    ],
                  )
                  const lateQueued = (yield* sql.unsafe(
                    `UPDATE step_run
                   SET status = 'cancelled',
                       finished_at = ?,
                       reason_code = ?,
                       reason_message = ?,
                       updated_at = ?
                   WHERE work_item_id = ? AND status = 'queued'
                   RETURNING queue_job_id`,
                    [
                      now,
                      STEP_RUN_REASON.prMerged,
                      "Work Item PR was merged before the Step Run started",
                      now,
                      workItemId,
                    ],
                  )) as readonly { readonly queue_job_id: string | null }[]
                  for (const cancelled of lateQueued) {
                    if (cancelled.queue_job_id !== null) {
                      yield* queue
                        .acknowledge(cancelled.queue_job_id)
                        .pipe(
                          Effect.catchTag(
                            "JobNotFoundError",
                            () => Effect.void,
                          ),
                        )
                    }
                  }

                  const mergeSummary =
                    mergeNextState === "close_issue"
                      ? linearMergeCompletionSummary(current.completion_summary)
                      : current.completion_summary
                  const updated = (yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = ?,
                       state_ready_at = ?,
                       paused = 0,
                       failure_code = NULL,
                       failure_message = NULL,
                       completion_summary = ?,
                       waiting_for_blockers = 0,
                       waiting_for_ci_repair = 0,
                       updated_at = ?
                   WHERE id = ?
                     AND state NOT IN ('complete', 'failed', 'abandoned', 'local_cleanup', ?)
                   RETURNING id`,
                    [
                      mergeNextState,
                      now,
                      mergeSummary,
                      now,
                      workItemId,
                      mergeNextState,
                    ],
                  )) as readonly { readonly id: string }[]

                  if (!updated[0]) {
                    return yield* new NeedsHumanHandoffNotEligibleError({
                      workItemId,
                      reason:
                        "Work Item is no longer eligible for merge cleanup advance",
                    })
                  }

                  // Same floor as a harness merge: the pre-merge run. The
                  // merge-commit run is newer, so its failure still starts
                  // one repair. Do this even if no Step Run can be enqueued.
                  if (policy.recordsCiRepairMergeFloor) {
                    yield* recordCiRepairMergeFloor(
                      sql,
                      current.repository_id,
                      parseCiRepairFailingRuns(current.ci_repair_failing_runs),
                    ).pipe(Effect.mapError(toDatabaseError))
                  }

                  const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
                  if (!mayEnqueue) {
                    return
                  }

                  const stillActive = (yield* sql.unsafe(
                    `SELECT id FROM step_run
                   WHERE work_item_id = ?
                     AND status IN ('queued', 'running')
                   LIMIT 1`,
                    [workItemId],
                  )) as readonly { readonly id: string }[]
                  if (stillActive[0]) {
                    return
                  }

                  yield* enqueueStepRunForWorkItem(
                    workItemId,
                    mergeNextState,
                    now,
                  )
                }).pipe((mutation) =>
                  applyLifecycleTransition(
                    workItemId,
                    mergeNextState,
                    mutation,
                    () => true,
                  ),
                )
              }),
            )
            .pipe(Effect.catch(mapContinueAfterHumanPrOutcomeTransactionError))

          const resumed = yield* getWorkItem(workItemId).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after human merge resume: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(resumed.repositoryId)
          return resumed
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => mergeSupersedingWorkItems.delete(workItemId)),
          ),
        )
      })

      const stopOneWorkItemForCompetingPrs = (
        workItemId: string,
        observation: CompetingIssueClosingPullRequestObservation,
      ) =>
        Effect.gen(function* () {
          const workItem = yield* loadWorkItemRow(workItemId)
          if (!workItem) {
            return false
          }
          if (
            workItem.state === "complete" ||
            workItem.state === "failed" ||
            workItem.state === "abandoned" ||
            workItem.state === "needs_human" ||
            workItem.state === "local_cleanup"
          ) {
            return false
          }

          yield* Effect.sync(() => competingPrStoppingWorkItems.add(workItemId))

          return yield* Effect.gen(function* () {
            const supersedingStepRuns = (yield* sql
              .unsafe(
                `SELECT id, status, queue_job_id FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')`,
                [workItemId],
              )
              .pipe(Effect.mapError(toDatabaseError))) as readonly {
              readonly id: string
              readonly status: string
              readonly queue_job_id: string | null
            }[]

            const activeExecutions = [...activeStepExecutions.values()].filter(
              (execution) => execution.workItemId === workItemId,
            )
            yield* Effect.forEach(
              activeExecutions,
              ({ cancel }) => Deferred.succeed(cancel, undefined),
              { discard: true },
            )
            yield* Effect.forEach(
              activeExecutions,
              ({ finished }) => Deferred.await(finished),
              { discard: true },
            )

            const now = yield* Clock.currentTimeMillis
            const message = formatCompetingIssueClosingPullRequestMessage(
              observation.identities.map(competingPullRequestIdentity),
            )

            const applied = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const current = yield* loadWorkItemRow(workItemId)
                  if (!current) {
                    return false
                  }
                  if (
                    current.state === "complete" ||
                    current.state === "failed" ||
                    current.state === "abandoned" ||
                    current.state === "needs_human" ||
                    current.state === "local_cleanup"
                  ) {
                    return false
                  }

                  for (const active of supersedingStepRuns) {
                    yield* sql.unsafe(
                      `UPDATE step_run
                     SET status = CASE
                           WHEN status IN ('queued', 'cancelled') THEN 'cancelled'
                           ELSE 'interrupted'
                         END,
                         finished_at = COALESCE(finished_at, ?),
                         reason_code = ?,
                         reason_message = CASE
                           WHEN status IN ('queued', 'cancelled')
                             THEN ?
                           ELSE ?
                         END,
                         updated_at = ?
                     WHERE id = ?
                       AND status IN (
                         'queued',
                         'running',
                         'interrupted',
                         'cancelled'
                       )`,
                      [
                        now,
                        STEP_RUN_REASON.native,
                        "A competing Issue-closing PR was observed before the Step Run started",
                        "A competing Issue-closing PR was observed; Step Run interrupted",
                        now,
                        active.id,
                      ],
                    )
                    if (active.queue_job_id !== null) {
                      yield* queue
                        .acknowledge(active.queue_job_id)
                        .pipe(
                          Effect.catchTag(
                            "JobNotFoundError",
                            () => Effect.void,
                          ),
                        )
                    }
                  }

                  yield* sql.unsafe(
                    `UPDATE step_run
                   SET status = 'interrupted',
                       finished_at = COALESCE(finished_at, ?),
                       reason_code = ?,
                       reason_message = ?,
                       updated_at = ?
                   WHERE work_item_id = ? AND status = 'running'`,
                    [
                      now,
                      STEP_RUN_REASON.native,
                      "A competing Issue-closing PR was observed; Step Run interrupted",
                      now,
                      workItemId,
                    ],
                  )
                  const lateQueued = (yield* sql.unsafe(
                    `UPDATE step_run
                   SET status = 'cancelled',
                       finished_at = ?,
                       reason_code = ?,
                       reason_message = ?,
                       updated_at = ?
                   WHERE work_item_id = ? AND status = 'queued'
                   RETURNING queue_job_id`,
                    [
                      now,
                      STEP_RUN_REASON.native,
                      "A competing Issue-closing PR was observed before the Step Run started",
                      now,
                      workItemId,
                    ],
                  )) as readonly { readonly queue_job_id: string | null }[]
                  for (const cancelled of lateQueued) {
                    if (cancelled.queue_job_id !== null) {
                      yield* queue
                        .acknowledge(cancelled.queue_job_id)
                        .pipe(
                          Effect.catchTag(
                            "JobNotFoundError",
                            () => Effect.void,
                          ),
                        )
                    }
                  }

                  const updated = (yield* sql.unsafe(
                    `UPDATE work_item
                   SET state = 'needs_human',
                       state_ready_at = ?,
                       paused = 0,
                       pause_before_step = NULL,
                       waiting_for_blockers = 0, waiting_for_ci_repair = 0,
                       failure_code = ?,
                       failure_message = ?,
                       updated_at = ?
                   WHERE id = ?
                     AND state NOT IN (
                       'complete',
                       'failed',
                       'abandoned',
                       'needs_human',
                       'local_cleanup'
                     )
                   RETURNING id`,
                    [
                      now,
                      "issue_closing_pull_request_unowned",
                      message,
                      now,
                      workItemId,
                    ],
                  )) as readonly { readonly id: string }[]

                  return updated[0] !== undefined
                }).pipe((mutation) =>
                  applyLifecycleTransition(
                    workItemId,
                    "needs_human",
                    mutation,
                    (didApply) => didApply === true,
                  ),
                ),
              )
              .pipe(
                Effect.mapError(
                  (error) =>
                    new WorkItemLifecycleDatabaseError({
                      message: `Failed to stop Work Item ${workItemId} for a competing Issue-closing PR: ${String(error)}`,
                      cause: error,
                    }),
                ),
              )

            return applied
          }).pipe(
            Effect.ensuring(
              Effect.sync(() =>
                competingPrStoppingWorkItems.delete(workItemId),
              ),
            ),
          )
        })

      const stopForCompetingIssueClosingPullRequests = Effect.fn(
        "WorkItemLifecycle.stopForCompetingIssueClosingPullRequests",
      )(function* (
        repositoryId: string,
        observations: readonly CompetingIssueClosingPullRequestObservation[],
      ) {
        const repositories = yield* db.listRepositories
        if (
          !repositories.some((repository) => repository.id === repositoryId)
        ) {
          return yield* new RepositoryNotFoundError({ repositoryId })
        }
        if (observations.length === 0) {
          return 0
        }

        const byIssue = new Map(
          observations.map((observation) => [
            observation.issueNumber,
            observation,
          ]),
        )
        const issueNumbers = [...byIssue.keys()]
        const placeholders = issueNumbers.map(() => "?").join(", ")
        const rows = (yield* sql
          .unsafe(
            `SELECT id, issue_number FROM work_item
             WHERE repository_id = ?
               AND origin = 'issue'
               AND issue_number IN (${placeholders})
               AND state NOT IN (
                 'complete',
                 'failed',
                 'abandoned',
                 'needs_human',
                 'local_cleanup'
               )
             ORDER BY issue_number ASC, id ASC`,
            [repositoryId, ...issueNumbers],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly id: string
          readonly issue_number: number
        }[]

        let stopped = 0
        for (const row of rows) {
          const observation = byIssue.get(row.issue_number)
          if (
            observation === undefined ||
            observation.identities.length === 0
          ) {
            continue
          }
          const applied = yield* stopOneWorkItemForCompetingPrs(
            row.id,
            observation,
          )
          if (applied) {
            stopped += 1
          }
        }

        if (stopped > 0) {
          yield* notifyWorkItemsChanged(repositoryId)
        }
        return stopped
      })

      const reset = Effect.fn("WorkItemLifecycle.reset")(function* (
        workItemId: string,
      ) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        const acquired = yield* Effect.sync(() => {
          if (resettingWorkItems.has(workItemId)) return false
          resettingWorkItems.add(workItemId)
          return true
        })
        if (!acquired) {
          const message = "Reset is already in progress for this Work Item."
          return yield* new ResetCleanupError({
            workItemId,
            message,
            cause: message,
          })
        }

        return yield* Effect.gen(function* () {
          const activeExecutions = [...activeStepExecutions.values()].filter(
            (execution) => execution.workItemId === workItemId,
          )
          yield* Effect.forEach(
            activeExecutions,
            ({ cancel }) => Deferred.succeed(cancel, undefined),
            { discard: true },
          )
          yield* Effect.forEach(
            activeExecutions,
            ({ finished }) => Deferred.await(finished),
            { discard: true },
          )

          const currentWorkItem = yield* loadWorkItemRow(workItemId)
          if (!currentWorkItem) {
            return yield* new WorkItemNotFoundError({ workItemId })
          }

          const cleanupContext = toLifecycleStepContext(currentWorkItem)
          const cleanupFailed = (cause: unknown) =>
            new ResetCleanupError({
              workItemId,
              message: currentWorkItem.remote
                ? `Reset is not finished and kept the Work Item. ${conciseMessage(cause, "Remote cleanup failed.")} Reset again to retry.`
                : `Failed to remove worktree for Work Item ${workItemId}`,
              cause,
            })
          // First, so that nothing below can leave the machine running.
          if (currentWorkItem.remote)
            yield* steps
              .localCleanup(cleanupContext)
              .pipe(Effect.mapError(cleanupFailed))

          const target =
            currentWorkItem.pending_implement_stop == null
              ? null
              : yield* decodePendingImplementStop(
                  currentWorkItem.pending_implement_stop,
                ).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ResetCleanupError({
                        workItemId,
                        message:
                          "Cannot read the pending OpenCode stop record. Reset kept the worktree.",
                        cause,
                      }),
                  ),
                )
          if (
            target &&
            "backend" in target &&
            target.backend !== currentWorkItem.agent_backend
          )
            return yield* new ResetCleanupError({
              workItemId,
              message:
                "Cannot verify the saved Implement backend. Reset kept the worktree.",
              cause: "Implement backend mismatch",
            })
          // A locally checkpointed result has no attached OpenCode process to revoke.
          if (target && !("backend" in target)) {
            const cwd = cleanupContext.worktreePath
            const guidance =
              "invocation" in target
                ? "pid" in target.invocation
                  ? `Stop process ${target.invocation.pid} if it is still running, then retry Reset.`
                  : `Check the Harness systemd user service and invocation ${target.invocation.unit}, then retry Reset.`
                : target.queuedPromptId === undefined
                  ? "Check the original OpenCode server, stop that session if active, then retry Reset."
                  : `Check the original OpenCode server, cancel queued prompt ${target.queuedPromptId} if present, stop the session if active, then retry Reset.`
            const cannotVerify = `Could not confirm that OpenCode session ${target.sessionId} stopped. ${guidance}`
            const verify = activeAgentBackend.verifyImplementStopped
            if (
              // A handler we just cancelled had the chance to prove its own
              // stop. Do not use an idle snapshot to override an unresolved
              // submission/interrupt from this same attempt.
              activeExecutions.length > 0 ||
              cwd === null ||
              verify === undefined ||
              currentWorkItem.agent_backend !== "opencode"
            ) {
              return yield* new ResetCleanupError({
                workItemId,
                message: cannotVerify,
                cause: cannotVerify,
              })
            }
            yield* verify("opencode", { ...target, cwd }).pipe(
              Effect.mapError(
                (cause) =>
                  new ResetCleanupError({
                    workItemId,
                    message: cannotVerify,
                    cause,
                  }),
              ),
            )
          }

          yield* steps
            .removeWorktree(cleanupContext)
            .pipe(
              Effect.mapError((cause) =>
                isGitHubThrottledError(cause) ? cause : cleanupFailed(cause),
              ),
            )

          const now = yield* Clock.currentTimeMillis

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const current = yield* loadWorkItemRow(workItemId)
                if (!current) {
                  return yield* new WorkItemNotFoundError({ workItemId })
                }

                const activeJobs = (yield* sql.unsafe(
                  `SELECT id, status, queue_job_id FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')`,
                  [workItemId],
                )) as readonly {
                  readonly id: string
                  readonly status: string
                  readonly queue_job_id: string | null
                }[]

                yield* sql.unsafe(
                  `UPDATE step_run
                 SET status = 'interrupted',
                     finished_at = COALESCE(finished_at, ?),
                     reason_code = ?,
                     reason_message = ?,
                     updated_at = ?
                 WHERE work_item_id = ? AND status = 'running'`,
                  [
                    now,
                    STEP_RUN_REASON.reset,
                    "Work Item was reset while the Step Run was Running",
                    now,
                    workItemId,
                  ],
                )

                yield* sql.unsafe(
                  `UPDATE step_run
                 SET status = 'cancelled',
                     finished_at = ?,
                     reason_code = ?,
                     reason_message = ?,
                     updated_at = ?
                 WHERE work_item_id = ? AND status = 'queued'`,
                  [
                    now,
                    STEP_RUN_REASON.reset,
                    "Work Item was reset before the Step Run started",
                    now,
                    workItemId,
                  ],
                )

                for (const active of activeJobs) {
                  if (active.queue_job_id !== null) {
                    yield* queue
                      .acknowledge(active.queue_job_id)
                      .pipe(
                        Effect.catchTag("JobNotFoundError", () => Effect.void),
                      )
                  }
                }

                if (
                  workItemOriginPolicy(yield* storedOrigin(current.origin))
                    .recordsCiRepairAbandonSuppress
                ) {
                  yield* recordCiRepairAbandonSuppress(
                    sql,
                    current.repository_id,
                    parseCiRepairFailingRuns(current.ci_repair_failing_runs),
                  ).pipe(Effect.mapError(toDatabaseError))
                }

                yield* settleProviderRecoveryCooldown({
                  sql,
                  queue,
                  workItemId,
                  now,
                  outcome: "cancelled",
                  maxWaitMs: yield* readProviderRecoveryMaxWaitMs(sql),
                })
                yield* sql.unsafe(
                  `DELETE FROM step_run WHERE work_item_id = ?`,
                  [workItemId],
                )
                yield* sql.unsafe(`DELETE FROM work_item WHERE id = ?`, [
                  workItemId,
                ])
              }),
            )
            .pipe(
              Effect.catch((error): Effect.Effect<never, ResetError> => {
                if (error instanceof WorkItemNotFoundError) {
                  return Effect.fail(error)
                }
                if (error instanceof WorkItemLifecycleDatabaseError) {
                  return Effect.fail(error)
                }
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  ((error as { _tag: string })._tag === "AcknowledgeError" ||
                    (error as { _tag: string })._tag === "JobNotFoundError")
                ) {
                  return Effect.fail(
                    error as AcknowledgeError | JobNotFoundError,
                  )
                }
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  (error as { _tag: string })._tag === "SqlError"
                ) {
                  return Effect.fail(toDatabaseError(error as SqlError))
                }
                return Effect.fail(
                  new WorkItemLifecycleDatabaseError({
                    message: `Unexpected transaction failure: ${String(error)}`,
                    cause: error,
                  }),
                )
              }),
            )

          yield* notifyWorkItemsChanged(workItem.repository_id)
          return workItem.id as WorkItemId
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => resettingWorkItems.delete(workItemId)),
          ),
        )
      })

      const retry = Effect.fn("WorkItemLifecycle.retry")(function* (
        workItemId: string,
        options?: RetryOptions,
      ) {
        const workItem = yield* loadWorkItemRow(workItemId)
        if (!workItem) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }

        const recoverableStatusCheckFailure =
          workItem.state === "failed" &&
          workItem.failure_code === "pr_status_checks_unresolved"

        const latestRows = (yield* sql
          .unsafe(
            `SELECT ${STEP_RUN_SELECT_COLUMNS}
             FROM step_run
             WHERE work_item_id = ?
             ORDER BY queued_at DESC, rowid DESC
             LIMIT 1`,
            [workItemId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly StepRunRow[]
        const latest = latestRows[0]
        const retryIssues = yield* db.listIssues(workItem.repository_id, {
          includeBacklog: true,
        })
        const retryHasActive = yield* loadHasActiveStepRun(workItemId)
        if (
          yield* parkedAttentionEligibilityFromRow(
            workItem,
            latest ?? null,
            retryHasActive,
            retryIssues,
          )
        ) {
          if (options?.autonomous !== undefined) {
            return yield* new RetryNotEligibleError({
              workItemId,
              reason: "issue_no_longer_relevant",
            })
          }
          return yield* advanceParkedAttentionWhenIssueNoLongerRelevant(
            workItemId,
          )
        }
        const decisionNeededHandoff =
          workItem.state === "needs_human" &&
          (workItem.failure_code === DECISION_NEEDED_FAILURE_CODE ||
            isDecisionNeededReason(latest?.reason_code))
        const retryableInvestigateNeedsHuman =
          workItem.state === "needs_human" &&
          !decisionNeededHandoff &&
          latest?.step === "investigate_pr_status_checks" &&
          latest.status === "succeeded"
        const retryableReviewFixLimitNeedsHuman =
          workItem.state === "needs_human" &&
          !decisionNeededHandoff &&
          latest?.step === "review" &&
          latest.status === "succeeded"
        const retryableMissingSuccessfulChecksNeedsHuman =
          workItem.state === "needs_human" &&
          !decisionNeededHandoff &&
          latest?.status === "succeeded" &&
          latest.reason_code === STEP_RUN_REASON.missingSuccessfulChecks
        const retryableNeedsHumanHandoff =
          retryableInvestigateNeedsHuman ||
          retryableReviewFixLimitNeedsHuman ||
          retryableMissingSuccessfulChecksNeedsHuman

        // Narrow, reason-gated exception for a Work Item Failed specifically
        // because its tracked Issue was found closed or missing (with no PR
        // owned yet — the owned-PR case Pauses instead of Failing). Revalidate
        // the Issue's live state; only an Issue confirmed open/present again
        // makes the Work Item retryable. Any other terminal reason, or the
        // Issue still closed/missing, is unaffected.
        const issueClosedOrMissingFailure =
          workItemOriginPolicy(yield* storedOrigin(workItem.origin))
            .retriesWhenIssueClosedOrMissing &&
          workItem.state === "failed" &&
          (workItem.failure_code === "issue_not_found" ||
            workItem.failure_code === "issue_not_open")
        const issueRevalidation =
          issueClosedOrMissingFailure && workItem.issue_number !== null
            ? yield* revalidateIssue(
                workItem.repository_id,
                workItem.issue_number,
                workItem.issue_native_id,
                workItem.issue_tracker,
              )
            : null
        // Resume where the lifecycle left off: if the last Step Run succeeded
        // and only the post-step Issue revalidation blocked progress, advance
        // to the step that would have run next; if the last Step Run itself
        // failed (e.g. Close Issue's own eligibility check), retry that same
        // step; a held-for-blockers Work Item never ran a Step Run at all, so
        // resume at the very first operational step.
        //
        // Assess Changes, Commit, and Review have a branchy successful outcome
        // (Assess Changes / Commit: has-changes vs. NO_CHANGES -> Close Issue;
        // Review: accepted vs. needs_human) that Issue revalidation's terminal
        // Failed transition does not preserve. Guessing the linear default next
        // step here could silently skip Close Issue for a NO_CHANGES outcome,
        // or worse, bypass a needs_human human-review gate straight into
        // Commit. Re-run the Step itself instead, so it re-derives the correct
        // branch once the Issue is confirmed reopened.
        const issueClosedOrMissingResumeStep: OperationalLifecycleStep | null =
          !issueClosedOrMissingFailure
            ? null
            : latest === undefined
              ? "create_worktree"
              : latest.status !== "succeeded" ||
                  BRANCHY_SUCCESS_OUTCOME_STEPS.has(latest.step)
                ? latest.step
                : ((): OperationalLifecycleStep | null => {
                    const next = nextOperationalStep(latest.step)
                    return next === "complete" ? null : next
                  })()
        const retryableIssueClosedOrMissingFailure =
          issueClosedOrMissingFailure &&
          issueClosedOrMissingResumeStep !== null &&
          issueRevalidation?.ok === true

        if (
          isTerminalWorkItemState(workItem.state) &&
          !recoverableStatusCheckFailure &&
          !retryableNeedsHumanHandoff &&
          !retryableIssueClosedOrMissingFailure
        ) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: workItem.state,
          })
        }

        const explicitPausedIdleRetryableNeedsHuman =
          workItem.paused &&
          retryableNeedsHumanHandoff &&
          !retryHasActive &&
          options?.autonomous === undefined
        if (workItem.paused && !explicitPausedIdleRetryableNeedsHuman) {
          return yield* new RetryNotEligibleError({
            workItemId,
            reason: "paused",
          })
        }

        // The operator has been told what is lost, so this Retry may replace the
        // checkout. A pull request may no longer need one: watch it first.
        const checkoutLost =
          !isTerminalWorkItemState(workItem.state) &&
          latest?.status === "failed" &&
          latest.reason_code === STEP_RUN_REASON.remoteCheckoutLost

        const pendingStep: OperationalLifecycleStep = checkoutLost
          ? workItem.pull_request_number === null
            ? "create_worktree"
            : "watch_pr_status_checks"
          : recoverableStatusCheckFailure
            ? "watch_pr_status_checks"
            : retryableInvestigateNeedsHuman
              ? "investigate_pr_status_checks"
              : retryableReviewFixLimitNeedsHuman
                ? "review"
                : retryableMissingSuccessfulChecksNeedsHuman
                  ? "watch_pr_status_checks"
                  : retryableIssueClosedOrMissingFailure
                    ? (issueClosedOrMissingResumeStep as OperationalLifecycleStep)
                    : (workItem.state as OperationalLifecycleStep)

        const activeRows = (yield* sql
          .unsafe(
            `SELECT ${STEP_RUN_SELECT_COLUMNS}
           FROM step_run
           WHERE work_item_id = ?
             AND status IN ('queued', 'running')
           ORDER BY queued_at DESC, rowid DESC
           LIMIT 1`,
            [workItemId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly StepRunRow[]

        const active = activeRows[0]
        if (active) {
          return yield* new ActiveStepRunExistsError({
            workItemId,
            stepRunId: active.id,
            status: active.status,
          })
        }

        if (
          !checkoutLost &&
          !recoverableStatusCheckFailure &&
          !retryableNeedsHumanHandoff &&
          !retryableIssueClosedOrMissingFailure
        ) {
          const latestPendingRows = (yield* sql
            .unsafe(
              `SELECT ${STEP_RUN_SELECT_COLUMNS}
             FROM step_run
             WHERE work_item_id = ?
               AND step = ?
             ORDER BY queued_at DESC, rowid DESC
             LIMIT 1`,
              [workItemId, pendingStep],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly StepRunRow[]

          const latest = latestPendingRows[0]
          if (!latest) {
            return yield* new RetryNotEligibleError({
              workItemId,
              reason: "no_prior_step_run",
            })
          }

          if (latest.status !== "failed" && latest.status !== "interrupted") {
            return yield* new RetryNotEligibleError({
              workItemId,
              reason: `latest_status_${latest.status}`,
            })
          }
        }

        const autonomous = options?.autonomous
        if (
          autonomous !== undefined &&
          latest?.status === "interrupted" &&
          latest.reason_code === STEP_RUN_REASON.paused
        ) {
          return yield* new RetryNotEligibleError({
            workItemId,
            reason: "paused",
          })
        }
        if (
          autonomous !== undefined &&
          latest?.reason_code === STEP_RUN_REASON.forgeAuthRejected
        ) {
          return yield* new RetryNotEligibleError({
            workItemId,
            reason: STEP_RUN_REASON.forgeAuthRejected,
          })
        }
        if (autonomous !== undefined && checkoutLost) {
          return yield* new RetryNotEligibleError({
            workItemId,
            reason: STEP_RUN_REASON.remoteCheckoutLost,
          })
        }
        if (autonomous !== undefined) {
          if (
            !Number.isInteger(autonomous.maxRetries) ||
            autonomous.maxRetries < 0
          ) {
            return yield* new InvalidAutonomousRetryLimitError({
              maxRetries: autonomous.maxRetries,
              message: "maxAutonomousRetries must be a non-negative integer",
            })
          }
          const hold = providerHoldRetryAtMs(latest?.reason_detail ?? null)
          const holdNow = yield* Clock.currentTimeMillis
          if (hold !== null && hold > holdNow) {
            return yield* new AutonomousRetryDeferredError({
              workItemId,
              retryAt: hold,
            })
          }
        }

        const now = yield* Clock.currentTimeMillis

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (
                checkoutLost ||
                recoverableStatusCheckFailure ||
                retryableNeedsHumanHandoff ||
                retryableIssueClosedOrMissingFailure
              ) {
                const newerRows = (yield* sql.unsafe(
                  `SELECT newer.id
                   FROM work_item AS current
                   JOIN work_item AS newer
                     ON newer.repository_id = current.repository_id
                    AND newer.origin = 'issue'
                    AND current.origin = 'issue'
                    AND newer.issue_number = current.issue_number
                   WHERE current.id = ?
                     AND newer.id != current.id
                     AND (
                       newer.created_at > current.created_at
                       OR (
                         newer.created_at = current.created_at
                         AND newer.rowid > current.rowid
                       )
                     )
                   ORDER BY newer.created_at ASC, newer.rowid ASC
                   LIMIT 1`,
                  [workItemId],
                )) as readonly { readonly id: string }[]
                if (newerRows.length > 0) {
                  return yield* new RetryNotEligibleError({
                    workItemId,
                    reason: "newer_work_item_exists",
                  })
                }

                // Retryable unresolved-check failures may predate Check-Start
                // Anchor columns; give them a conservative anchor before Watch.
                yield* sql.unsafe(
                  `UPDATE work_item
               SET state = ?,
                   state_ready_at = ?,
                   failure_code = NULL,
                   failure_message = NULL,
                   paused = 0,
                   check_start_anchor_at = CASE
                     WHEN ? = 1 AND check_start_anchor_at IS NULL THEN ?
                     ELSE check_start_anchor_at
                   END,
                   updated_at = ?
               WHERE id = ?`,
                  [
                    pendingStep,
                    now,
                    recoverableStatusCheckFailure ? 1 : 0,
                    now,
                    now,
                    workItemId,
                  ],
                )
              }

              if (
                retryableInvestigateNeedsHuman &&
                latest !== undefined &&
                latest.finished_at !== null
              ) {
                yield* sql.unsafe(
                  `UPDATE pr_status_check
               SET handled_at = NULL, handled_by_step_run_id = NULL, updated_at = ?
               WHERE work_item_id = ? AND handled_by_step_run_id = ?`,
                  [now, workItemId, latest.id],
                )
              }

              if (autonomous !== undefined) {
                const used = yield* countAutonomousRetryPermits(
                  workItemId,
                  pendingStep,
                )
                if (used >= autonomous.maxRetries) {
                  return yield* new AutonomousRetryLimitReachedError({
                    workItemId,
                    used,
                    max: autonomous.maxRetries,
                  })
                }
              }

              const retryRow = yield* loadWorkItemRow(workItemId)
              if (
                retryRow !== null &&
                (yield* shouldHoldMergeForCiRepair({
                  workItemId,
                  repositoryId: retryRow.repository_id,
                  state: pendingStep,
                }))
              ) {
                yield* applyCiRepairMergeHold(workItemId, now)
                if (autonomous !== undefined) {
                  yield* setPendingAutonomousRetry(workItemId, true, now)
                }
                return
              }

              // Re-check inside the transaction. A Provider Recovery wake can
              // enqueue between the earlier read and this write; the unique
              // active Step Run index must not be the only guard.
              const activeBeforeRetry = (yield* sql.unsafe(
                `SELECT id, status FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')
                 LIMIT 1`,
                [workItemId],
              )) as readonly {
                readonly id: string
                readonly status: "queued" | "running"
              }[]
              if (activeBeforeRetry[0]) {
                return yield* new ActiveStepRunExistsError({
                  workItemId,
                  stepRunId: activeBeforeRetry[0].id,
                  status: activeBeforeRetry[0].status,
                })
              }

              if (
                pendingStep === "implement" &&
                workItem.pending_implement_stop != null
              ) {
                // A concurrent Retry can finish between the earlier read and
                // this transaction, leaving no active Step Run to collide with.
                const [current] = yield* sql.unsafe<{ id: string }>(
                  `SELECT id FROM step_run WHERE work_item_id = ?
                   ORDER BY queued_at DESC, rowid DESC LIMIT 1`,
                  [workItemId],
                )
                if (
                  retryRow?.state !== "implement" ||
                  retryRow.pending_implement_stop !==
                    workItem.pending_implement_stop ||
                  current?.id !== latest?.id
                ) {
                  return yield* new RetryNotEligibleError({
                    workItemId,
                    reason: "implement_retry_superseded",
                  })
                }
              }

              yield* supersedeProviderRecoveryWake(sql, workItemId, now)
              yield* noteManualRecoveryProbe({ sql, workItemId, now })

              const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
              if (!mayEnqueue) {
                if (autonomous !== undefined) {
                  yield* setPendingAutonomousRetry(workItemId, true, now)
                }
                return
              }

              yield* enqueueStepRunForWorkItem(workItemId, pendingStep, now)
              if (autonomous !== undefined) {
                yield* insertAutonomousRetryPermit(workItemId, pendingStep, now)
                yield* setPendingAutonomousRetry(workItemId, false, now)
              } else {
                yield* consumeAutonomousRetryIfPending(
                  workItemId,
                  pendingStep,
                  now,
                )
              }

              yield* sql.unsafe(
                `UPDATE work_item
               SET updated_at = ?
               WHERE id = ?`,
                [now, workItemId],
              )
            }).pipe((mutation) =>
              checkoutLost ||
              recoverableStatusCheckFailure ||
              retryableNeedsHumanHandoff ||
              retryableIssueClosedOrMissingFailure
                ? applyLifecycleTransition(
                    workItemId,
                    pendingStep,
                    mutation,
                    () => true,
                  )
                : mutation,
            ),
          )
          .pipe(
            Effect.catch((error): Effect.Effect<never, RetryError> => {
              if (error instanceof WorkItemLifecycleDatabaseError) {
                return Effect.fail(error)
              }
              if (error instanceof EnqueueError) {
                return Effect.fail(error)
              }
              if (error instanceof InvalidQueueNameError) {
                return Effect.fail(error)
              }
              if (error instanceof AutonomousRetryLimitReachedError) {
                return Effect.fail(error)
              }
              if (error instanceof RetryNotEligibleError) {
                return Effect.fail(error)
              }
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error as { _tag: string })._tag === "SqlError"
              ) {
                const sqlError = error as SqlError
                if (isActiveStepRunUniqueViolation(sqlError)) {
                  return Effect.gen(function* () {
                    const conflict = (yield* sql
                      .unsafe(
                        `SELECT id, status FROM step_run
                       WHERE work_item_id = ?
                         AND status IN ('queued', 'running')
                       ORDER BY queued_at DESC, rowid DESC
                       LIMIT 1`,
                        [workItemId],
                      )
                      .pipe(Effect.mapError(toDatabaseError))) as readonly {
                      id: string
                      status: string
                    }[]
                    const row = conflict[0]
                    return yield* new ActiveStepRunExistsError({
                      workItemId,
                      stepRunId: row?.id ?? "unknown",
                      status: row?.status ?? "queued",
                    })
                  })
                }
                return Effect.fail(toDatabaseError(sqlError))
              }
              return Effect.fail(
                new WorkItemLifecycleDatabaseError({
                  message: `Unexpected transaction failure: ${String(error)}`,
                  cause: error,
                }),
              )
            }),
          )

        const retried = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after retry: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* notifyWorkItemsChanged(retried.repositoryId)
        return retried
      })

      const resumeInto = (
        workItemId: string,
        step: "implement" | "decide_pr_merge" | "validate_spec",
        answer: string | undefined,
        specWaiver?: SpecWaiverConfirmation,
      ) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // The state change and the Step Run insert commit together.
          // A failure after clearing the handoff must not leave the target step
          // with no Step Run and no way back to the handoff.
          yield* sql
            .withTransaction(
              applyLifecycleTransition(
                workItemId,
                step,
                Effect.gen(function* () {
                  const activeBeforeResume = (yield* sql.unsafe(
                    `SELECT id FROM step_run
                     WHERE work_item_id = ?
                       AND status IN ('queued', 'running')
                     LIMIT 1`,
                    [workItemId],
                  )) as readonly { readonly id: string }[]
                  if (activeBeforeResume[0]) {
                    return false
                  }
                  const parked = (yield* sql.unsafe(
                    `SELECT failure_message FROM work_item
                     WHERE id = ? AND state = 'needs_human'
                     LIMIT 1`,
                    [workItemId],
                  )) as readonly {
                    readonly failure_message: string | null
                  }[]
                  if (parked.length === 0) {
                    return false
                  }
                  const recordedReason = parked[0]?.failure_message ?? null
                  let confirmedSpecInput: string | undefined
                  if (specWaiver !== undefined) {
                    const [handoff] = yield* sql.unsafe<{
                      id: string
                      reason_detail: string | null
                      spec_validation_input: string
                    }>(
                      `SELECT s.id, s.reason_detail, w.spec_validation_input
                        FROM step_run s JOIN work_item w ON w.id = s.work_item_id
                        WHERE w.id = ? AND s.step = 'validate_spec'
                          AND s.status = 'succeeded' AND s.reason_code = ?
                        ORDER BY s.finished_at DESC, s.rowid DESC LIMIT 1`,
                      [workItemId, STEP_RUN_REASON.decisionNeeded],
                    )
                    const invalid = new ResumeNotEligibleError({
                      workItemId,
                      reason: "invalid_spec_waiver_confirmation",
                    })
                    if (
                      step !== "validate_spec" ||
                      handoff?.id !== specWaiver.stepRunId
                    )
                      return yield* invalid
                    const input = yield* Schema.decodeUnknownEffect(
                      SpecValidationInput,
                    )(handoff.spec_validation_input)
                    const options = readSpecWaiverOptions(handoff.reason_detail)
                    const ids = new Set(specWaiver.requirementIds)
                    const selected = options.filter(({ requirementId }) =>
                      ids.has(requirementId),
                    )
                    if (ids.size === 0 || selected.length !== ids.size)
                      return yield* invalid
                    confirmedSpecInput = yield* Schema.encodeEffect(
                      SpecValidationInput,
                    )({
                      ...input,
                      confirmedWaivers: [
                        ...(input.confirmedWaivers ?? []),
                        ...selected.map((option) => ({
                          ...option,
                          stepRunId: handoff.id,
                        })),
                      ],
                    })
                  }
                  const updated = (yield* sql.unsafe(
                    `UPDATE work_item
                     SET state = ?,
                         state_ready_at = ?,
                         failure_code = NULL,
                         failure_message = NULL,
                         resume_answer = ?,
                         paused = 0,
                         updated_at = ?
                      WHERE id = ? AND state = 'needs_human'
                        AND (? != 'validate_spec' OR (
                          origin = 'spec_validation' AND failure_code = ?
                          AND session_id IS NOT NULL
                        ))
                      RETURNING id`,
                    [
                      step,
                      now,
                      answer?.trim() ? answer : null,
                      now,
                      workItemId,
                      step,
                      DECISION_NEEDED_FAILURE_CODE,
                    ],
                  )) as readonly { readonly id: string }[]
                  if (updated.length === 0) {
                    return false
                  }
                  if (confirmedSpecInput !== undefined) {
                    yield* sql.unsafe(
                      "UPDATE work_item SET spec_validation_input = ? WHERE id = ?",
                      [confirmedSpecInput, workItemId],
                    )
                  }
                  if (
                    step === "decide_pr_merge" &&
                    recordedReason !== null &&
                    recordedReason.trim() !== ""
                  ) {
                    yield* sql.unsafe(
                      `UPDATE step_run
                       SET reason_message = ?, updated_at = ?
                       WHERE id = (
                         SELECT id FROM step_run
                         WHERE work_item_id = ?
                           AND step = 'decide_pr_merge'
                           AND status = 'succeeded'
                           AND (reason_message IS NULL OR TRIM(reason_message) = '')
                         ORDER BY finished_at DESC, rowid DESC
                         LIMIT 1
                       )`,
                      [recordedReason, now, workItemId],
                    )
                  }
                  const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
                  if (mayEnqueue) {
                    yield* enqueueStepRunForWorkItem(workItemId, step, now)
                  }
                  return true
                }),
                (applied) => applied,
              ),
            )
            .pipe(
              Effect.catch((error): Effect.Effect<boolean, ResumeError> => {
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  (error as { _tag: string })._tag === "SqlError" &&
                  isActiveStepRunUniqueViolation(error as SqlError)
                ) {
                  return Effect.succeed(false)
                }
                if (error instanceof WorkItemLifecycleDatabaseError) {
                  return Effect.fail(error)
                }
                if (error instanceof ResumeNotEligibleError) {
                  return Effect.fail(error)
                }
                if (error instanceof EnqueueError) {
                  return Effect.fail(error)
                }
                if (error instanceof InvalidQueueNameError) {
                  return Effect.fail(error)
                }
                return Effect.fail(
                  new WorkItemLifecycleDatabaseError({
                    message: `Unexpected resume failure: ${String(error)}`,
                    cause: error,
                  }),
                )
              }),
            )

          const resumed = yield* getWorkItem(workItemId).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after resume: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(resumed.repositoryId)
          return resumed
        })

      const resume = Effect.fn("WorkItemLifecycle.resume")(function* (
        workItemId: string,
        specWaiver?: SpecWaiverConfirmation,
        answer?: string,
      ) {
        const current = yield* getWorkItem(workItemId)
        const decisionRun = [...current.stepRuns]
          .reverse()
          .find(
            (stepRun) =>
              stepRun.status === "succeeded" &&
              isDecisionNeededReason(stepRun.reasonCode),
          )
        const decisionTarget =
          decisionRun && decisionResumeTarget(decisionRun.step)
        const decisionApplied =
          decisionRun !== undefined &&
          current.stepRuns.some(
            (stepRun) =>
              stepRun.step === decisionTarget &&
              stepRun.status === "succeeded" &&
              !isDecisionNeededReason(stepRun.reasonCode) &&
              stepRun.finishedAt !== null &&
              decisionRun.finishedAt !== null &&
              stepRun.finishedAt.getTime() > decisionRun.finishedAt.getTime(),
          )
        const openDecision = decisionRun !== undefined && !decisionApplied
        const active = current.stepRuns.find(
          (stepRun) =>
            stepRun.status === "queued" || stepRun.status === "running",
        )
        const parkedForDecision =
          current.state === "needs_human" &&
          (current.failureCode === DECISION_NEEDED_FAILURE_CODE || openDecision)
        if (
          specWaiver !== undefined &&
          (!parkedForDecision ||
            current.origin !== "spec_validation" ||
            decisionTarget !== "validate_spec" ||
            decisionRun?.id !== specWaiver.stepRunId ||
            active !== undefined)
        ) {
          return yield* new ResumeNotEligibleError({
            workItemId,
            reason: "invalid_spec_waiver_confirmation",
          })
        }
        const mergeHandoff = isMergeAssessmentResumeHandoff(current)
        const latestSucceeded = current.stepRuns.reduce<
          (typeof current.stepRuns)[number] | undefined
        >((latest, stepRun) => {
          if (stepRun.status !== "succeeded" || stepRun.finishedAt === null) {
            return latest
          }
          if (
            latest?.finishedAt == null ||
            stepRun.finishedAt.getTime() >= latest.finishedAt.getTime()
          ) {
            return stepRun
          }
          return latest
        }, undefined)
        // Same boundary as the continuation prompt: only a Resume leaves
        // Decide PR Merge as the latest succeeded step. An ordinary in-flight
        // reassessment must be rejected, not treated as a duplicate Resume.
        const mergeResumeInProgress =
          latestSucceeded?.step === "decide_pr_merge" &&
          current.state === "decide_pr_merge" &&
          active !== undefined
        const resumeInProgress =
          openDecision &&
          current.state === decisionTarget &&
          (decisionTarget === "validate_spec" || active !== undefined)
        if ((mergeHandoff && active !== undefined) || mergeResumeInProgress) {
          return current
        }
        if ((parkedForDecision && active !== undefined) || resumeInProgress) {
          return current
        }
        if (mergeHandoff) {
          return yield* resumeInto(workItemId, "decide_pr_merge", answer)
        }
        if (
          !parkedForDecision ||
          (current.origin === "spec_validation" &&
            (decisionTarget !== "validate_spec" || current.sessionId === null))
        ) {
          return yield* new ResumeNotEligibleError({
            workItemId,
            reason: "not_decision_needed",
          })
        }
        return yield* resumeInto(
          workItemId,
          decisionTarget ?? "implement",
          answer,
          specWaiver,
        )
      })

      const requireRemoteExecution = (
        repositoryId: string,
        tracker: string | null,
      ) =>
        Effect.gen(function* () {
          const unavailable = (message: string) =>
            new RemoteExecutionUnavailableError({ message })
          if ((yield* db.getConfig).remoteExecution === undefined) {
            return yield* unavailable(
              "Start the Harness with --experimental and configure AWS MicroVM execution in Harness Settings.",
            )
          }
          if (tracker !== "github") {
            return yield* unavailable(
              "Implement Remotely requires GitHub as the Repository's Issue Tracker.",
            )
          }
          if (steps.requireRemoteCheckout === undefined) {
            return yield* unavailable("Remote execution is not available.")
          }
          yield* steps.requireRemoteCheckout(repositoryId)
        })

      const createWorkItem = (
        repositoryId: string,
        nativeId: string,
        options: {
          readonly pauseBeforeStep: OperationalLifecycleStep | null
          readonly mergeMode?: MergeMode
          readonly executionProfile?: ExplicitWorkItemExecutionProfile
          readonly autoMergeOverride?: boolean | null
          readonly ciRepair?: boolean
          readonly remote?: boolean
        },
      ): Effect.Effect<WorkItemRecord, ImplementNowError> =>
        Effect.gen(function* () {
          const repository = (yield* db.listRepositories).find(
            ({ id }) => id === repositoryId,
          )
          const issues = yield* db.listIssues(repositoryId)
          const matches = findLiveIssuesForStart(
            issues,
            liveIssueTracker(repository),
            nativeId,
          )
          if (matches.length > 1) {
            return yield* new IssueIdentityAmbiguousError({
              repositoryId,
              issueNumber: errorIssueNumber(nativeId),
              message: ambiguousStartMessage(nativeId, matches.length),
            })
          }
          const issue = matches[0]
          const currentIssue = currentIssuePredicateInput(issue)
          const implementable = evaluateImplementableIssue(currentIssue)
          const issueNumber = errorIssueNumber(nativeId, issue?.issueNumber)
          switch (implementable._tag) {
            case "issue_missing":
              return yield* new IssueNotFoundError({
                repositoryId,
                issueNumber,
                nativeId,
              })
            case "issue_not_open":
              return yield* new IssueNotOpenError({
                repositoryId,
                issueNumber,
                state: implementable.state,
              })
            case "issue_not_leaf":
              return yield* new ParentIssueError({
                repositoryId,
                issueNumber,
              })
            case "issue_blocked":
              return yield* new IssueBlockedError({
                repositoryId,
                issueNumber,
                blockerCount: implementable.blockerCount,
              })
          }
          const matchedIssue = Option.getOrThrow(Option.fromNullishOr(issue))
          const issueSource = yield* requireIssueSource(
            repository,
            matchedIssue,
            repositoryId,
          )

          const existing = yield* listWorkItemsForIssue(repositoryId, nativeId)
          const actionable = evaluateActionableIssue(
            currentIssue,
            existing.map(workItemPredicateInput),
          )
          if (actionable._tag === "unfinished_work_item_exists") {
            return yield* unfinishedWorkItemExistsError(
              repositoryId,
              issueNumber,
              nativeId,
              actionable.workItemId ?? undefined,
            )
          }

          const mergeMode: MergeMode = options.mergeMode ?? "ordinary"
          if (options.remote) {
            yield* requireRemoteExecution(repositoryId, issueSource.tracker)
          }

          // Coordinate with Config hot-activate so provenance cannot be captured
          // while Selected is already switching Active. Fail-fast model resolve
          // runs inside the same section so it matches the backend that is stamped.
          const createdId = yield* activeAgentBackend.withConfigCoordination(
            Effect.gen(function* () {
              const explicitProfile = options.executionProfile
              let restoreAddedBackend: Effect.Effect<unknown> = Effect.void
              let agentBackendId: AgentBackendId
              if (explicitProfile !== undefined) {
                let captureBackendId: AgentBackendId
                if (!isSelectableAgentBackendId(explicitProfile.agentBackend)) {
                  return yield* new AgentBackendUnavailableError({
                    message: `Unknown or unsupported Agent Backend: ${explicitProfile.agentBackend}`,
                    reason: `Unknown or unsupported Agent Backend: ${explicitProfile.agentBackend}`,
                  })
                }
                captureBackendId = explicitProfile.agentBackend
                const priorStatus =
                  yield* activeAgentBackend.getBackendStatus(captureBackendId)
                const addedForAttempt = priorStatus === null
                const previousSelectedOrInUse = addedForAttempt
                  ? yield* db.listSelectedOrInUseBackendIds
                  : []
                restoreAddedBackend = addedForAttempt
                  ? activeAgentBackend.setSelectedOrInUse(
                      previousSelectedOrInUse.filter(
                        (id): id is AgentBackendId =>
                          isSelectableAgentBackendId(id),
                      ),
                      inspectInput,
                    )
                  : Effect.void
                if (addedForAttempt) {
                  const nextSelectedOrInUse = [
                    ...new Set([
                      ...previousSelectedOrInUse.filter(
                        (id): id is AgentBackendId =>
                          isSelectableAgentBackendId(id),
                      ),
                      captureBackendId,
                    ]),
                  ]
                  yield* activeAgentBackend.setSelectedOrInUse(
                    nextSelectedOrInUse,
                    inspectInput,
                  )
                }
                const captureStatus =
                  yield* activeAgentBackend.getBackendStatus(captureBackendId)
                if (captureStatus === null) {
                  yield* restoreAddedBackend
                  return yield* new AgentBackendUnavailableError({
                    message: `Agent Backend is not Active: ${explicitProfile.agentBackend}`,
                    reason: "Agent Backend is not Active",
                  })
                }
                if (captureStatus.kind === "unavailable") {
                  yield* restoreAddedBackend
                  return yield* new AgentBackendUnavailableError({
                    message:
                      captureStatus.reason ?? "Agent Backend is unavailable",
                    reason:
                      captureStatus.reason ?? "Agent Backend is unavailable",
                  })
                }
                const catalogError = validateExecutionProfileCatalog({
                  backendLabel: captureStatus.backend.label,
                  catalog: captureStatus.models,
                  profile: explicitProfile,
                })
                if (catalogError !== null) {
                  yield* restoreAddedBackend
                  return yield* catalogError
                }
                yield* activeAgentBackend
                  .requireAgentTurnsAllowed(captureBackendId)
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new AgentBackendUnavailableError({
                          message: error.message,
                          reason: error.reason,
                        }),
                    ),
                    Effect.tapError(() => restoreAddedBackend),
                  )
                const activeRegistration =
                  yield* activeAgentBackend.getRegistration(captureBackendId)
                agentBackendId = activeRegistration.descriptor.id
              } else {
                const captured = yield* captureEffectiveAgentBackend({
                  repositoryId,
                  db,
                  activeAgentBackend,
                  resolveModelsForBackend,
                  whenRepositoryMissing: "use-harness-default",
                })
                agentBackendId = captured.agentBackendId
              }
              if (options.remote && agentBackendId !== "opencode") {
                return yield* new RemoteExecutionUnavailableError({
                  message:
                    "Implement Remotely requires OpenCode as the Repository's Agent Backend.",
                })
              }
              const workItemId = makeWorkItemId()
              const now = yield* Clock.currentTimeMillis
              const step: OperationalLifecycleStep = "create_worktree"

              return yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const ciRepairIncidentId = options.ciRepair
                      ? yield* loadActiveClosedCiFailureIncidentId(repositoryId)
                      : null
                    if (options.ciRepair && ciRepairIncidentId === null) {
                      return yield* ciRepairNotAvailable({ repositoryId })
                    }
                    if (explicitProfile !== undefined) {
                      yield* sql.unsafe(
                        `INSERT INTO work_item (
                 id, repository_id, issue_number, issue_tracker, issue_native_id,
                  issue_display_id, issue_url, agent_backend,
                  issue_title, state, state_ready_at, paused,
                  waiting_for_blockers, waiting_for_ci_repair,
                  merge_mode, auto_merge_override,
                  pause_before_step, worktree_path, session_id, failure_code,
                  failure_message,
                  execution_profile_present, execution_profile_build_model,
                  execution_profile_build_thinking_level,
                  execution_profile_review_same_as_build,
                  execution_profile_review_model,
                  execution_profile_review_thinking_level,
                  created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, NULL, NULL, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, ?)`,
                        [
                          workItemId,
                          repositoryId,
                          issueNumber,
                          issueSource.tracker,
                          issueSource.nativeId,
                          issueSource.displayId,
                          issueSource.url,
                          agentBackendId,
                          matchedIssue.title,
                          step,
                          now,
                          mergeMode,
                          options.autoMergeOverride === undefined
                            ? null
                            : options.autoMergeOverride === null
                              ? null
                              : options.autoMergeOverride
                                ? 1
                                : 0,
                          options.pauseBeforeStep,
                          explicitProfile.build.model,
                          explicitProfile.build.thinkingLevel,
                          explicitProfile.review.kind === "same_as_build"
                            ? 1
                            : 0,
                          explicitProfile.review.kind === "explicit"
                            ? explicitProfile.review.model
                            : null,
                          explicitProfile.review.kind === "explicit"
                            ? explicitProfile.review.thinkingLevel
                            : null,
                          now,
                          now,
                        ],
                      )
                    } else {
                      yield* sql.unsafe(
                        `INSERT INTO work_item (
                 id, repository_id, issue_number, issue_tracker, issue_native_id,
                  issue_display_id, issue_url, agent_backend, remote,
                  issue_title, state, state_ready_at, paused,
                  waiting_for_blockers, waiting_for_ci_repair, merge_mode,
                  pause_before_step, worktree_path, session_id, failure_code,
                  failure_message, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
                        [
                          workItemId,
                          repositoryId,
                          issueNumber,
                          issueSource.tracker,
                          issueSource.nativeId,
                          issueSource.displayId,
                          issueSource.url,
                          agentBackendId,
                          options.remote ? 1 : 0,
                          matchedIssue.title,
                          step,
                          now,
                          mergeMode,
                          options.pauseBeforeStep,
                          now,
                          now,
                        ],
                      )
                    }

                    if (ciRepairIncidentId !== null) {
                      yield* insertCiRepairAuthorization({
                        workItemId,
                        repositoryId,
                        incidentId: ciRepairIncidentId,
                        sourceAction: "implement_ci_repair",
                        now,
                      })
                    }

                    yield* enqueueStepRunForWorkItem(workItemId, step, now)

                    return workItemId
                  }),
                )
                .pipe(
                  Effect.tapError(() => restoreAddedBackend),
                  Effect.catch(
                    (error): Effect.Effect<never, ImplementNowError> => {
                      if (error instanceof CiRepairNotAvailableError) {
                        return Effect.fail(error)
                      }
                      if (error instanceof WorkItemLifecycleDatabaseError) {
                        return Effect.fail(error)
                      }
                      if (error instanceof EnqueueError) {
                        return Effect.fail(error)
                      }
                      if (error instanceof InvalidQueueNameError) {
                        return Effect.fail(error)
                      }
                      if (
                        typeof error === "object" &&
                        error !== null &&
                        "_tag" in error &&
                        (error as { _tag: string })._tag === "SqlError"
                      ) {
                        const sqlError = error as SqlError
                        if (isUnfinishedWorkItemUniqueViolation(sqlError)) {
                          return unfinishedWorkItemExistsError(
                            repositoryId,
                            issueNumber,
                            nativeId,
                          )
                        }
                        return Effect.fail(toDatabaseError(sqlError))
                      }
                      return Effect.fail(
                        new WorkItemLifecycleDatabaseError({
                          message: `Unexpected transaction failure: ${String(error)}`,
                          cause: error,
                        }),
                      )
                    },
                  ),
                )
            }),
          )

          const created = yield* getWorkItem(createdId).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after create: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
          yield* notifyWorkItemsChanged(created.repositoryId)
          return created
        })

      const unfinishedCiRepairWorkItem = Effect.fn(
        "WorkItemLifecycle.unfinishedCiRepairWorkItem",
      )(function* (repositoryId: string) {
        const nowMs = yield* Clock.currentTimeMillis
        const rows = (yield* sql
          .unsafe(
            `SELECT ${WORK_ITEM_SELECT_COLUMNS}
             FROM work_item
             WHERE repository_id = ?
               AND origin = 'ci_repair'
               AND state NOT IN ('complete', 'failed', 'abandoned')
             LIMIT 1`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly WorkItemRow[]
        const row = rows[0]
        if (row === undefined) {
          return null
        }
        const stepRunsByWorkItem = yield* loadStepRuns([row.id], nowMs)
        return yield* toWorkItemRecord(
          row,
          stepRunsByWorkItem.get(row.id) ?? [],
          nowMs,
        )
      })

      const ciRepairCreation: CiRepairWorkItemCreationDeps = {
        sql,
        db,
        activeAgentBackend,
        resolveModelsForBackend,
        unfinishedCiRepairWorkItem,
        getWorkItem,
        enqueueStepRunForWorkItem,
        toDatabaseError,
        isUnfinishedCiRepairUniqueViolation,
      }

      const startCiRepair = Effect.fn("WorkItemLifecycle.startCiRepair")(
        function* (repositoryId: string) {
          return yield* startCiRepairWorkItem(ciRepairCreation, repositoryId)
        },
      )

      const considerAutomaticCiRepair = Effect.fn(
        "WorkItemLifecycle.considerAutomaticCiRepair",
      )(function* (repositoryId: string) {
        return yield* considerAutomaticCiRepairWorkItem(
          ciRepairCreation,
          repositoryId,
        )
      })

      const wakeSpecValidation = (workItemId: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const [parked] = yield* sql.unsafe<{
              state: "validate_spec" | "close_issue"
            }>(
              `SELECT state FROM work_item
             WHERE id = ? AND state IN ('validate_spec', 'close_issue') AND paused = 0
               AND (SELECT reason_code FROM step_run
                    WHERE work_item_id = work_item.id
                    ORDER BY queued_at DESC, rowid DESC LIMIT 1) = ?`,
              [workItemId, STEP_RUN_REASON.waitingForSpecHierarchy],
            )
            if (parked === undefined) return false
            const now = yield* Clock.currentTimeMillis
            if (yield* mayEnqueueStep(workItemId, now)) {
              yield* enqueueStepRunForWorkItem(workItemId, parked.state, now)
            }
            return true
          }),
        )

      const considerSpecValidation: WorkItemLifecycleShape["considerSpecValidation"] =
        Effect.fn("WorkItemLifecycle.considerSpecValidation")(
          function* (repository, observed) {
            if (repository.paused) return
            const key = `${observed.tracker}:${observed.nativeId}`
            const [existing] = yield* sql.unsafe<{
              id: string
              state: WorkItemState
              state_ready_at: number
              close_out_finished: number
              spec_validation_input: string
              spec_validation_findings: string | null
              completion_summary: string | null
            }>(
              `SELECT id, state, state_ready_at, spec_validation_input, spec_validation_findings, completion_summary,
                 (state = 'complete' AND
                    (SELECT step = 'close_issue' AND status = 'succeeded'
                       FROM step_run WHERE work_item_id = work_item.id
                        ORDER BY queued_at DESC, rowid DESC LIMIT 1)) AS close_out_finished
               FROM work_item WHERE repository_id = ? AND spec_validation_key = ?`,
              [repository.id, key],
            )
            if (existing !== undefined) {
              yield* publishPendingSpecDecisions(existing.id)
              if (existing.state === "needs_human") return
            }
            if (observed.readiness !== "all-descendants-closed") return
            if (
              existing !== undefined &&
              existing.state !== "complete" &&
              existing.state !== "abandoned"
            ) {
              if (yield* wakeSpecValidation(existing.id)) {
                yield* notifyWorkItemsChanged(repository.id)
              }
              return
            }

            const baselineOptions = { includeReopening: true }
            const currentSpec =
              observed.tracker === "linear"
                ? yield* linear.readSpecBaseline(
                    observed.nativeId,
                    baselineOptions,
                  )
                : yield* github.readSpecBaseline(
                    {
                      forge: "github",
                      forgeHost: repository.forgeHost,
                      projectPath: repository.projectPath,
                    },
                    Number(observed.nativeId),
                    baselineOptions,
                  )
            if (currentSpec.kind === "not-spec") return
            let followUpPass: SpecValidationInput | undefined
            const published = savedSpecFollowUps(
              existing?.spec_validation_findings ?? null,
            )
            if (existing !== undefined && !existing.close_out_finished) {
              // A non-passing or abandoned validation owns this open episode,
              // not future reopenings. An edit or descendant closure is not
              // a native parent reopening event.
              const prior = yield* Schema.decodeUnknownEffect(
                SpecValidationInput,
              )(existing.spec_validation_input)
              const reopening = currentSpec.reopening
              const reopeningAnchor =
                existing.state === "abandoned"
                  ? prior.abandonedWithReopenEventId
                  : prior.parentReopenEventId
              const parentReopened = !(
                reopening == null ||
                prior.parentReopenEventId === reopening.id ||
                reopeningAnchor === reopening.id ||
                (reopeningAnchor === undefined &&
                  Date.parse(reopening.createdAt) <= existing.state_ready_at)
              )
              if (!parentReopened) {
                if (existing.state !== "complete") return
                // Only a newly closed native follow-up can start a new pass
                // in the same open episode. An arbitrary edit or closure is
                // not a request to repeat a non-passing verdict.
                if (
                  !hasNewlyClosedSpecFollowUp(
                    prior.descendants,
                    observed.descendants,
                    published,
                  )
                )
                  return
                followUpPass = {
                  ...prior,
                  priorFollowUps: prior.priorFollowUps ?? published,
                  ...(existing.completion_summary === null
                    ? {}
                    : { previousEvidence: existing.completion_summary }),
                }
              }
            }
            const { tracker, nativeId, displayId, url } = observed
            // A poll might have seen this parent open before the previous
            // close-out. Confirm an actual reopening before admitting again.
            const descendants =
              existing === undefined
                ? observed.descendants
                : yield* observeSpecBeforeTurn(repository.id, observed).pipe(
                    Effect.provideService(DbService, db),
                    Effect.provideService(GitHubService, github),
                    Effect.provideService(LinearService, linear),
                  )
            if (descendants === undefined) return
            if (
              followUpPass &&
              !hasNewlyClosedSpecFollowUp(
                followUpPass.descendants,
                descendants,
                published,
              )
            )
              return
            const validationInput = yield* Schema.encodeEffect(
              SpecValidationInput,
            )(
              followUpPass
                ? { ...followUpPass, descendants }
                : {
                    spec: { tracker, nativeId, displayId, url },
                    descendants,
                    ...(currentSpec.reopening === undefined
                      ? {}
                      : {
                          parentReopenEventId:
                            currentSpec.reopening?.id ?? null,
                        }),
                  },
            )
            const specTitle = currentSpec.baseline.title
            const title = `Spec Validation — ${formatIssueDisplayId(displayId)}${specTitle ? `: ${specTitle}` : ""}`
            const workItemId = makeWorkItemId()
            const firstStep = "create_worktree"
            const created = yield* activeAgentBackend.withConfigCoordination(
              Effect.gen(function* () {
                const { agentBackendId } = yield* captureEffectiveAgentBackend({
                  repositoryId: repository.id,
                  db,
                  activeAgentBackend,
                  resolveModelsForBackend,
                  whenRepositoryMissing: "not-found",
                })
                const now = yield* Clock.currentTimeMillis
                return yield* sql.withTransaction(
                  Effect.gen(function* () {
                    if (existing !== undefined) {
                      // Transfer the admission key atomically; preserve the
                      // previous Work Item and verdict as history.
                      const released = yield* sql.unsafe(
                        "UPDATE work_item SET spec_validation_key = NULL WHERE id = ? AND spec_validation_key = ? RETURNING id",
                        [existing.id, key],
                      )
                      if (released.length === 0) return false
                    }
                    const inserted = yield* sql.unsafe(
                      `INSERT INTO work_item (
                       id, repository_id, origin, spec_validation_key, spec_validation_input,
                       issue_number, issue_tracker, issue_native_id, issue_display_id, issue_url,
                       issue_title, agent_backend, state, state_ready_at, created_at, updated_at
                     ) VALUES (?, ?, 'spec_validation', ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(repository_id, spec_validation_key) DO NOTHING RETURNING id`,
                      [
                        workItemId,
                        repository.id,
                        key,
                        validationInput,
                        title,
                        agentBackendId,
                        firstStep,
                        now,
                        now,
                        now,
                      ],
                    )
                    if (inserted.length === 0) return false
                    if (yield* mayEnqueueStep(workItemId, now)) {
                      yield* enqueueStepRunForWorkItem(
                        workItemId,
                        firstStep,
                        now,
                      )
                    }
                    return true
                  }),
                )
              }),
            )
            if (created) yield* notifyWorkItemsChanged(repository.id)
          },
          (effect, repository, observed) =>
            effect.pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not admit Spec Validation Work Item", {
                  repositoryId: repository.id,
                  spec: observed.url,
                  error,
                }),
              ),
            ),
        )

      const implementNow = Effect.fn("WorkItemLifecycle.implementNow")(
        function* (repositoryId: string, nativeId: string) {
          return yield* createWorkItem(repositoryId, nativeId, {
            pauseBeforeStep: null,
          })
        },
      )

      const implementCiRepair = Effect.fn(
        "WorkItemLifecycle.implementCiRepair",
      )(function* (repositoryId: string, nativeId: string) {
        return yield* createWorkItem(repositoryId, nativeId, {
          pauseBeforeStep: null,
          ciRepair: true,
        })
      })

      const authorizeAsCiRepair = Effect.fn(
        "WorkItemLifecycle.authorizeAsCiRepair",
      )(function* (workItemId: string) {
        const workItem = yield* getWorkItem(workItemId)
        if (!isUnfinishedWorkItem(workItem)) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: workItem.state,
          })
        }

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const current = yield* loadWorkItemRow(workItemId)
              if (current === null) {
                return yield* new WorkItemNotFoundError({ workItemId })
              }
              if (
                !isUnfinishedWorkItem({
                  state: current.state,
                  failureCode: current.failure_code,
                })
              ) {
                return yield* new WorkItemTerminalError({
                  workItemId,
                  state: current.state,
                })
              }
              if (
                !workItemOriginPolicy(yield* storedOrigin(current.origin))
                  .canAuthorizeCiGateBypass
              ) {
                return yield* new CiRepairNotAvailableError({
                  repositoryId: current.repository_id,
                  workItemId,
                  message:
                    "CI Gate Bypass is not available for a CI Repair Work Item",
                })
              }
              const incidentId = yield* loadActiveClosedCiFailureIncidentId(
                current.repository_id,
              )
              if (incidentId === null) {
                return yield* ciRepairNotAvailable({
                  repositoryId: current.repository_id,
                  workItemId,
                })
              }
              const now = yield* Clock.currentTimeMillis
              yield* insertCiRepairAuthorization({
                workItemId,
                repositoryId: current.repository_id,
                incidentId,
                sourceAction: "authorize_as_ci_repair",
                now,
              })

              if (current.waiting_for_ci_repair) {
                yield* sql
                  .unsafe(
                    `UPDATE work_item
                     SET waiting_for_ci_repair = 0,
                         updated_at = ?
                     WHERE id = ?
                       AND waiting_for_ci_repair = 1
                       AND state NOT IN ('complete', 'abandoned')`,
                    [now, workItemId],
                  )
                  .pipe(Effect.mapError(toDatabaseError))
              }

              if (
                current.paused ||
                current.waiting_for_blockers ||
                isTerminalWorkItemState(current.state)
              ) {
                return
              }

              const mayEnqueue = yield* mayEnqueueStep(workItemId, now)
              if (!mayEnqueue) {
                return
              }
              const pendingStep = current.state as OperationalLifecycleStep
              const activeRows = (yield* sql.unsafe(
                `SELECT id FROM step_run
                 WHERE work_item_id = ?
                   AND status IN ('queued', 'running')
                 LIMIT 1`,
                [workItemId],
              )) as readonly { readonly id: string }[]
              if (activeRows[0] === undefined) {
                yield* enqueueStepRunForWorkItem(workItemId, pendingStep, now)
              }
            }),
          )
          .pipe(
            Effect.catch(
              (error): Effect.Effect<never, AuthorizeAsCiRepairError> => {
                if (
                  error instanceof WorkItemNotFoundError ||
                  error instanceof WorkItemTerminalError ||
                  error instanceof CiRepairNotAvailableError ||
                  error instanceof WorkItemLifecycleDatabaseError ||
                  error instanceof EnqueueError ||
                  error instanceof InvalidQueueNameError
                ) {
                  return Effect.fail(error)
                }
                if (
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  (error as { _tag: string })._tag === "SqlError"
                ) {
                  return Effect.fail(toDatabaseError(error as SqlError))
                }
                return Effect.fail(
                  new WorkItemLifecycleDatabaseError({
                    message: `Unexpected transaction failure: ${String(error)}`,
                    cause: error,
                  }),
                )
              },
            ),
          )

        const released = yield* getWorkItem(workItemId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after CI Repair authorization: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* notifyWorkItemsChanged(released.repositoryId)
        return released
      })

      const sqlMergeOverride = (value: boolean | null): number | null =>
        value === null ? null : value ? 1 : 0

      const snapshotParentOpenChildren = (
        repositoryId: string,
        parentNativeId: string,
      ) =>
        Effect.gen(function* () {
          const repository = (yield* db.listRepositories).find(
            ({ id }) => id === repositoryId,
          )
          if (repository === undefined) {
            return yield* new RepositoryNotFoundError({ repositoryId })
          }
          const tracker = repository.issueTracker
          const issues = yield* db.listIssues(repositoryId)
          const matches = findLiveIssuesForStart(
            issues,
            tracker,
            parentNativeId,
          )
          const parentIssueNumber = errorIssueNumber(
            parentNativeId,
            matches[0]?.issueNumber,
          )
          if (matches.length > 1) {
            return yield* new IssueIdentityAmbiguousError({
              repositoryId,
              issueNumber: parentIssueNumber,
              message: ambiguousStartMessage(parentNativeId, matches.length),
            })
          }
          const parent = matches[0]

          if (!parent) {
            return yield* new IssueNotFoundError({
              repositoryId,
              issueNumber: parentIssueNumber,
              nativeId: parentNativeId,
            })
          }

          if (!parent.hasChildren) {
            return yield* new NotAParentIssueError({
              repositoryId,
              issueNumber: parentIssueNumber,
            })
          }

          const resolvedParentNativeId = persistedIssueIdentity(parent).nativeId
          const children = issues.filter((candidate) => {
            if (
              candidate.parent === null ||
              (candidate.issueTracker ?? tracker) !== tracker
            ) {
              return false
            }
            return (
              persistedIssueIdentity({
                issueNumber: candidate.parent.issueNumber,
                nativeId: candidate.parent.nativeId,
              }).nativeId === resolvedParentNativeId
            )
          })

          if (children.some((child) => child.hasChildren)) {
            return yield* new UnsupportedIssueHierarchyError({
              repositoryId,
              issueNumber: parentIssueNumber,
              message: `Issue #${parentIssueNumber} has grandchildren and is not a Supported Issue Hierarchy`,
            })
          }

          const openChildren = children
            .filter((child) => child.state === "OPEN")
            .slice()
            .sort((a, b) => {
              const aPos = a.parentPosition ?? Number.MAX_SAFE_INTEGER
              const bPos = b.parentPosition ?? Number.MAX_SAFE_INTEGER
              if (aPos !== bPos) return aPos - bPos
              return a.issueNumber - b.issueNumber
            })

          if (openChildren.length === 0) {
            return yield* new ImplementAllWithAutoMergeNotEligibleError({
              repositoryId,
              issueNumber: parentIssueNumber,
              reason: `Parent Issue #${parentIssueNumber} has no open Child Issues`,
            })
          }

          return { parentIssueNumber, tracker, openChildren }
        })

      const unfinishedNativeIds = (
        items: readonly WorkItemRecord[],
        tracker: IssueTracker,
      ): ReadonlySet<string> => {
        const unfinished = new Set<string>()
        for (const item of items) {
          if (item.origin !== "issue" || item.issueSource.tracker !== tracker) {
            continue
          }
          if (
            evaluateUnfinishedWorkItem(workItemPredicateInput(item))._tag ===
            "match"
          ) {
            unfinished.add(item.issueSource.nativeId)
          }
        }
        return unfinished
      }

      const mapParentEnrollmentError = (
        error: unknown,
        repositoryId: string,
        parentIssueNumber: number,
      ): Effect.Effect<never, ImplementAllWithAutoMergeError> => {
        if (error instanceof WorkItemLifecycleDatabaseError) {
          return Effect.fail(error)
        }
        if (error instanceof EnqueueError) {
          return Effect.fail(error)
        }
        if (error instanceof InvalidQueueNameError) {
          return Effect.fail(error)
        }
        if (error instanceof AgentBackendUnavailableError) {
          return Effect.fail(error)
        }
        if (error instanceof BuildModelNotConfiguredError) {
          return Effect.fail(error)
        }
        if (error instanceof ImplementAllWithAutoMergeNotEligibleError) {
          return Effect.fail(error)
        }
        if (error instanceof RepositoryNotFoundError) {
          return Effect.fail(error)
        }
        if (
          typeof error === "object" &&
          error !== null &&
          "_tag" in error &&
          (error as { _tag: string })._tag === "SqlError"
        ) {
          const sqlError = error as SqlError
          if (isUnfinishedWorkItemUniqueViolation(sqlError)) {
            return Effect.fail(
              new ImplementAllWithAutoMergeNotEligibleError({
                repositoryId,
                issueNumber: parentIssueNumber,
                reason: `A concurrent request enrolled a Child Issue of Parent Issue #${parentIssueNumber}`,
              }),
            )
          }
          return Effect.fail(toDatabaseError(sqlError))
        }
        return Effect.fail(
          new WorkItemLifecycleDatabaseError({
            message: `Unexpected transaction failure: ${String(error)}`,
            cause: error,
          }),
        )
      }

      const enrollOpenChildren = (input: {
        readonly repositoryId: string
        readonly parentIssueNumber: number
        readonly tracker: IssueTracker
        readonly openChildren: readonly IssueRecord[]
        readonly pin: {
          readonly mergeMode: MergeMode
          readonly autoMergeOverride: boolean | null
        }
        readonly create: {
          readonly agentBackendId: string
          readonly executionProfile?: ExplicitWorkItemExecutionProfile
        } | null
      }): Effect.Effect<
        readonly WorkItemId[],
        ImplementAllWithAutoMergeError
      > =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const step: OperationalLifecycleStep = "create_worktree"
          const openChildren = input.openChildren
          const { repositoryId, parentIssueNumber, tracker, pin, create } =
            input

          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const workItemIds: WorkItemId[] = []

                for (const child of openChildren) {
                  const unfinishedRows = (yield* sql
                    .unsafe(
                      `SELECT id FROM work_item
                         WHERE repository_id = ?
                           AND origin = 'issue'
                           AND COALESCE(issue_tracker, 'github') = ?
                           AND (
                             issue_native_id = ?
                             OR (
                               (issue_native_id IS NULL OR issue_native_id = '')
                               AND CAST(issue_number AS TEXT) = ?
                             )
                           )
                           AND state NOT IN ('complete', 'failed', 'abandoned')
                         LIMIT 1`,
                      [repositoryId, tracker, child.nativeId, child.nativeId],
                    )
                    .pipe(Effect.mapError(toDatabaseError))) as readonly {
                    readonly id: string
                  }[]

                  const existingId = unfinishedRows[0]?.id
                  if (existingId !== undefined) {
                    const adoptedRows = (yield* sql
                      .unsafe(
                        `UPDATE work_item
                           SET merge_mode = ?, auto_merge_override = ?, updated_at = ?
                           WHERE id = ?
                             AND state NOT IN ('complete', 'failed', 'abandoned')
                           RETURNING id`,
                        [
                          pin.mergeMode,
                          sqlMergeOverride(pin.autoMergeOverride),
                          now,
                          existingId,
                        ],
                      )
                      .pipe(Effect.mapError(toDatabaseError))) as readonly {
                      readonly id: string
                    }[]
                    if (adoptedRows[0]?.id === undefined) {
                      return yield* new ImplementAllWithAutoMergeNotEligibleError(
                        {
                          repositoryId,
                          issueNumber: parentIssueNumber,
                          reason: `A concurrent request changed a Child Issue of Parent Issue #${parentIssueNumber}`,
                        },
                      )
                    }
                    workItemIds.push(existingId as WorkItemId)
                    continue
                  }

                  if (create === null) {
                    return yield* new ImplementAllWithAutoMergeNotEligibleError(
                      {
                        repositoryId,
                        issueNumber: parentIssueNumber,
                        reason: `A concurrent request changed a Child Issue of Parent Issue #${parentIssueNumber}`,
                      },
                    )
                  }

                  const workItemId = makeWorkItemId()
                  const blocked = child.blockedBy.length > 0
                  const executionProfile = create.executionProfile
                  yield* sql.unsafe(
                    `INSERT INTO work_item (
                     id, repository_id, issue_number, issue_tracker, issue_native_id,
                      issue_display_id, issue_url, agent_backend,
                      issue_title, state, state_ready_at, paused,
                      waiting_for_blockers, waiting_for_ci_repair,
                      merge_mode, auto_merge_override,
                      pause_before_step, worktree_path, session_id, failure_code,
                      failure_message,
                      execution_profile_present, execution_profile_build_model,
                      execution_profile_build_thinking_level,
                      execution_profile_review_same_as_build,
                      execution_profile_review_model,
                      execution_profile_review_thinking_level,
                      created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                      workItemId,
                      repositoryId,
                      child.issueNumber,
                      tracker,
                      child.nativeId,
                      child.displayId,
                      child.url,
                      create.agentBackendId,
                      child.title,
                      step,
                      now,
                      blocked ? 1 : 0,
                      pin.mergeMode,
                      sqlMergeOverride(pin.autoMergeOverride),
                      executionProfile === undefined ? 0 : 1,
                      executionProfile?.build.model ?? null,
                      executionProfile?.build.thinkingLevel ?? null,
                      executionProfile === undefined
                        ? 0
                        : executionProfile.review.kind === "same_as_build"
                          ? 1
                          : 0,
                      executionProfile?.review.kind === "explicit"
                        ? executionProfile.review.model
                        : null,
                      executionProfile?.review.kind === "explicit"
                        ? executionProfile.review.thinkingLevel
                        : null,
                      now,
                      now,
                    ],
                  )
                  if (!blocked) {
                    yield* enqueueStepRunForWorkItem(workItemId, step, now)
                  }

                  workItemIds.push(workItemId)
                }

                return workItemIds
              }),
            )
            .pipe(
              Effect.catch((error) =>
                mapParentEnrollmentError(
                  error,
                  repositoryId,
                  parentIssueNumber,
                ),
              ),
            )
        })

      const coveredWorkItems = (
        coveredIds: readonly WorkItemId[],
        repositoryId: string,
      ) =>
        Effect.gen(function* () {
          const covered = yield* Effect.forEach(
            coveredIds,
            (workItemId) =>
              getWorkItem(workItemId).pipe(
                Effect.catchTag(
                  "WorkItemNotFoundError",
                  (error) =>
                    new WorkItemLifecycleDatabaseError({
                      message: `Work Item missing after parent enrollment: ${error.workItemId}`,
                      cause: error,
                    }),
                ),
              ),
            { concurrency: 1 },
          )
          yield* notifyWorkItemsChanged(repositoryId)
          return covered
        })

      const activateExplicitProfile = (
        explicitProfile: ExplicitWorkItemExecutionProfile,
      ) =>
        Effect.gen(function* () {
          if (!isSelectableAgentBackendId(explicitProfile.agentBackend)) {
            return yield* new AgentBackendUnavailableError({
              message: `Unknown or unsupported Agent Backend: ${explicitProfile.agentBackend}`,
              reason: `Unknown or unsupported Agent Backend: ${explicitProfile.agentBackend}`,
            })
          }
          const captureBackendId = explicitProfile.agentBackend
          const priorStatus =
            yield* activeAgentBackend.getBackendStatus(captureBackendId)
          const addedForAttempt = priorStatus === null
          const previousSelectedOrInUse = addedForAttempt
            ? yield* db.listSelectedOrInUseBackendIds
            : []
          const restoreAddedBackend = addedForAttempt
            ? activeAgentBackend.setSelectedOrInUse(
                previousSelectedOrInUse.filter((id): id is AgentBackendId =>
                  isSelectableAgentBackendId(id),
                ),
                inspectInput,
              )
            : Effect.void
          if (addedForAttempt) {
            const nextSelectedOrInUse = [
              ...new Set([
                ...previousSelectedOrInUse.filter((id): id is AgentBackendId =>
                  isSelectableAgentBackendId(id),
                ),
                captureBackendId,
              ]),
            ]
            yield* activeAgentBackend.setSelectedOrInUse(
              nextSelectedOrInUse,
              inspectInput,
            )
          }
          const captureStatus =
            yield* activeAgentBackend.getBackendStatus(captureBackendId)
          if (captureStatus === null) {
            yield* restoreAddedBackend
            return yield* new AgentBackendUnavailableError({
              message: `Agent Backend is not Active: ${explicitProfile.agentBackend}`,
              reason: "Agent Backend is not Active",
            })
          }
          if (captureStatus.kind === "unavailable") {
            yield* restoreAddedBackend
            return yield* new AgentBackendUnavailableError({
              message: captureStatus.reason ?? "Agent Backend is unavailable",
              reason: captureStatus.reason ?? "Agent Backend is unavailable",
            })
          }
          const catalogError = validateExecutionProfileCatalog({
            backendLabel: captureStatus.backend.label,
            catalog: captureStatus.models,
            profile: explicitProfile,
          })
          if (catalogError !== null) {
            yield* restoreAddedBackend
            return yield* catalogError
          }
          yield* activeAgentBackend
            .requireAgentTurnsAllowed(captureBackendId)
            .pipe(
              Effect.mapError(
                (error) =>
                  new AgentBackendUnavailableError({
                    message: error.message,
                    reason: error.reason,
                  }),
              ),
              Effect.tapError(() => restoreAddedBackend),
            )
          const activeRegistration =
            yield* activeAgentBackend.getRegistration(captureBackendId)
          return {
            agentBackendId: activeRegistration.descriptor.id,
            restoreAddedBackend,
          }
        })

      const implementWith = Effect.fn("WorkItemLifecycle.implementWith")(
        function* (
          repositoryId: string,
          nativeId: string,
          profileInput: ImplementWithProfileInput,
          optionsInput?: ImplementWithOptionsInput,
          leafOnly = false,
        ) {
          const decoded = decodeImplementWithProfile(profileInput)
          if (decoded instanceof InvalidExecutionProfileError) {
            return yield* decoded
          }
          const options = decodeImplementWithOptions(optionsInput)
          const pin =
            options.mergePolicy === null
              ? {
                  mergeMode: "ordinary" as const,
                  autoMergeOverride: null,
                }
              : encodeWorkItemMergePolicyPin(options.mergePolicy)
          const repository = (yield* db.listRepositories).find(
            ({ id }) => id === repositoryId,
          )
          const issues = yield* db.listIssues(repositoryId)
          const matches = findLiveIssuesForStart(
            issues,
            liveIssueTracker(repository),
            nativeId,
          )
          const issueNumber = errorIssueNumber(
            nativeId,
            matches[0]?.issueNumber,
          )
          if (matches.length > 1) {
            return yield* new IssueIdentityAmbiguousError({
              repositoryId,
              issueNumber,
              message: ambiguousStartMessage(nativeId, matches.length),
            })
          }
          const issue = matches[0]
          if (issue?.hasChildren) {
            if (leafOnly) {
              return yield* new ParentIssueError({ repositoryId, issueNumber })
            }
            if (options.implementLocally) {
              return yield* new ParentImplementWithPauseNotAllowedError({
                repositoryId,
                issueNumber,
              })
            }
            const snapshot = yield* snapshotParentOpenChildren(
              repositoryId,
              nativeId,
            )
            const unfinished = unfinishedNativeIds(
              yield* listWorkItemsForRepository(repositoryId),
              snapshot.tracker,
            )
            const mayNeedCreate = snapshot.openChildren.some(
              (child) => !unfinished.has(child.nativeId),
            )
            const coveredIds = yield* activeAgentBackend.withConfigCoordination(
              Effect.gen(function* () {
                const captured = yield* activateExplicitProfile(decoded)
                const ids = yield* enrollOpenChildren({
                  repositoryId,
                  ...snapshot,
                  pin,
                  create: mayNeedCreate
                    ? {
                        agentBackendId: captured.agentBackendId,
                        executionProfile: decoded,
                      }
                    : null,
                }).pipe(Effect.tapError(() => captured.restoreAddedBackend))
                if (!mayNeedCreate) {
                  yield* captured.restoreAddedBackend
                }
                return ids
              }),
            )
            return yield* coveredWorkItems(coveredIds, repositoryId)
          }
          const created = yield* createWorkItem(repositoryId, nativeId, {
            pauseBeforeStep: options.implementLocally ? "commit" : null,
            executionProfile: decoded,
            mergeMode: pin.mergeMode,
            autoMergeOverride: pin.autoMergeOverride,
          })
          return [created]
        },
      )

      const implementLocally = Effect.fn("WorkItemLifecycle.implementLocally")(
        function* (repositoryId: string, nativeId: string) {
          return yield* createWorkItem(repositoryId, nativeId, {
            pauseBeforeStep: "commit",
          })
        },
      )

      const implementRemotely = Effect.fn(
        "WorkItemLifecycle.implementRemotely",
      )(function* (repositoryId: string, nativeId: string) {
        return yield* createWorkItem(repositoryId, nativeId, {
          pauseBeforeStep: null,
          remote: true,
        })
      })

      /**
       * Parent command: for every open direct child, either adopt the existing
       * unfinished Work Item (set Merge Mode Always only) or create a new one
       * with Always. Unblocked creates → Implement Now admission; blocked →
       * Queue. Create + adopt in one atomic transaction; failure rolls back
       * both. Does not clear Needs Human or enqueue Merge PR.
       */
      const implementAllWithAutoMerge = Effect.fn(
        "WorkItemLifecycle.implementAllWithAutoMerge",
      )(function* (repositoryId: string, parentNativeId: string) {
        const snapshot = yield* snapshotParentOpenChildren(
          repositoryId,
          parentNativeId,
        )
        const unfinished = unfinishedNativeIds(
          yield* listWorkItemsForRepository(repositoryId),
          snapshot.tracker,
        )
        const mayNeedCreate = snapshot.openChildren.some(
          (child) => !unfinished.has(child.nativeId),
        )
        const pin = encodeWorkItemMergePolicyPin("always")
        const coveredIds = mayNeedCreate
          ? yield* activeAgentBackend.withConfigCoordination(
              Effect.gen(function* () {
                const harnessConfig = yield* db.getConfig
                const repositories = yield* db.listRepositories
                const repository = repositories.find(
                  ({ id }) => id === repositoryId,
                )
                const rawCaptureBackendId =
                  repository?.selectedAgentBackend ??
                  harnessConfig.selectedAgentBackend
                if (!isSelectableAgentBackendId(rawCaptureBackendId)) {
                  return yield* new AgentBackendUnavailableError({
                    message: `Unknown or unsupported Agent Backend: ${rawCaptureBackendId}`,
                    reason: `Unknown or unsupported Agent Backend: ${rawCaptureBackendId}`,
                  })
                }
                const captureBackendId = rawCaptureBackendId
                yield* activeAgentBackend
                  .requireAgentTurnsAllowed(captureBackendId)
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new AgentBackendUnavailableError({
                          message: error.message,
                          reason: error.reason,
                        }),
                    ),
                  )
                yield* resolveModelsForBackend(repositoryId, captureBackendId)
                const activeRegistration =
                  yield* activeAgentBackend.getRegistration(captureBackendId)
                return yield* enrollOpenChildren({
                  repositoryId,
                  ...snapshot,
                  pin,
                  create: { agentBackendId: activeRegistration.descriptor.id },
                })
              }),
            )
          : yield* enrollOpenChildren({
              repositoryId,
              ...snapshot,
              pin,
              create: null,
            })
        return yield* coveredWorkItems(coveredIds, repositoryId)
      })

      const queueIssue = Effect.fn("WorkItemLifecycle.queue")(function* (
        repositoryId: string,
        nativeId: string,
      ) {
        const repository = (yield* db.listRepositories).find(
          ({ id }) => id === repositoryId,
        )
        const issues = yield* db.listIssues(repositoryId)
        const matches = findLiveIssuesForStart(
          issues,
          liveIssueTracker(repository),
          nativeId,
        )
        const issueNumber = errorIssueNumber(nativeId, matches[0]?.issueNumber)
        if (matches.length > 1) {
          return yield* new IssueIdentityAmbiguousError({
            repositoryId,
            issueNumber,
            message: ambiguousStartMessage(nativeId, matches.length),
          })
        }
        const issue = matches[0]
        const implementable = evaluateImplementableIssue(
          currentIssuePredicateInput(issue),
        )
        switch (implementable._tag) {
          case "issue_missing":
            return yield* new IssueNotFoundError({
              repositoryId,
              issueNumber,
              nativeId,
            })
          case "issue_not_open":
            return yield* new IssueNotOpenError({
              repositoryId,
              issueNumber,
              state: implementable.state,
            })
          case "issue_not_leaf":
            return yield* new ParentIssueError({
              repositoryId,
              issueNumber,
            })
          case "match":
            return yield* new IssueNotBlockedError({
              repositoryId,
              issueNumber,
            })
          case "issue_blocked":
            break
        }
        const matchedIssue = Option.getOrThrow(Option.fromNullishOr(issue))
        const issueSource = yield* requireIssueSource(
          repository,
          matchedIssue,
          repositoryId,
        )

        const existing = yield* listWorkItemsForIssue(repositoryId, nativeId)
        const unfinished = existing.find(
          (item) =>
            evaluateUnfinishedWorkItem(workItemPredicateInput(item))._tag ===
            "match",
        )
        if (unfinished) {
          return yield* unfinishedWorkItemExistsError(
            repositoryId,
            issueNumber,
            nativeId,
            unfinished.id,
          )
        }

        const createdId = yield* activeAgentBackend.withConfigCoordination(
          Effect.gen(function* () {
            const harnessConfig = yield* db.getConfig
            const repositories = yield* db.listRepositories
            const repository = repositories.find(
              ({ id }) => id === repositoryId,
            )
            const rawCaptureBackendId =
              repository?.selectedAgentBackend ??
              harnessConfig.selectedAgentBackend
            if (!isSelectableAgentBackendId(rawCaptureBackendId)) {
              return yield* new AgentBackendUnavailableError({
                message: `Unknown or unsupported Agent Backend: ${rawCaptureBackendId}`,
                reason: `Unknown or unsupported Agent Backend: ${rawCaptureBackendId}`,
              })
            }
            const captureBackendId = rawCaptureBackendId
            yield* activeAgentBackend
              .requireAgentTurnsAllowed(captureBackendId)
              .pipe(
                Effect.mapError(
                  (error) =>
                    new AgentBackendUnavailableError({
                      message: error.message,
                      reason: error.reason,
                    }),
                ),
              )
            yield* resolveModelsForBackend(repositoryId, captureBackendId)
            const activeRegistration =
              yield* activeAgentBackend.getRegistration(captureBackendId)
            const agentBackendId = activeRegistration.descriptor.id
            const workItemId = makeWorkItemId()
            const now = yield* Clock.currentTimeMillis
            const step: OperationalLifecycleStep = "create_worktree"

            return yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql.unsafe(
                    `INSERT INTO work_item (
                 id, repository_id, issue_number, issue_tracker, issue_native_id,
                  issue_display_id, issue_url, agent_backend,
                  issue_title, state, state_ready_at, paused,
                  waiting_for_blockers, merge_mode,
                  pause_before_step, worktree_path, session_id, failure_code,
                  failure_message, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'ordinary', NULL, NULL, NULL, NULL, NULL, ?, ?)`,
                    [
                      workItemId,
                      repositoryId,
                      issueNumber,
                      issueSource.tracker,
                      issueSource.nativeId,
                      issueSource.displayId,
                      issueSource.url,
                      agentBackendId,
                      matchedIssue.title,
                      step,
                      now,
                      now,
                      now,
                    ],
                  )

                  return workItemId
                }),
              )
              .pipe(
                Effect.catch((error): Effect.Effect<never, QueueError> => {
                  if (error instanceof WorkItemLifecycleDatabaseError) {
                    return Effect.fail(error)
                  }
                  if (
                    typeof error === "object" &&
                    error !== null &&
                    "_tag" in error &&
                    (error as { _tag: string })._tag === "SqlError"
                  ) {
                    const sqlError = error as SqlError
                    if (isUnfinishedWorkItemUniqueViolation(sqlError)) {
                      return unfinishedWorkItemExistsError(
                        repositoryId,
                        issueNumber,
                        nativeId,
                      )
                    }
                    return Effect.fail(toDatabaseError(sqlError))
                  }
                  return Effect.fail(
                    new WorkItemLifecycleDatabaseError({
                      message: `Unexpected transaction failure: ${String(error)}`,
                      cause: error,
                    }),
                  )
                }),
              )
          }),
        )

        const created = yield* getWorkItem(createdId).pipe(
          Effect.catchTag(
            "WorkItemNotFoundError",
            (error) =>
              new WorkItemLifecycleDatabaseError({
                message: `Work Item missing after queue: ${error.workItemId}`,
                cause: error,
              }),
          ),
        )
        yield* notifyWorkItemsChanged(created.repositoryId)
        return created
      })

      const closedProfileStates = ["complete", "failed", "abandoned"] as const
      const closedProfileStateSql = closedProfileStates
        .map((state) => `'${state}'`)
        .join(", ")
      const closedWorkItemState = (
        state: string,
      ): state is (typeof closedProfileStates)[number] =>
        (closedProfileStates as readonly string[]).includes(state)

      const updateWorkItemExecutionProfile = Effect.fn(
        "WorkItemLifecycle.updateWorkItemExecutionProfile",
      )(function* (workItemId: string, patch: ExecutionProfileUpdatePatch) {
        // Re-read and compare-and-swap so two partial updates cannot
        // overwrite each other with a stale merge.
        for (let attempt = 0; attempt < 3; attempt++) {
          const row = yield* loadWorkItemRow(workItemId)
          if (!row) {
            return yield* new WorkItemNotFoundError({ workItemId })
          }
          if (closedWorkItemState(row.state)) {
            return yield* new WorkItemTerminalError({
              workItemId,
              state: row.state,
            })
          }
          const current = decodeExecutionProfile(row)
          if (current === null) {
            return yield* new InvalidExecutionProfileError({
              message:
                "This Work Item has no Explicit Work Item Execution Profile to change",
              field: "executionProfile",
            })
          }
          if (!isSelectableAgentBackendId(current.agentBackend)) {
            return yield* new AgentBackendUnavailableError({
              message: `Work Item captured Agent Backend is not selectable: ${current.agentBackend}`,
              reason: `Unknown or unsupported Agent Backend: ${current.agentBackend}`,
            })
          }
          const status = yield* activeAgentBackend.getBackendStatus(
            current.agentBackend,
          )
          if (status === null || status.kind === "unavailable") {
            const reason =
              status?.reason ??
              (status === null
                ? "Agent Backend is not Active"
                : "Agent Backend is unavailable")
            return yield* new AgentBackendUnavailableError({
              message: reason,
              reason,
            })
          }
          const updated = applyExecutionProfileUpdate({
            current,
            patch,
            catalog: status.models,
            backendLabel: status.backend.label,
          })
          if (updated instanceof InvalidExecutionProfileError) {
            return yield* updated
          }

          const now = yield* Clock.currentTimeMillis
          const reviewSameAsBuild = updated.review.kind === "same_as_build"
          const written = (yield* sql
            .unsafe(
              `UPDATE work_item
               SET execution_profile_build_model = ?,
                   execution_profile_build_thinking_level = ?,
                   execution_profile_review_same_as_build = ?,
                   execution_profile_review_model = ?,
                   execution_profile_review_thinking_level = ?,
                   updated_at = ?
               WHERE id = ?
                 AND execution_profile_present = 1
                 AND state NOT IN (${closedProfileStateSql})
                 AND execution_profile_build_model IS ?
                 AND execution_profile_build_thinking_level IS ?
                 AND COALESCE(execution_profile_review_same_as_build, 0) = ?
                 AND execution_profile_review_model IS ?
                 AND execution_profile_review_thinking_level IS ?
               RETURNING id`,
              [
                updated.build.model,
                updated.build.thinkingLevel,
                reviewSameAsBuild ? 1 : 0,
                reviewSameAsBuild
                  ? null
                  : updated.review.kind === "explicit"
                    ? updated.review.model
                    : null,
                reviewSameAsBuild
                  ? null
                  : updated.review.kind === "explicit"
                    ? updated.review.thinkingLevel
                    : null,
                now,
                workItemId,
                row.execution_profile_build_model,
                row.execution_profile_build_thinking_level,
                row.execution_profile_review_same_as_build ? 1 : 0,
                row.execution_profile_review_model,
                row.execution_profile_review_thinking_level,
              ],
            )
            .pipe(Effect.mapError(toDatabaseError))) as readonly {
            readonly id: string
          }[]
          if (!written[0]) {
            continue
          }
          yield* notifyWorkItemsChanged(row.repository_id)
          return yield* getWorkItem(workItemId).pipe(
            Effect.catchTag(
              "WorkItemNotFoundError",
              (error) =>
                new WorkItemLifecycleDatabaseError({
                  message: `Work Item missing after execution profile update: ${error.workItemId}`,
                  cause: error,
                }),
            ),
          )
        }

        const currentRow = yield* loadWorkItemRow(workItemId)
        if (!currentRow) {
          return yield* new WorkItemNotFoundError({ workItemId })
        }
        if (closedWorkItemState(currentRow.state)) {
          return yield* new WorkItemTerminalError({
            workItemId,
            state: currentRow.state,
          })
        }
        return yield* new InvalidExecutionProfileError({
          message:
            "The pinned model changed while this update was applied. Retry the change.",
          field: "executionProfile",
        })
      })

      return WorkItemLifecycle.of({
        maxDurations,
        recoverOrphanedStepRuns,
        interruptRunningStepRunsFromPriorWorker,
        implementNow,
        implementCiRepair,
        authorizeAsCiRepair,
        unfinishedCiRepairWorkItem,
        startCiRepair,
        considerAutomaticCiRepair,
        considerSpecValidation,
        implementWith,
        updateWorkItemExecutionProfile,
        implementLocally,
        implementRemotely,
        remoteUsage: (workItemId) => loadRemoteUsage(sql, workItemId),
        remoteStatistics: (filter) => loadRemoteStatistics(sql, filter),
        implementAllWithAutoMerge,
        queue: queueIssue,
        runStep,
        wakePostponedStep,
        wakeProviderRecovery,
        retry,
        resume,
        pause,
        interrupt,
        start,
        abandon,
        reset,
        getWorkItem,
        listWorkItemsForIssue,
        listWorkItemsForRepository,
        listKanbanWorkItems,
        listCompletedWorkItems,
        timingHistory: (filter) => loadTimingHistory(sql, filter),
        ownsSessionId,
        findWorkItemBySessionId,
        countCommittedPullRequests,
        continueAfterHumanPrOutcome,
        stopForCompetingIssueClosingPullRequests,
        releaseWaitingForBlockers,
        completeParkedAttentionWhenIssueNoLongerRelevant,
        releaseWaitingForCiRepair,
      })
    }),
  )

export const WorkItemLifecycleLive = makeWorkItemLifecycleLive()
