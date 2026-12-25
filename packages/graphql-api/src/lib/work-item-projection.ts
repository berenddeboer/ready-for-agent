import type { IssueRecord } from "@ready-for-agent/db-service"
import {
  type StepRunReasonDetail,
  parseReasonDetail,
} from "@ready-for-agent/forge-contract"
import {
  LIFECYCLE_STEP_RETRYABLE,
  type OperationalLifecycleStep,
  type TerminalWorkItemState,
  isTerminalWorkItemState,
} from "@ready-for-agent/lifecycle-model"
import {
  type ProviderRecoverySnapshot,
  REVIEW_APPLYING_FINDINGS_MESSAGE,
  REVIEW_ASSESSING_RERUN_MESSAGE,
  REVIEW_PRE_COMMIT_MESSAGE,
  REVIEW_REVIEWING_MESSAGE,
  STEP_RUN_REASON,
  type StatusCheckHandoffOutcome,
  type StepRunRecord,
  type WorkItemRecord,
  formatProviderRecoveryApiMessage,
  formatWaitingForBlockersMessage,
  formatWaitingForCiRepairMessage,
  isCapacityWaitReason,
  isMergeAssessmentResumeHandoff,
  isRetryableFailedWorkItem,
  isRetryableNeedsHumanWorkItem,
  readSpecWaiverOptions,
  reviewWaitingMessage,
} from "@ready-for-agent/work-item-lifecycle"

const childIssueCategory = (issue: IssueRecord): number => {
  if (issue.state === "CLOSED") return 2
  return issue.blockedBy.length === 0 ? 0 : 1
}

const issueIdentityKey = (
  tracker: IssueRecord["issueTracker"],
  nativeId: string,
): string => `${tracker ?? ""}:${nativeId}`

const issueDisplayKey = (issue: { readonly displayId: string }): string =>
  issue.displayId

const compareChildIssues = (left: IssueRecord, right: IssueRecord): number =>
  childIssueCategory(left) - childIssueCategory(right) ||
  (left.parentPosition ?? Number.MAX_SAFE_INTEGER) -
    (right.parentPosition ?? Number.MAX_SAFE_INTEGER) ||
  issueDisplayKey(left).localeCompare(issueDisplayKey(right), undefined, {
    numeric: true,
  }) ||
  left.issueNumber - right.issueNumber

export const workIssueProjection = (
  issues: readonly IssueRecord[],
): readonly IssueRecord[] => {
  const childrenByParent = new Map<string, IssueRecord[]>()
  for (const issue of issues) {
    if (issue.parent === null) continue
    const parentKey = issueIdentityKey(
      issue.issueTracker,
      issue.parent.nativeId,
    )
    const children = childrenByParent.get(parentKey) ?? []
    children.push(issue)
    childrenByParent.set(parentKey, children)
  }

  // Form the hierarchy before filtering so Backlog status applies to each Issue independently.
  return issues
    .filter((issue) => issue.parent === null)
    .sort(
      (left, right) =>
        issueDisplayKey(right).localeCompare(issueDisplayKey(left), undefined, {
          numeric: true,
        }) || right.issueNumber - left.issueNumber,
    )
    .flatMap((issue) => {
      if (!issue.hasChildren) return [issue]
      const children =
        childrenByParent.get(
          issueIdentityKey(issue.issueTracker, issue.nativeId),
        ) ?? []
      if (children.length === 0) return []
      return [issue, ...children.sort(compareChildIssues)]
    })
    .filter((issue) => !issue.isBacklog)
}

export type WorkItemStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "postponed"
  | "complete"
  | "abandoned"
  | "needs_human"
  | "needs_human_review"
  | "waiting_for_blockers"
  | "waiting_for_ci_repair"
  | "waiting_for_ci_to_finish"
  | "waiting_for_github"
  | "waiting_for_provider"

type LifecyclePhase =
  | Exclude<
      OperationalLifecycleStep,
      "watch_pr_status_checks" | "investigate_pr_status_checks"
    >
  | "github_status_checks"

const lifecyclePhase = (step: OperationalLifecycleStep): LifecyclePhase => {
  if (
    step === "watch_pr_status_checks" ||
    step === "investigate_pr_status_checks"
  ) {
    return "github_status_checks"
  }
  return step
}

const lifecyclePhaseLabel = (
  phase: LifecyclePhase,
  latestStep?: OperationalLifecycleStep,
  handoff?: StatusCheckHandoffOutcome | null,
): string => {
  switch (phase) {
    case "implement":
      return "Build"
    case "assess_changes":
      return "Assess changes"
    case "close_issue":
      return "Close issue"
    case "resolve_pr_merge_conflict":
      return "Resolve PR merge conflict"
    case "github_status_checks":
      // Same collapsed phase for Watch and Investigate; Investigate uses a
      // distinct chip. Forge-neutral for GitHub checks and GitLab jobs.
      if (latestStep !== "investigate_pr_status_checks") return "Status checks"
      return handoff === "green"
        ? "Reviewing PR feedback"
        : "Addressing status check findings"
    case "mark_pr_ready_for_review":
      return "Mark PR ready for review"
    case "decide_pr_merge":
      return "Decide PR merge"
    case "merge_pr":
      return "Merge PR"
    default:
      return phase
        .replaceAll("_", " ")
        .replace(/^./, (first) => first.toUpperCase())
  }
}

export const statusLabel = (status: WorkItemStatus): string => {
  switch (status) {
    case "waiting_for_github":
      return "Waiting for GitHub"
    case "waiting_for_provider":
      return "Waiting for provider"
    case "waiting_for_ci_repair":
      return "Waiting for CI Repair"
    case "waiting_for_ci_to_finish":
      return "Waiting for CI to finish"
    default:
      return status
        .replaceAll("_", " ")
        .replace(/^./, (first) => first.toUpperCase())
  }
}

const latestStepRun = (workItem: WorkItemRecord): StepRunRecord | undefined =>
  workItem.stepRuns.at(-1)

const isWaitingForCiToFinish = (workItem: WorkItemRecord): boolean => {
  const latest = latestStepRun(workItem)
  return (
    workItem.origin === "ci_repair" &&
    workItem.state === "implement" &&
    workItem.retryWaitingForOriginalRun &&
    latest?.step === "implement" &&
    (latest.status === "queued" ||
      latest.status === "running" ||
      latest.status === "postponed")
  )
}

/** Step Run waiting for model or local machine capacity → operator Queued. */
const isWaitingForCapacity = (stepRun: StepRunRecord): boolean =>
  (stepRun.status === "queued" || stepRun.status === "running") &&
  (isCapacityWaitReason(stepRun.reasonCode) ||
    stepRun.reasonCode === "waiting_for_opencode_session")

const stepRunDisplayStatus = (stepRun: StepRunRecord): WorkItemStatus =>
  isWaitingForCapacity(stepRun) ? "queued" : stepRun.status

export const workItemIsTerminal = (
  workItem: WorkItemRecord,
): workItem is WorkItemRecord & { readonly state: TerminalWorkItemState } =>
  isTerminalWorkItemState(workItem.state)

const hasActiveStepRunBeforeLatest = (workItem: WorkItemRecord): boolean =>
  workItem.stepRuns
    .slice(0, -1)
    .some(
      (stepRun) => stepRun.status === "queued" || stepRun.status === "running",
    )

/** Holds that always take precedence over a derived GitHub wait. */
const higherPriorityWorkItemStatus = (
  workItem: WorkItemRecord,
): WorkItemStatus | null => {
  if (workItemIsTerminal(workItem)) return workItem.state
  if (workItem.waitingForBlockers) return "waiting_for_blockers"
  if (
    !workItem.paused &&
    !workItem.waitingForCiRepair &&
    isWaitingForCiToFinish(workItem)
  ) {
    // Readmitting a postponed poll does not end the CI wait.
    return "waiting_for_ci_to_finish"
  }
  if (workItem.paused) return "needs_human_review"
  if (workItem.waitingForCiRepair) return "waiting_for_ci_repair"
  return null
}

/**
 * The authoritative retry deadline is visible only while the Postponed Step
 * Run forms the current GitHub hold. Other visible waits and impossible
 * active-resource combinations must not expose a wake deadline here.
 */
export const workItemPostponedUntil = (
  workItem: WorkItemRecord,
): Date | null => {
  if (
    higherPriorityWorkItemStatus(workItem) !== null ||
    hasActiveStepRunBeforeLatest(workItem)
  ) {
    return null
  }
  const latest = latestStepRun(workItem)
  return latest?.status === "postponed" ? latest.postponedUntil : null
}

export const workItemHasActiveStepRun = (workItem: WorkItemRecord): boolean =>
  workItem.stepRuns.some(
    (stepRun) => stepRun.status === "queued" || stepRun.status === "running",
  )

const isInterruptedWithPausedReason = (workItem: WorkItemRecord): boolean => {
  const latest = latestStepRun(workItem)
  return (
    latest?.status === "interrupted" &&
    latest.reasonCode === STEP_RUN_REASON.paused
  )
}

export const workItemCanResume = (workItem: WorkItemRecord): boolean => {
  if (workItem.state !== "needs_human" || workItemHasActiveStepRun(workItem)) {
    return false
  }
  if (isMergeAssessmentResumeHandoff(workItem)) {
    return true
  }
  const latest = latestStepRun(workItem)
  return (
    latest?.status === "succeeded" &&
    latest.reasonCode === STEP_RUN_REASON.decisionNeeded
  )
}

export const workItemDecisionRequest = (
  workItem: WorkItemRecord,
): string | null => {
  if (
    !workItemCanResume(workItem) ||
    isMergeAssessmentResumeHandoff(workItem)
  ) {
    return null
  }
  return workItem.failureMessage
}

export const projectSpecWaiverDecision = (workItem: WorkItemRecord) => {
  if (workItem.origin !== "spec_validation" || !workItemCanResume(workItem))
    return null
  const step = latestStepRun(workItem)
  if (
    step?.step !== "validate_spec" ||
    step.reasonCode !== STEP_RUN_REASON.decisionNeeded
  )
    return null
  const options = readSpecWaiverOptions(step.reasonDetail)
  return options.length === 0
    ? null
    : {
        stepRunId: step.id,
        requirements: options.map(
          ({ requirementId, requirement, trackerComment }) => ({
            requirementId,
            requirement,
            trackerQuote: trackerComment?.quote ?? null,
          }),
        ),
      }
}

const decisionNeededLabel = (workItem: WorkItemRecord): string | null =>
  workItem.state === "needs_human" &&
  latestStepRun(workItem)?.reasonCode === STEP_RUN_REASON.decisionNeeded
    ? "Decision needed"
    : null

export const workItemCanRetry = (workItem: WorkItemRecord): boolean => {
  if (workItem.waitingForBlockers || workItem.waitingForCiRepair) {
    return false
  }

  const pausedIdleRetryableNeedsHuman =
    workItem.paused &&
    isRetryableNeedsHumanWorkItem(workItem) &&
    !workItemHasActiveStepRun(workItem)

  if (workItem.paused && !pausedIdleRetryableNeedsHuman) {
    return false
  }

  if (
    isRetryableFailedWorkItem(workItem) ||
    isRetryableNeedsHumanWorkItem(workItem)
  ) {
    return true
  }

  if (
    isTerminalWorkItemState(workItem.state) ||
    !Object.hasOwn(LIFECYCLE_STEP_RETRYABLE, workItem.state) ||
    !LIFECYCLE_STEP_RETRYABLE[workItem.state as OperationalLifecycleStep]
  ) {
    return false
  }

  const latest = latestStepRun(workItem)
  if (latest?.reasonCode === STEP_RUN_REASON.forgeAuthRejected) {
    return false
  }

  const latestStatus = latest?.status
  return latestStatus === "failed" || latestStatus === "interrupted"
}

/** UI / single-item Retry stays true; Autonomous Retry and --all-retryable do not. */
export const workItemCanAutonomousRetry = (workItem: WorkItemRecord): boolean =>
  workItemCanRetry(workItem) &&
  !workItem.paused &&
  !isInterruptedWithPausedReason(workItem) &&
  latestStepRun(workItem)?.reasonCode !== STEP_RUN_REASON.remoteCheckoutLost

export const workItemStatus = (
  workItem: WorkItemRecord,
  episode?: ProviderRecoverySnapshot | null,
): WorkItemStatus => {
  const higherPriorityStatus = higherPriorityWorkItemStatus(workItem)
  if (higherPriorityStatus !== null) return higherPriorityStatus
  if (episode?.status === "scheduled" && !workItemHasActiveStepRun(workItem)) {
    return "waiting_for_provider"
  }
  if (workItemPostponedUntil(workItem) !== null) return "waiting_for_github"
  const latest = latestStepRun(workItem)
  if (latest === undefined) return "queued"
  return stepRunDisplayStatus(latest)
}

/**
 * Operator-visible status badge. Drain is Pause plus an active Step Run, not
 * a lifecycle state: machine status stays Needs human review.
 */
export const workItemStatusLabel = (
  workItem: WorkItemRecord,
  episode?: ProviderRecoverySnapshot | null,
): string => {
  const status = workItemStatus(workItem, episode)
  if (status === "waiting_for_ci_to_finish") return statusLabel(status)
  if (
    episode?.status === "exhausted" &&
    !workItemIsTerminal(workItem) &&
    !workItem.paused
  ) {
    return "Recovery stopped"
  }
  if (
    episode?.status === "in_attempt" &&
    workItemHasActiveStepRun(workItem) &&
    status !== "queued" &&
    !workItem.paused
  ) {
    return "Retrying"
  }
  if (status === "needs_human_review" && workItemHasActiveStepRun(workItem)) {
    return "Draining"
  }
  const decisionLabel = decisionNeededLabel(workItem)
  if (decisionLabel !== null && status === "needs_human") {
    return decisionLabel
  }
  return statusLabel(status)
}

const REVIEW_IN_PROGRESS_CHIP_MESSAGES = new Set<string>([
  REVIEW_REVIEWING_MESSAGE,
  REVIEW_APPLYING_FINDINGS_MESSAGE,
  REVIEW_PRE_COMMIT_MESSAGE,
  REVIEW_ASSESSING_RERUN_MESSAGE,
])

const isRedundantReviewInProgressMessage = (stepRun: StepRunRecord): boolean =>
  stepRun.status === "running" &&
  stepRun.step === "review" &&
  stepRun.reasonMessage != null &&
  REVIEW_IN_PROGRESS_CHIP_MESSAGES.has(stepRun.reasonMessage)

export const workItemStatusMessage = (
  workItem: WorkItemRecord,
  options?: {
    readonly blockerDisplayIds?: readonly string[]
    readonly failedCiGateDefinitionLabels?: readonly string[]
    readonly ciFailureIncidentSummary?: string | null
    readonly providerRecovery?: ProviderRecoverySnapshot | null
  },
): string | null => {
  if (workItemIsTerminal(workItem)) {
    return workItem.failureMessage
  }
  if (workItem.waitingForBlockers) {
    return formatWaitingForBlockersMessage(options?.blockerDisplayIds ?? [])
  }
  if (higherPriorityWorkItemStatus(workItem) === "waiting_for_ci_to_finish") {
    return "Failed jobs will be retried when the remaining jobs finish."
  }
  if (workItem.paused) {
    return workItem.failureMessage
  }
  const waiting = latestStepRun(workItem)
  if (waiting !== undefined && isWaitingForCapacity(waiting)) {
    return waiting.reasonMessage
  }
  const recoveryMessage =
    options?.providerRecovery == null
      ? null
      : formatProviderRecoveryApiMessage(options.providerRecovery)
  if (recoveryMessage !== null) {
    return recoveryMessage
  }
  if (workItem.waitingForCiRepair) {
    return formatWaitingForCiRepairMessage(
      options?.failedCiGateDefinitionLabels ?? [],
      options?.ciFailureIncidentSummary,
    )
  }
  const postponedUntil = workItemPostponedUntil(workItem)
  if (postponedUntil !== null) {
    return `Waiting for GitHub until ${postponedUntil.toISOString()}`
  }
  if (workItem.failureMessage != null) {
    return workItem.failureMessage
  }
  const latest = latestStepRun(workItem)
  if (latest === undefined || latest.reasonMessage == null) {
    return null
  }
  if (isRedundantReviewInProgressMessage(latest)) {
    return null
  }
  return latest.reasonMessage
}

/**
 * Parsed `reason_detail` from the latest Step Run. Null when that run has no
 * persisted cause chain. Messages are re-sanitized on parse.
 */
export const workItemLatestStepRunDetail = (
  workItem: WorkItemRecord,
): StepRunReasonDetail | null =>
  parseReasonDetail(latestStepRun(workItem)?.reasonDetail)

/**
 * Persisted latest Step Run reason for operators. Null when the Work Item
 * has no Step Run yet. `detail` is null when no sanitized cause chain exists.
 */
export type WorkItemLatestStepRunReason = {
  readonly code: string | null
  readonly message: string | null
  readonly detail: StepRunReasonDetail | null
  readonly retryAt: string | null
}

export const workItemLatestStepRunReason = (
  workItem: WorkItemRecord,
): WorkItemLatestStepRunReason | null => {
  const latest = latestStepRun(workItem)
  if (latest === undefined) {
    return null
  }
  const detail = parseReasonDetail(latest.reasonDetail)
  return {
    code: latest.reasonCode,
    message: latest.reasonMessage,
    detail,
    retryAt: detail?.retryAt ?? null,
  }
}

/**
 * Cumulative wall-clock execution time for a phase across every attempt in
 * the same Work Item. Prior failed, timed-out, and Needs Human attempts stay
 * included so retries and continues do not reset the displayed timer.
 * Null when no attempt has started yet (first attempt still queued).
 */
export const cumulativeExecutionDurationMs = (
  stepRuns: readonly Pick<StepRunRecord, "executionDurationMs">[],
): number | null => {
  let total = 0
  let hasStartedAttempt = false
  for (const stepRun of stepRuns) {
    if (stepRun.executionDurationMs === null) continue
    hasStartedAttempt = true
    total += stepRun.executionDurationMs
  }
  return hasStartedAttempt ? total : null
}

/**
 * Earlier investigations in the collapsed status-checks phase, one chip per
 * wording. Only runs with a recorded handoff qualify. The latest chip already
 * carries the phase duration, so these have none.
 */
const pastInvestigationLabels = (
  priorRuns: readonly StepRunRecord[],
  latestWording: string,
) => {
  const wordings = new Set<string>()
  for (const run of priorRuns) {
    if (
      run.step !== "investigate_pr_status_checks" ||
      run.statusCheckHandoff == null
    ) {
      continue
    }
    const wording = lifecyclePhaseLabel(
      "github_status_checks",
      run.step,
      run.statusCheckHandoff,
    )
    if (wording !== latestWording) wordings.add(wording)
  }
  // Results are linked to a run only when it succeeds.
  return [...wordings].map((wording) => ({
    phase: "GITHUB_STATUS_CHECKS",
    label: `${wording}: ${statusLabel("succeeded")}`,
    status: "SUCCEEDED",
    durationMs: null,
  }))
}

export const lifecycleLabels = (workItem: WorkItemRecord) => {
  const latestRuns = new Map<LifecyclePhase, StepRunRecord>()
  const runsByPhase = new Map<LifecyclePhase, StepRunRecord[]>()
  for (const stepRun of workItem.stepRuns) {
    const phase = lifecyclePhase(stepRun.step)
    latestRuns.set(phase, stepRun)
    const runs = runsByPhase.get(phase)
    if (runs === undefined) {
      runsByPhase.set(phase, [stepRun])
    } else {
      runs.push(stepRun)
    }
  }
  const finalStepRun = latestStepRun(workItem)
  const finalPhase =
    workItem.state === "needs_human" && finalStepRun !== undefined
      ? lifecyclePhase(finalStepRun.step)
      : null
  const waitingForCiToFinish = isWaitingForCiToFinish(workItem)

  return [...latestRuns].flatMap(([phase, stepRun]) => {
    const status: WorkItemStatus =
      phase === finalPhase
        ? "needs_human"
        : phase === "implement" && waitingForCiToFinish
          ? "waiting_for_ci_to_finish"
          : stepRunDisplayStatus(stepRun)
    const reviewRunningPhase =
      phase === "review" && status === "running"
        ? stepRun.reasonCode === STEP_RUN_REASON.reviewApplyingFindings ||
          stepRun.reasonMessage === REVIEW_APPLYING_FINDINGS_MESSAGE
          ? REVIEW_APPLYING_FINDINGS_MESSAGE
          : stepRun.reasonCode === STEP_RUN_REASON.reviewPreCommit ||
              stepRun.reasonMessage === REVIEW_PRE_COMMIT_MESSAGE
            ? REVIEW_PRE_COMMIT_MESSAGE
            : stepRun.reasonCode === STEP_RUN_REASON.reviewAssessingRerun ||
                stepRun.reasonMessage === REVIEW_ASSESSING_RERUN_MESSAGE
              ? REVIEW_ASSESSING_RERUN_MESSAGE
              : stepRun.reasonCode === STEP_RUN_REASON.reviewReviewing ||
                  stepRun.reasonMessage == null ||
                  stepRun.reasonMessage === "" ||
                  stepRun.reasonMessage === REVIEW_REVIEWING_MESSAGE
                ? REVIEW_REVIEWING_MESSAGE
                : stepRun.reasonMessage
        : null
    const waitingReview =
      phase === "review" &&
      status === "queued" &&
      isCapacityWaitReason(stepRun.reasonCode)
    const outcome =
      reviewRunningPhase !== null
        ? reviewRunningPhase
        : waitingReview
          ? reviewWaitingMessage(stepRun.reasonDetail)
          : phase === "decide_pr_merge" && status === "needs_human"
            ? "Human review before merge"
            : phase === "decide_pr_merge" && status === "succeeded"
              ? "Clanker may merge"
              : phase === "merge_pr" &&
                  status === "succeeded" &&
                  stepRun.reasonCode !== STEP_RUN_REASON.mergeRevalidation
                ? "Merged"
                : statusLabel(status)
    const handoff =
      stepRun.statusCheckHandoff ??
      (stepRun.status === "succeeded"
        ? null
        : workItem.pendingStatusCheckHandoff)
    const wording = lifecyclePhaseLabel(phase, stepRun.step, handoff)
    const latestLabel = {
      phase: phase.toUpperCase(),
      label: `${wording}: ${outcome}`,
      status: status.toUpperCase(),
      durationMs: cumulativeExecutionDurationMs(runsByPhase.get(phase) ?? []),
    }
    // Keep a cooldown from adding a second Build chip when polling resumes.
    if (status === "waiting_for_ci_to_finish") return [latestLabel]

    const priorRuns = (runsByPhase.get(phase) ?? []).slice(0, -1)
    const pastInvestigations = pastInvestigationLabels(priorRuns, wording)
    const priorPostponedCount = priorRuns.filter(
      (run) => run.status === "postponed",
    ).length
    if (priorPostponedCount === 0) return [...pastInvestigations, latestLabel]

    const attemptLabel = priorPostponedCount === 1 ? "attempt" : "attempts"
    return [
      {
        phase: phase.toUpperCase(),
        label: `${lifecyclePhaseLabel(phase)}: Postponed (${priorPostponedCount} prior ${attemptLabel})`,
        status: "POSTPONED",
        durationMs: null,
      },
      ...pastInvestigations,
      latestLabel,
    ]
  })
}

export const workItemStateLabel = (workItem: WorkItemRecord): string => {
  const decisionLabel = decisionNeededLabel(workItem)
  if (decisionLabel !== null) {
    return decisionLabel
  }
  if (workItemIsTerminal(workItem)) {
    return statusLabel(workItem.state)
  }
  const step = workItem.state as OperationalLifecycleStep
  return lifecyclePhaseLabel(
    lifecyclePhase(step),
    step,
    // A handled investigation can still be the current step, such as when paused.
    workItem.pendingStatusCheckHandoff ??
      latestStepRun(workItem)?.statusCheckHandoff,
  )
}
