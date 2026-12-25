import { dirname } from "node:path"
import { Clock, Duration, Effect, FileSystem, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"
import {
  AgentBackend,
  AgentBackendStartupTimeoutError,
  agentBackendLabel,
  formatAgentBackendStartupTimeoutMessage,
} from "@ready-for-agent/agent-backend"
import { DbService } from "@ready-for-agent/db-service"
import { CurrentStepRun, asAgentDecision } from "./capacity-gate.js"
import { runGitInWorktree } from "./checkout-execution.js"
import {
  DECISION_NEEDED_RESULT_LINE,
  parseDecisionNeeded,
} from "./decision-needed.js"
import { loadImplementIssue } from "./implement-recovery.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import { preCommit } from "./pre-commit.js"
import {
  classifyUnparsedResult,
  formatResultLineFailure,
  lastValidResult,
} from "./result-line.js"
import {
  ReviewInvalidWorktreeContextError,
  ReviewOpenCodeError,
  ReviewResultError,
  ReviewSessionContextMissingError,
  ReviewWorktreeContextMissingError,
} from "./review-errors.js"
import { promptUserContentSection } from "./sanitize-prompt-user-content.js"
import { readScopeHandoff, scopeGuidance } from "./scope-handoff.js"
import {
  DEFAULT_LIFECYCLE_MAX_DURATIONS,
  REVIEW_APPLYING_FINDINGS_MESSAGE,
  REVIEW_ASSESSING_RERUN_MESSAGE,
  REVIEW_PRE_COMMIT_MESSAGE,
  REVIEW_REVIEWING_MESSAGE,
  STEP_RUN_REASON,
} from "./types.js"
import { unwrapSentinelArgument } from "./unwrap-sentinel-argument.js"

/**
 * Operator-facing Review agent failure text. Retains the specific startup
 * timeout cause so Step Run diagnostics are not only the generic wrapper.
 */
export const reviewAgentFailureMessage = (
  backendLabel: string,
  action: string,
  cause: unknown,
  diagnostics?: {
    readonly model?: string
    readonly phase?: string
  },
): string => {
  if (cause instanceof AgentBackendStartupTimeoutError) {
    return formatAgentBackendStartupTimeoutMessage({
      backendLabel,
      action,
      cause,
      ...(diagnostics?.model !== undefined ? { model: diagnostics.model } : {}),
      ...(diagnostics?.phase !== undefined ? { phase: diagnostics.phase } : {}),
    })
  }
  if (cause instanceof Error && cause.message.trim() !== "") {
    return `${backendLabel} failed ${action}: ${cause.message}`
  }
  return `${backendLabel} failed ${action}`
}

/** Durable Review Progress Checkpoint kinds persisted on the Step Run. */
export const REVIEW_PROGRESS_CHECKPOINT_KIND = {
  reviewing: "reviewing",
  verifiedApply: "verified_apply",
} as const

export type ReviewProgressCheckpointKind =
  (typeof REVIEW_PROGRESS_CHECKPOINT_KIND)[keyof typeof REVIEW_PROGRESS_CHECKPOINT_KIND]

const isReviewProgressCheckpointKind = (
  value: string,
): value is ReviewProgressCheckpointKind =>
  value === REVIEW_PROGRESS_CHECKPOINT_KIND.reviewing ||
  value === REVIEW_PROGRESS_CHECKPOINT_KIND.verifiedApply

const formatTimeoutInterval = (interval: Duration.Duration): string => {
  const ms = Duration.toMillis(interval)
  if (ms > 0 && ms % 60_000 === 0) {
    const minutes = ms / 60_000
    return minutes === 1 ? "1 minute" : `${minutes} minutes`
  }
  if (ms > 0 && ms % 1_000 === 0) {
    const seconds = ms / 1_000
    return seconds === 1 ? "1 second" : `${seconds} seconds`
  }
  return ms === 1 ? "1 millisecond" : `${ms} milliseconds`
}

const checkpointKindLabel = (kind: ReviewProgressCheckpointKind): string =>
  kind === REVIEW_PROGRESS_CHECKPOINT_KIND.verifiedApply
    ? "verified apply"
    : "reviewing"

/** Operator-facing Review timeout when no Review Progress Checkpoint completed. */
export const formatReviewNoProgressTimeoutMessage = (input: {
  readonly interval: Duration.Duration
  readonly checkpointKind: string | null
  readonly checkpointAt: number | null
}): string => {
  const intervalLabel = formatTimeoutInterval(input.interval)
  const kind = input.checkpointKind
  const checkpoint =
    input.checkpointAt === null ||
    kind === null ||
    !isReviewProgressCheckpointKind(kind)
      ? "no checkpoint has completed"
      : `last checkpoint: ${checkpointKindLabel(kind)} at ${new Date(input.checkpointAt).toISOString()}`
  return `Review made no completed-checkpoint progress for ${intervalLabel} (${checkpoint})`
}

/** Max build-model apply rounds per Review Step Run before Needs Human. */
export const MAX_REVIEW_FIX_ROUNDS = 6

/** Review Fix Rounds after which further findings prompt one design check. */
export const REVIEW_DESIGN_CHECK_ROUNDS = 3

/** Operator-visible reason when Review Fix Rounds are exhausted. */
export const REVIEW_FIX_LIMIT_REASON = `Review fix limit reached (${MAX_REVIEW_FIX_ROUNDS}); inspect the worktree or address remaining findings, then Retry.`

/** Needs Human when high-severity findings remain unresolved after apply. */
export const REVIEW_UNRESOLVED_HIGH_REASON =
  "Unresolved high-severity Review Findings require human attention."

/**
 * Needs Human when apply-findings made no worktree changes and the outcome
 * remains unknowable after one verdict-repair turn.
 */
export const REVIEW_UNPARSEABLE_APPLY_REASON =
  "Apply-findings outcome was unparseable after one verdict-repair turn; inspect the worktree or address remaining findings, then Retry."

/**
 * Needs Human when the builder defers an original high-severity review
 * rather than resolving or clearing it with evidence.
 */
export const REVIEW_HIGH_UNCHANGED_REASON =
  "High-severity Review Findings were not fixed; human attention required."

/** Aggregate impact of Review Findings in one reviewing pass. */
export type ReviewSeverity = "low" | "medium" | "high"

/** Unresolved severity eligible for deferral (never high). */
export type DeferredReviewSeverity = "low" | "medium"

/** Final Review step outcome after reviewing, optional apply, and fix rounds. */
export type ReviewResult =
  | { readonly _tag: "clean" }
  | { readonly _tag: "cleared"; readonly reason: string }
  | {
      readonly _tag: "deferred"
      readonly severity: DeferredReviewSeverity
      readonly reason: string
    }
  | {
      readonly _tag: "accepted"
      readonly reason: string
      readonly deferred: {
        readonly severity: DeferredReviewSeverity
        readonly reason: string
      } | null
    }
  | { readonly _tag: "needs_human"; readonly reason: string }
  | { readonly _tag: "decision_needed"; readonly request: string }

/** Machine-readable outcome of the reviewing pass only. */
export type ReviewingPassResult =
  | { readonly _tag: "clean" }
  | { readonly _tag: "has_findings"; readonly severity: ReviewSeverity }

/** Machine-readable outcome of the apply-findings pass. */
export type ApplyReviewResult =
  | { readonly _tag: "fixed" }
  | {
      readonly _tag: "fixed_and_deferred"
      readonly severity: DeferredReviewSeverity
      readonly reason: string
    }
  | {
      readonly _tag: "deferred"
      readonly severity: DeferredReviewSeverity
      readonly reason: string
    }
  | { readonly _tag: "cleared"; readonly reason: string }
  | { readonly _tag: "unresolved_high"; readonly reason: string }

/** Machine-readable outcome of a Review Rerun Assessment. */
export type RerunAssessmentResult =
  | { readonly _tag: "accepted"; readonly reason: string }
  | { readonly _tag: "rerun_required"; readonly reason: string }

/** The design check can only continue repairs or ask for a decision. */
export type DesignCheckResult = {
  readonly _tag: "continue"
  readonly reason: string
}

const SEVERITY_RUBRIC = [
  "Severity measures finding impact, not expected fix effort:",
  "low = no plausible runtime or contract impact;",
  "medium = bounded behavior or correctness impact;",
  "high = security, data-loss, major-contract, or broad/systemic impact.",
].join(" ")

const FINDING_VALIDITY = [
  "Validate evidence and scope before assigning severity. A Review Finding must identify a regression introduced by this change or an unmet requirement within the agreed scope.",
  "For each finding, cite the requirement or changed behavior, a failing example or concrete code path with applicable preconditions, and the resulting impact. A production incident is not required, but an unverified possibility is not a demonstrated defect.",
  "Keep pre-existing out-of-scope limitations and speculative hardening in a separate non-blocking Follow-up observations section; exclude them from the Review Findings severity and result marker. Respect operator-accepted limitations. Potential impact alone does not authorize broader implementation.",
].join("\n")

/** Persist deferred severity + rationale on the completed Review Step Run. */
export const formatDeferredReviewSummary = (
  severity: DeferredReviewSeverity,
  reason: string,
): string => `${severity}: ${reason}`

/** Persist Accepted Review Outcome rationale (and any deferred remainder). */
export const formatAcceptedReviewSummary = (
  reason: string,
  deferred: {
    readonly severity: DeferredReviewSeverity
    readonly reason: string
  } | null,
): string =>
  deferred === null
    ? reason
    : `${reason} (deferred ${deferred.severity}: ${deferred.reason})`

const INSPECTION_ONLY =
  "This pass is inspection only: read the diff and relevant files. Do not run builds, tests, type checks, linters or other project checks, even when repository instructions ask for them; the harness runs those checks separately. Support findings by reasoning from the code. Every delegate has the same limits: pass them on."

const decisionOption = [
  "Or, only for an unresolved operator decision, stop without expanding scope. Give the concrete question, context, options and a recommendation where possible before this sole final line:",
  DECISION_NEEDED_RESULT_LINE,
].join("\n")

export const buildReviewingPrompt = () =>
  [
    "Review uncommitted worktree changes.",
    "Reassess the entire current product diff, including fixes and new regressions, for a fresh verdict; exclude `.ready-for-agent/` harness metadata from the product diff.",
    "Do not edit product files, commit, push, open pull requests, or apply findings in this turn. Only the harness scope handoff may be updated to record existing scope decisions.",
    INSPECTION_ONLY,
    FINDING_VALIDITY,
    SEVERITY_RUBRIC,
    "End your final response with exactly one machine-readable result line:",
    "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
    "when there are no in-scope, evidenced Review Findings (follow-up observations do not prevent CLEAN), or",
    "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
    "using the highest Review Severity among the findings.",
    decisionOption,
  ].join("\n")

export const buildReviewVerdictPrompt = () =>
  [
    "The reviewing pass immediately above has completed.",
    "Do not review again, edit files, or add explanatory prose.",
    "Use only in-scope, evidenced Review Findings from the existing report. Follow-up observations are non-blocking and do not contribute severity.",
    SEVERITY_RUBRIC,
    "Classify the existing report. If it reported any Review Findings, respond exactly:",
    "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
    "using the highest Review Severity among those findings.",
    "Otherwise respond exactly:",
    "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
  ].join("\n")

const buildApplyFindingsPrompt = () =>
  [
    "Address the latest review. Interpret those findings. Fix only what should be fixed now.",
    FINDING_VALIDITY,
    "A severity label is not proof. Findings of any reported severity may be cleared with evidence that they are disproven, pre-existing and outside the agreed scope, or covered by an explicit operator-accepted limitation. Cite the code evidence or operator decision for every clearance; uncertainty or implementation cost alone is not a clearance.",
    "Valid low- and medium-severity findings may be deferred with a reason. Valid unresolved high-severity findings require a fix within the agreed scope or a human decision; do not silently defer them or expand scope to satisfy them.",
    "Prefer the smallest sufficient correction. Consider removing unnecessary work that caused a finding before extending it. If meeting a requirement needs broader work, request a scope decision instead of implementing that expansion.",
    "Verify the reported defects and regressions caused by their fixes, then return the result. The harness owns the next full review. Do not launch another full-worktree review or review subagents during this repair pass.",
    "Do not commit, push, open pull requests, or start unrelated rework.",
    "End your final response with exactly one machine-readable result line:",
    "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
    "when you changed the worktree and no findings remain deferred,",
    "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: <low|medium>: <short reason>",
    "when you changed the worktree and also deferred remaining low/medium findings (identify the issue and why in the reason),",
    "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: <low|medium>: <short reason>",
    "when you did not change the worktree and only low/medium findings remain (defer them),",
    "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: <short reason>",
    "when you clear every finding, of any reported severity, with an evidence-backed reason and no product changes,",
    "or",
    "READY_FOR_AGENT_RESULT: REVIEW_UNRESOLVED_HIGH: <short reason>",
    "when high-severity findings remain unresolved or disputed without a fix.",
    decisionOption,
  ].join("\n")

export const buildApplyFindingsVerdictPrompt = () =>
  [
    "The apply pass immediately above is complete.",
    "Do not review again, edit files, use tools, or change the worktree.",
    "Report only the machine-readable apply outcome for that already-completed pass.",
    "End your final response with exactly one of:",
    "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
    "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: <low|medium>: <short reason>",
    "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: <low|medium>: <short reason>",
    "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: <short reason>",
    "READY_FOR_AGENT_RESULT: REVIEW_UNRESOLVED_HIGH: <short reason>",
  ].join("\n")

export const buildRerunAssessmentPrompt = () =>
  [
    "A prior build-model pass applied low-severity Review Findings, then nested Pre-Commit ran in this Session.",
    "Using only this Session's account of those apply and Pre-Commit changes, decide whether another full reviewing pass is required.",
    "Do not edit product files, commit, push, open pull requests, re-review the whole worktree, capture repository snapshots, or compute diffs.",
    "Accept without rerun only when remediation was direct, localized, and semantics-preserving relative to the low-severity findings.",
    "Require a full reviewing pass when remediation changed behavior, contracts, schemas, dependencies, security posture, concurrency, broad generated files, expanded beyond the findings, or when you are uncertain.",
    "End your final response with exactly one machine-readable result line:",
    "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: <short reason>",
    "when the remediation may advance without another reviewing pass, or",
    "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: <short reason>",
    "when a full reviewing pass is required.",
    decisionOption,
  ].join("\n")

export const buildDesignCheckPrompt = () =>
  [
    "Repeated Review repairs are still followed by findings. Before another repair, assess whether the approach is wrong.",
    "Compare the original problem, the findings and repairs so far, and the size of the change. Decide whether the findings share a cause in the chosen design or in an over-strict requirement, or are unrelated defects.",
    "This is an assessment only. Do not edit product files, commit, push, open pull requests, launch reviewers, or repair anything. You cannot accept or clear findings, relax scope, or declare the review clean; only the operator can accept a limitation or relax a requirement.",
    INSPECTION_ONLY,
    "If they share such a cause, ask the operator to decide. Name the cause and the findings it explains, then propose the simplest alternative, including any requirement to relax. Offer three options: adopt the alternative, accept the findings as limitations (state their severity and impact), or continue repairing the current design. Give a recommendation, then end with this sole result line:",
    DECISION_NEEDED_RESULT_LINE,
    "If the operator already chose to continue repairing despite the same cause, respect that decision and do not ask again unless the evidence has materially changed.",
    "If they are unrelated defects, or the evidence does not establish a shared cause, end with this sole result line instead:",
    "READY_FOR_AGENT_RESULT: REVIEW_DESIGN_CONTINUE: <short reason>",
  ].join("\n")

const REVIEWING_RESULT_NAMES = new Set(["REVIEW_CLEAN", "REVIEW_HAS_FINDINGS"])

const APPLY_RESULT_NAMES = new Set([
  "REVIEW_FIXED",
  "REVIEW_FIXED_AND_DEFERRED",
  "REVIEW_DEFERRED",
  "REVIEW_CLEARED",
  "REVIEW_UNRESOLVED_HIGH",
])

type ReviewFixRound = {
  readonly severity: ReviewSeverity
  readonly findings: string
  readonly repair: string
}

const ROUND_REPORT_CHAR_LIMIT = 2_000

const boundReport = (report: string): string => {
  const text = report.trim()
  return text.length <= ROUND_REPORT_CHAR_LIMIT
    ? text
    : `${text.slice(0, ROUND_REPORT_CHAR_LIMIT)}… (truncated; the full report is in this Session)`
}

const HARNESS_ARTIFACT_PATHSPEC = ":(exclude).ready-for-agent"

type MixedDeferral = Extract<ApplyReviewResult, { _tag: "fixed_and_deferred" }>

const deferredContext = (deferred: MixedDeferral | null) =>
  deferred === null
    ? ""
    : [
        "Previous repair deferred (agent report, neither operator acceptance nor evidence of a clean review):",
        promptUserContentSection(
          "diagnostics",
          formatDeferredReviewSummary(deferred.severity, deferred.reason),
        ),
        "Apply explicit operator decisions. Investigate new or materially changed findings normally; unresolved high findings still block. If the same deferred issue alone remains, evidence is materially unchanged and only the operator can resolve it, ask for the scope decision now, even on the final review. Ordinary low/medium deferrals need no decision.",
      ].join("\n")

type ReviewTurn =
  | { role: "reviewer"; deferred: MixedDeferral | null }
  | { role: "builder"; severity: ReviewSeverity }
  | { role: "assessment"; deferred: MixedDeferral | null }

const continuation = (role: ReviewTurn["role"]) => {
  switch (role) {
    case "reviewer":
      return [
        "Review the entire current product diff afresh, including fixes and new regressions. Exclude .ready-for-agent/. Apply the retained evidence and severity rules. Only scope records may be updated. No product edits, commit, push or PR.",
        INSPECTION_ONLY,
        "End with exactly one result line:\nREADY_FOR_AGENT_RESULT: REVIEW_CLEAN\nor, for evidenced findings at the highest impact:\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
        decisionOption,
      ].join("\n")
    case "builder":
      return [
        "Repair the latest findings within scope under the retained evidence and clearance rules. Verify fixes and regressions. Never defer unresolved high findings. No full review, review subagents, commit, push or PR.",
        "End with one READY_FOR_AGENT_RESULT: followed by REVIEW_FIXED, REVIEW_FIXED_AND_DEFERRED: <low|medium>: <issue and reason>, REVIEW_DEFERRED: <low|medium>: <reason>, REVIEW_CLEARED: <evidence> or REVIEW_UNRESOLVED_HIGH: <reason>.",
        decisionOption,
      ].join("\n")
    case "assessment":
      return buildRerunAssessmentPrompt()
  }
}

const reviewTurnPrompt = (
  context: LifecycleStepContext,
  worktreePath: string,
  turn: ReviewTurn,
) =>
  Effect.gen(function* () {
    const { path, section } = yield* readScopeHandoff(context, worktreePath)
    const task =
      turn.role === "reviewer"
        ? buildReviewingPrompt()
        : turn.role === "builder"
          ? buildApplyFindingsPrompt()
          : buildRerunAssessmentPrompt()
    const instructions = `${task}\n\nLocal Review ${turn.role} for ${context.workItemId}\n${scopeGuidance(path, false)}\n`
    const current =
      turn.role === "builder"
        ? `The latest reviewing pass reported severity ${turn.severity} (REVIEW_HAS_FINDINGS: ${turn.severity}).`
        : deferredContext(turn.deferred)
    const prompt = instructions + (current ? `${current}\n` : "") + section
    // OpenCode may compact after session export, before the first model request.
    // Keep the exact role guidance accessible until this turn settles.
    if (context.agentBackend !== "opencode") return { prompt }
    const fs = yield* FileSystem.FileSystem
    const fallback = yield* fs
      .makeTempFileScoped({
        directory: dirname(path),
        prefix: "review-",
        suffix: ".md",
      })
      .pipe(
        Effect.tap((file) => fs.writeFileString(file, instructions)),
        Effect.tapError((error) =>
          Effect.logDebug(
            "Review guidance file unavailable; sending full prompt",
            {
              workItemId: context.workItemId,
              role: turn.role,
              reason: error.message,
            },
          ),
        ),
        Effect.orElseSucceed(() => null),
      )
    if (!fallback) return { prompt }
    return {
      prompt,
      promptFromHistory: (history: readonly string[]) => {
        // A continuation left behind by compaction cannot authorize reuse.
        if (
          !history.some(
            (p) =>
              p.startsWith(instructions) &&
              p.includes("\n<scope_handoff>") &&
              p.endsWith("</scope_handoff>"),
          )
        )
          return prompt
        const latestScope = [...history]
          .reverse()
          .find((p) => p.includes("<scope_handoff>"))
        return [
          `If the full ${turn.role} instructions are missing or uncertain (including after compaction), read them from "${fallback}" before acting.`,
          continuation(turn.role),
          `Read ${path} now. Reconcile with the Issue and explicit operator decisions (which override it); record changes and pass the complete reconciled handoff to every delegate. Never infer acceptance.`,
          current,
          latestScope?.endsWith(`\n${section}`) ? "" : section,
        ]
          .filter(Boolean)
          .join("\n")
      },
    }
  })

/** Tracked and staged changes since the Work Item started, plus new files. */
const changeSize = (context: LifecycleStepContext, worktreePath: string) =>
  Effect.gen(function* () {
    const diff = yield* runGitInWorktree(worktreePath, [
      "diff",
      "--shortstat",
      context.startingCommitOid?.trim() || "HEAD",
      "--",
      ".",
      HARNESS_ARTIFACT_PATHSPEC,
    ])
    const untracked = yield* runGitInWorktree(worktreePath, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "--",
      ".",
      HARNESS_ARTIFACT_PATHSPEC,
    ])
    if (diff.exitCode !== 0 || untracked.exitCode !== 0) return null
    const newFiles = untracked.stdout.split("\n").filter(Boolean).length
    return [
      diff.stdout.trim() || "no tracked changes",
      ...(newFiles > 0 ? [`${newFiles} untracked files`] : []),
    ].join("; ")
  }).pipe(
    Effect.orElseSucceed(() => null),
    Effect.map((size) => size ?? "unavailable; inspect the worktree diff"),
  )

const designCheckPrompt = (
  context: LifecycleStepContext,
  worktreePath: string,
  rounds: readonly ReviewFixRound[],
  latest: Pick<ReviewFixRound, "severity" | "findings">,
) =>
  Effect.gen(function* () {
    const { path, section } = yield* readScopeHandoff(context, worktreePath)
    // Internal Work Items have no Issue; their task is in the Session and scope.
    const issue =
      context.origin !== undefined && context.origin !== "issue"
        ? null
        : yield* loadImplementIssue(context).pipe(
            Effect.orElseSucceed(() =>
              context.issueTitle === null
                ? null
                : { title: context.issueTitle, body: "" },
            ),
          )
    const history = [
      ...rounds.map((round, index) =>
        [
          `Round ${index + 1} findings (${round.severity}):`,
          boundReport(round.findings),
          `Round ${index + 1} repair:`,
          boundReport(round.repair),
        ].join("\n"),
      ),
      `Latest findings, not yet repaired (${latest.severity}):\n${boundReport(latest.findings)}`,
    ].join("\n\n")
    return [
      buildDesignCheckPrompt(),
      "",
      `Local Review design check for ${context.workItemId}`,
      scopeGuidance(path, false),
      "Original problem:",
      ...(issue === null
        ? ["Use the task given at the start of this Session."]
        : [
            promptUserContentSection("issue_title", issue.title),
            issue.body.trim() === ""
              ? "Read the Issue linked in the scope handoff for its full description."
              : promptUserContentSection("issue_body", issue.body),
          ]),
      `Current size of the change: ${yield* changeSize(context, worktreePath)}`,
      `Findings and repairs in this Review (${rounds.length} rounds):`,
      promptUserContentSection("diagnostics", history),
      section,
    ].join("\n")
  })

const parseSeverity = (raw: string): ReviewSeverity | null => {
  const value = unwrapSentinelArgument(raw).toLowerCase()
  if (value === "low" || value === "medium" || value === "high") {
    return value
  }
  return null
}

const parseDeferredSeverity = (raw: string): DeferredReviewSeverity | null => {
  const severity = parseSeverity(raw)
  if (severity === "low" || severity === "medium") {
    return severity
  }
  return null
}

const boundReason = (reason: string): string =>
  unwrapSentinelArgument(reason).slice(0, 500)

const tryParseReviewLine = (line: string): ReviewingPassResult | null => {
  if (/^READY_FOR_AGENT_RESULT:\s*REVIEW_CLEAN$/i.test(line)) {
    return { _tag: "clean" }
  }

  const hasFindings = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_HAS_FINDINGS\s*:\s*(.+)$/i,
  )
  if (hasFindings?.[1] !== undefined) {
    const severity = parseSeverity(hasFindings[1])
    if (severity !== null) {
      return { _tag: "has_findings", severity }
    }
  }

  return null
}

/**
 * Parse the last valid READY_FOR_AGENT_RESULT marker from a reviewing pass,
 * tolerating explanatory prose and other non-matching candidate lines.
 * Returns null only when no candidate line parses to a known marker.
 */
export const parseReviewResult = (output: string): ReviewingPassResult | null =>
  lastValidResult(output, tryParseReviewLine)

const tryParseApplyReviewLine = (line: string): ApplyReviewResult | null => {
  if (/^READY_FOR_AGENT_RESULT:\s*REVIEW_FIXED$/i.test(line)) {
    return { _tag: "fixed" }
  }

  const fixedAndDeferred = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_FIXED_AND_DEFERRED\s*:\s*([^:]+)\s*:\s*(.+)$/i,
  )
  if (
    fixedAndDeferred?.[1] !== undefined &&
    fixedAndDeferred[2] !== undefined &&
    fixedAndDeferred[2].trim() !== ""
  ) {
    const severity = parseDeferredSeverity(fixedAndDeferred[1])
    if (severity !== null) {
      return {
        _tag: "fixed_and_deferred",
        severity,
        reason: boundReason(fixedAndDeferred[2]),
      }
    }
    // High is not a legal deferral, but the marker already states that
    // high findings remain. Treat it as unresolved high instead of
    // sending the apply-verdict through another repair turn.
    if (parseSeverity(fixedAndDeferred[1]) === "high") {
      return {
        _tag: "unresolved_high",
        reason: boundReason(fixedAndDeferred[2]),
      }
    }
  }

  const deferred = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_DEFERRED\s*:\s*([^:]+)\s*:\s*(.+)$/i,
  )
  if (
    deferred?.[1] !== undefined &&
    deferred[2] !== undefined &&
    deferred[2].trim() !== ""
  ) {
    const severity = parseDeferredSeverity(deferred[1])
    if (severity !== null) {
      return {
        _tag: "deferred",
        severity,
        reason: boundReason(deferred[2]),
      }
    }
    if (parseSeverity(deferred[1]) === "high") {
      return {
        _tag: "unresolved_high",
        reason: boundReason(deferred[2]),
      }
    }
  }

  const cleared = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_CLEARED\s*:\s*(.+)$/i,
  )
  if (cleared?.[1] !== undefined && cleared[1].trim() !== "") {
    return {
      _tag: "cleared",
      reason: boundReason(cleared[1]),
    }
  }

  const unresolvedHigh = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_UNRESOLVED_HIGH\s*:\s*(.+)$/i,
  )
  if (unresolvedHigh?.[1] !== undefined && unresolvedHigh[1].trim() !== "") {
    return {
      _tag: "unresolved_high",
      reason: boundReason(unresolvedHigh[1]),
    }
  }

  return null
}

/**
 * Parse the last valid READY_FOR_AGENT_RESULT marker from an apply-findings
 * pass, tolerating explanatory prose and other non-matching candidate lines.
 * Returns null only when no candidate line parses to a known marker.
 * Recognized REVIEW_DEFERRED and REVIEW_FIXED_AND_DEFERRED lines whose
 * severity argument is high are normalized to unresolved_high.
 */
export const parseApplyReviewResult = (
  output: string,
): ApplyReviewResult | null => lastValidResult(output, tryParseApplyReviewLine)

const tryParseRerunAssessmentLine = (
  line: string,
): RerunAssessmentResult | null => {
  const notRequired = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_RERUN_NOT_REQUIRED\s*:\s*(.+)$/i,
  )
  if (notRequired?.[1] !== undefined && notRequired[1].trim() !== "") {
    return {
      _tag: "accepted",
      reason: boundReason(notRequired[1]),
    }
  }

  const required = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_RERUN_REQUIRED\s*:\s*(.+)$/i,
  )
  if (required?.[1] !== undefined && required[1].trim() !== "") {
    return {
      _tag: "rerun_required",
      reason: boundReason(required[1]),
    }
  }

  return null
}

/**
 * Parse the last valid READY_FOR_AGENT_RESULT marker from a Review Rerun
 * Assessment, tolerating explanatory prose and other non-matching candidate
 * lines. Returns null only when no candidate line parses to a known marker.
 */
export const parseRerunAssessmentResult = (
  output: string,
): RerunAssessmentResult | null =>
  lastValidResult(output, tryParseRerunAssessmentLine)

const tryParseDesignCheckLine = (line: string): DesignCheckResult | null => {
  const reason = line.match(
    /^READY_FOR_AGENT_RESULT:\s*REVIEW_DESIGN_CONTINUE\s*:\s*(.+)$/i,
  )?.[1]
  return reason === undefined || reason.trim() === ""
    ? null
    : { _tag: "continue", reason: boundReason(reason) }
}

/** Parse the last valid design-check marker; null when none is valid. */
export const parseDesignCheckResult = (
  output: string,
): DesignCheckResult | null => lastValidResult(output, tryParseDesignCheckLine)

const worktreeFingerprint = (worktreePath: string) =>
  Effect.gen(function* () {
    const status = yield* runGitInWorktree(worktreePath, [
      "status",
      "--porcelain",
      "--",
      ".",
      HARNESS_ARTIFACT_PATHSPEC,
    ])
    if (status.exitCode !== 0) {
      return null
    }
    const diff = yield* runGitInWorktree(worktreePath, [
      "diff",
      "HEAD",
      "--",
      ".",
      HARNESS_ARTIFACT_PATHSPEC,
    ])
    // Plain `git diff` exits 0 with a patch. `--exit-code` / `--quiet` and
    // some configs exit 1 when a diff exists. Both are usable snapshots.
    if (diff.exitCode !== 0 && diff.exitCode !== 1) {
      return null
    }
    const head = yield* runGitInWorktree(worktreePath, ["rev-parse", "HEAD"])
    if (head.exitCode !== 0) {
      return null
    }
    return [status.stdout, diff.stdout, head.stdout.trim()].join("\n")
  }).pipe(Effect.orElseSucceed(() => null))

const applyChangedWorktree = (
  before: string | null,
  after: string | null,
): boolean => before !== null && after !== null && before !== after

const resolveWorktreePath = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = context.worktreePath
    if (worktreePath === null || worktreePath.trim() === "") {
      return yield* new ReviewWorktreeContextMissingError({
        workItemId: context.workItemId,
        message: "Review requires a worktree path persisted by Create Worktree",
      })
    }

    const fs = yield* FileSystem.FileSystem
    const exists = yield* fs.exists(worktreePath)
    if (!exists) {
      return yield* new ReviewInvalidWorktreeContextError({
        workItemId: context.workItemId,
        worktreePath,
        message: `Worktree path does not exist: ${worktreePath}`,
      })
    }

    const stat = yield* fs.stat(worktreePath)
    if (stat.type !== "Directory") {
      return yield* new ReviewInvalidWorktreeContextError({
        workItemId: context.workItemId,
        worktreePath,
        message: `Worktree path is not a directory: ${worktreePath}`,
      })
    }

    return worktreePath
  })

const resolveSessionId = (context: LifecycleStepContext) => {
  const sessionId = context.sessionId
  if (sessionId === null || sessionId.trim() === "") {
    return Effect.fail(
      new ReviewSessionContextMissingError({
        workItemId: context.workItemId,
        message:
          "Review requires a Session ID persisted by a successful Implement Step Run",
      }),
    )
  }
  return Effect.succeed(sessionId)
}

const REVIEW_WAITING_MESSAGE = "Waiting to review"

/** Name what a Review Step Run that is waiting for capacity will do next. */
export const reviewWaitingMessage = (reasonDetail: string | null): string => {
  const detail = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({ reviewWaiting: Schema.String })),
  )(reasonDetail)
  return Option.isSome(detail)
    ? detail.value.reviewWaiting
    : REVIEW_WAITING_MESSAGE
}

/**
 * `waitingMessage` names the next activity, which can be narrower than the
 * phase. It is kept in `reason_detail` because a capacity wait hides the reason.
 */
const markReviewPhase = (
  reasonCode: string,
  reasonMessage: string,
  waitingMessage: string,
  logLabel: string,
) =>
  Effect.gen(function* () {
    const current = yield* CurrentStepRun
    if (current === null) {
      return
    }
    const sql = yield* SqlClient.SqlClient
    const db = yield* DbService
    const now = yield* Clock.currentTimeMillis
    yield* sql.unsafe(
      `UPDATE step_run
     SET reason_code = ?,
         reason_message = ?,
         reason_detail = json_set(COALESCE(reason_detail, '{}'), '$.reviewWaiting', ?),
         updated_at = ?
     WHERE id = ?
       AND status = 'running'`,
      [reasonCode, reasonMessage, waitingMessage, now, current.stepRunId],
    )
    yield* db.notifyWorkItemsChanged(current.repositoryId)
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`Failed to mark Review Step Run as ${logLabel}`, {
        error,
      }),
    ),
    Effect.asVoid,
  )

const markReviewingPhase = markReviewPhase(
  STEP_RUN_REASON.reviewReviewing,
  REVIEW_REVIEWING_MESSAGE,
  REVIEW_WAITING_MESSAGE,
  "reviewing",
)

const markReviewVerdictPhase = markReviewPhase(
  STEP_RUN_REASON.reviewReviewing,
  REVIEW_REVIEWING_MESSAGE,
  "Waiting to report the verdict",
  "reviewing",
)

const markDesignCheckPhase = markReviewPhase(
  STEP_RUN_REASON.reviewReviewing,
  REVIEW_REVIEWING_MESSAGE,
  "Waiting to check the design",
  "reviewing",
)

const markApplyingFindingsPhase = markReviewPhase(
  STEP_RUN_REASON.reviewApplyingFindings,
  REVIEW_APPLYING_FINDINGS_MESSAGE,
  "Waiting to apply findings",
  "applying findings",
)

const markApplyVerdictPhase = markReviewPhase(
  STEP_RUN_REASON.reviewApplyingFindings,
  REVIEW_APPLYING_FINDINGS_MESSAGE,
  "Waiting to report the repair outcome",
  "applying findings",
)

const markReviewPreCommitPhase = markReviewPhase(
  STEP_RUN_REASON.reviewPreCommit,
  REVIEW_PRE_COMMIT_MESSAGE,
  "Waiting to run pre-commit",
  "pre-commit",
)

const markPreCommitRepairPhase = markReviewPhase(
  STEP_RUN_REASON.reviewPreCommit,
  REVIEW_PRE_COMMIT_MESSAGE,
  "Waiting to fix pre-commit failures",
  "pre-commit",
)

const nestedPreCommitProgress = {
  beforeCheck: markReviewPreCommitPhase,
  beforeRepair: markPreCommitRepairPhase,
}

const markAssessingRerunPhase = markReviewPhase(
  STEP_RUN_REASON.reviewAssessingRerun,
  REVIEW_ASSESSING_RERUN_MESSAGE,
  "Waiting to assess rerun",
  "assessing rerun",
)

const recordReviewProgressCheckpoint = (kind: ReviewProgressCheckpointKind) =>
  Effect.gen(function* () {
    const current = yield* CurrentStepRun
    if (current === null) {
      return
    }
    const sql = yield* SqlClient.SqlClient
    const now = yield* Clock.currentTimeMillis
    const rows = (yield* sql.unsafe(
      `SELECT session_wait_ms, session_wait_started_at
     FROM step_run
     WHERE id = ?
       AND status = 'running'`,
      [current.stepRunId],
    )) as readonly {
      readonly session_wait_ms: number | null
      readonly session_wait_started_at: number | null
    }[]
    const row = rows[0]
    if (row === undefined) {
      return
    }
    const completedWaitMs = Math.max(0, row.session_wait_ms ?? 0)
    const openWaitMs =
      row.session_wait_started_at === null
        ? 0
        : Math.max(0, now - row.session_wait_started_at)
    yield* sql.unsafe(
      `UPDATE step_run
     SET progress_checkpoint_at = ?,
         progress_checkpoint_kind = ?,
         progress_checkpoint_session_wait_ms = ?,
         updated_at = ?
     WHERE id = ?
       AND status = 'running'`,
      [now, kind, completedWaitMs + openWaitMs, now, current.stepRunId],
    )
  })

/** Keep the reason for continuing on the Step Run, beyond its transient phase. */
const recordDesignCheck = (reason: string) =>
  Effect.gen(function* () {
    const current = yield* CurrentStepRun
    if (current === null) {
      return
    }
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(
      `UPDATE step_run
     SET reason_detail = json_set(COALESCE(reason_detail, '{}'), '$.reviewDesignCheck', ?),
         updated_at = ?
     WHERE id = ?
       AND status = 'running'`,
      [reason, yield* Clock.currentTimeMillis, current.stepRunId],
    )
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Failed to record the Review design check", { error }),
    ),
  )

/**
 * Production Review Lifecycle Step — reviewing pass, optional apply-findings,
 * and on changed work a nested Pre-Commit then either a Review Rerun Assessment
 * (low severity) or a mandatory full reviewing pass (medium/high). Continues the
 * Implement OpenCode Session. Reviewing uses the review model/variant; applying
 * findings, nested Pre-Commit fix turns, and rerun assessments use the build
 * model/variant. A missing or malformed reviewing/apply marker gets one
 * no-tools verdict-repair turn. An unparseable apply that changed the worktree
 * counts as a Review Fix Round and revalidates; an unparseable unchanged apply
 * is Needs Human. Nested Pre-Commit failures fail the Review Step Run (retryable),
 * same spirit as standalone Pre-Commit. At most {@link MAX_REVIEW_FIX_ROUNDS}
 * changed apply rounds; assessment and reviewing turns do not independently
 * consume rounds. Further findings without clean/deferred/cleared/accepted
 * become Needs Human (not a failed Step Run). Once per Step Run, medium/high
 * findings after {@link REVIEW_DESIGN_CHECK_ROUNDS} rounds get a design check
 * before the next repair; it either asks for a decision or lets repairs go on.
 */
export const review = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = yield* resolveWorktreePath(context)
    const sessionId = yield* resolveSessionId(context)
    const timeout =
      context.maxDuration ?? DEFAULT_LIFECYCLE_MAX_DURATIONS.review
    const agentBackend = yield* AgentBackend
    const runTurn = (turn: ReviewTurn) =>
      Effect.scoped(
        Effect.gen(function* () {
          const reviewing = turn.role === "reviewer"
          return yield* agentBackend.continueTurn({
            sessionId,
            replyToPromptOnly: "verbatim",
            ...(yield* reviewTurnPrompt(context, worktreePath, turn)),
            cwd: worktreePath,
            model: reviewing ? context.reviewModel : context.model,
            thinkingLevel: reviewing
              ? context.reviewThinkingLevel
              : context.thinkingLevel,
            timeout,
          })
        }),
      )
    let fixRoundsUsed = 0
    let deferred: MixedDeferral | null = null
    let designChecked = false
    const rounds: ReviewFixRound[] = []

    for (;;) {
      yield* markReviewingPhase

      const reviewing = yield* runTurn({
        role: "reviewer",
        deferred,
      }).pipe(
        asAgentDecision,
        Effect.mapError(
          (cause) =>
            new ReviewOpenCodeError({
              message: reviewAgentFailureMessage(
                agentBackendLabel(context.agentBackend),
                "to review the Work Item",
                cause,
                {
                  model: context.reviewModel,
                  phase: STEP_RUN_REASON.reviewReviewing,
                },
              ),
              worktreePath,
              sessionId,
              cause,
            }),
        ),
      )

      const takeDecision = (output: string) =>
        Effect.gen(function* () {
          const parsed = parseDecisionNeeded(output)
          if (parsed._tag === "absent") {
            return null
          }
          if (parsed._tag === "invalid") {
            return yield* new ReviewResultError({
              workItemId: context.workItemId,
              message: `${agentBackendLabel(context.agentBackend)} reported an invalid decision marker: ${parsed.message}`,
            })
          }
          return {
            _tag: "decision_needed" as const,
            request: parsed.request,
          }
        })

      let reviewingOutput = reviewing.assistantText
      const reviewingDecision = yield* takeDecision(reviewingOutput)
      if (reviewingDecision !== null) {
        return reviewingDecision
      }
      let reviewingParsed = parseReviewResult(reviewingOutput)
      let reviewingCorrectionUsed = false
      if (reviewingParsed === null) {
        reviewingCorrectionUsed = true
        yield* markReviewVerdictPhase
        const verdict = yield* agentBackend
          .continueTurn({
            sessionId,
            replyToPromptOnly: "verbatim",
            prompt: buildReviewVerdictPrompt(),
            cwd: worktreePath,
            model: context.reviewModel,
            thinkingLevel: context.reviewThinkingLevel,
            timeout,
          })
          .pipe(
            asAgentDecision,
            Effect.mapError(
              (cause) =>
                new ReviewOpenCodeError({
                  message: reviewAgentFailureMessage(
                    agentBackendLabel(context.agentBackend),
                    "to report the Review verdict",
                    cause,
                    {
                      model: context.reviewModel,
                      phase: STEP_RUN_REASON.reviewReviewing,
                    },
                  ),
                  worktreePath,
                  sessionId,
                  cause,
                }),
            ),
          )
        reviewingOutput = verdict.assistantText
        const verdictDecision = yield* takeDecision(reviewingOutput)
        if (verdictDecision !== null) {
          return verdictDecision
        }
        reviewingParsed = parseReviewResult(reviewingOutput)
      }

      if (reviewingParsed === null) {
        const failure = classifyUnparsedResult(
          reviewingOutput,
          REVIEWING_RESULT_NAMES,
        )
        yield* Effect.logInfo("Review reviewing verdict unparseable", {
          workItemId: context.workItemId,
          agentBackend: context.agentBackend,
          model: context.reviewModel,
          boundary: "reviewing",
          correctionTurnUsed: reviewingCorrectionUsed,
          fallbackPath: "none",
          failureKind: failure.kind,
          lastCandidate: failure.lastCandidate,
        })
        return yield* new ReviewResultError({
          workItemId: context.workItemId,
          message: `${agentBackendLabel(context.agentBackend)} did not report a valid READY_FOR_AGENT_RESULT: REVIEW_CLEAN or REVIEW_HAS_FINDINGS: <low|medium|high> (${formatResultLineFailure(failure.kind, failure.lastCandidate)})`,
        })
      }

      yield* recordReviewProgressCheckpoint(
        REVIEW_PROGRESS_CHECKPOINT_KIND.reviewing,
      )

      if (reviewingParsed._tag === "clean") {
        return { _tag: "clean" as const }
      }

      deferred = null
      const originalSeverity = reviewingParsed.severity

      if (fixRoundsUsed >= MAX_REVIEW_FIX_ROUNDS) {
        return {
          _tag: "needs_human" as const,
          reason: REVIEW_FIX_LIMIT_REASON,
        }
      }

      // Taken before the design check so that stray edits there are verified.
      const fingerprintBefore = yield* worktreeFingerprint(worktreePath)

      if (
        !designChecked &&
        fixRoundsUsed >= REVIEW_DESIGN_CHECK_ROUNDS &&
        originalSeverity !== "low"
      ) {
        designChecked = true
        yield* markDesignCheckPhase
        const check = yield* agentBackend
          .continueTurn({
            sessionId,
            replyToPromptOnly: "verbatim",
            prompt: yield* designCheckPrompt(context, worktreePath, rounds, {
              severity: originalSeverity,
              findings: reviewing.assistantText,
            }),
            cwd: worktreePath,
            model: context.reviewModel,
            thinkingLevel: context.reviewThinkingLevel,
            timeout,
          })
          .pipe(
            asAgentDecision,
            Effect.mapError(
              (cause) =>
                new ReviewOpenCodeError({
                  message: reviewAgentFailureMessage(
                    agentBackendLabel(context.agentBackend),
                    "during the Review design check",
                    cause,
                    {
                      model: context.reviewModel,
                      phase: STEP_RUN_REASON.reviewReviewing,
                    },
                  ),
                  worktreePath,
                  sessionId,
                  cause,
                }),
            ),
          )
        const designDecision = yield* takeDecision(check.assistantText)
        if (designDecision !== null) {
          return designDecision
        }
        // The check is advisory: without a usable verdict, repairs go on.
        const reason =
          parseDesignCheckResult(check.assistantText)?.reason ??
          "The design check did not report a valid result; repairs continued."
        yield* Effect.logInfo("Review design check continued repairs", {
          workItemId: context.workItemId,
          fixRoundsUsed,
          reason,
        })
        yield* recordDesignCheck(reason)
      }

      yield* markApplyingFindingsPhase

      const applying = yield* runTurn({
        role: "builder",
        severity: originalSeverity,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ReviewOpenCodeError({
              message: reviewAgentFailureMessage(
                agentBackendLabel(context.agentBackend),
                "while applying Review Findings",
                cause,
                {
                  model: context.model,
                  phase: STEP_RUN_REASON.reviewApplyingFindings,
                },
              ),
              worktreePath,
              sessionId,
              cause,
            }),
        ),
      )

      rounds.push({
        severity: originalSeverity,
        findings: reviewing.assistantText,
        repair: applying.assistantText,
      })

      const fingerprintAfter = yield* worktreeFingerprint(worktreePath)
      const worktreeChanged = applyChangedWorktree(
        fingerprintBefore,
        fingerprintAfter,
      )

      let applyOutput = applying.assistantText
      const applyDecision = yield* takeDecision(applyOutput)
      if (applyDecision !== null) {
        return applyDecision
      }
      let applyParsed = parseApplyReviewResult(applyOutput)
      let applyCorrectionUsed = false
      if (applyParsed === null) {
        applyCorrectionUsed = true
        yield* markApplyVerdictPhase
        const repair = yield* agentBackend
          .continueTurn({
            sessionId,
            replyToPromptOnly: "verbatim",
            prompt: buildApplyFindingsVerdictPrompt(),
            cwd: worktreePath,
            model: context.model,
            thinkingLevel: context.thinkingLevel,
            timeout,
          })
          .pipe(
            asAgentDecision,
            Effect.mapError(
              (cause) =>
                new ReviewOpenCodeError({
                  message: reviewAgentFailureMessage(
                    agentBackendLabel(context.agentBackend),
                    "to report the apply-findings verdict",
                    cause,
                    {
                      model: context.model,
                      phase: STEP_RUN_REASON.reviewApplyingFindings,
                    },
                  ),
                  worktreePath,
                  sessionId,
                  cause,
                }),
            ),
          )
        applyOutput = repair.assistantText
        const repairDecision = yield* takeDecision(applyOutput)
        if (repairDecision !== null) {
          return repairDecision
        }
        applyParsed = parseApplyReviewResult(applyOutput)
      }

      if (applyParsed === null) {
        const failure = classifyUnparsedResult(applyOutput, APPLY_RESULT_NAMES)
        const fallbackPath = worktreeChanged ? "revalidate" : "needs_human"
        yield* Effect.logInfo(
          "Review apply-findings verdict unparseable; using conservative fallback",
          {
            workItemId: context.workItemId,
            agentBackend: context.agentBackend,
            model: context.model,
            boundary: "apply_findings",
            correctionTurnUsed: applyCorrectionUsed,
            fallbackPath,
            worktreeChanged,
            failureKind: failure.kind,
            lastCandidate: failure.lastCandidate,
          },
        )
        if (!worktreeChanged) {
          const detail = formatResultLineFailure(
            failure.kind,
            failure.lastCandidate,
          )
          return {
            _tag: "needs_human" as const,
            reason: `${REVIEW_UNPARSEABLE_APPLY_REASON} ${detail}.`,
          }
        }
        // Changed worktree with unknowable outcome: count a Fix Round and
        // revalidate via Pre-Commit plus a fresh reviewing pass.
        fixRoundsUsed += 1
        const nestedPreCommit = yield* preCommit(
          context,
          nestedPreCommitProgress,
        )
        if (
          nestedPreCommit !== undefined &&
          typeof nestedPreCommit === "object" &&
          nestedPreCommit._tag === "decision_needed"
        ) {
          return nestedPreCommit
        }
        yield* recordReviewProgressCheckpoint(
          REVIEW_PROGRESS_CHECKPOINT_KIND.verifiedApply,
        )
        continue
      }

      if (applyParsed._tag === "unresolved_high") {
        return {
          _tag: "needs_human" as const,
          reason:
            applyParsed.reason.trim() !== ""
              ? applyParsed.reason
              : REVIEW_UNRESOLVED_HIGH_REASON,
        }
      }

      if (applyParsed._tag === "deferred") {
        if (originalSeverity === "high") {
          return {
            _tag: "needs_human" as const,
            reason: REVIEW_HIGH_UNCHANGED_REASON,
          }
        }
        return {
          _tag: "deferred" as const,
          severity: applyParsed.severity,
          reason: applyParsed.reason,
        }
      }

      if (applyParsed._tag === "cleared") {
        // A clearance explains why no repair was needed. Product changes still
        // need verification, even when the agent calls its result a clearance.
        if (worktreeChanged) {
          fixRoundsUsed += 1
          const nestedPreCommit = yield* preCommit(
            context,
            nestedPreCommitProgress,
          )
          if (
            nestedPreCommit !== undefined &&
            typeof nestedPreCommit === "object" &&
            nestedPreCommit._tag === "decision_needed"
          ) {
            return nestedPreCommit
          }
          yield* recordReviewProgressCheckpoint(
            REVIEW_PROGRESS_CHECKPOINT_KIND.verifiedApply,
          )
          continue
        }
        return {
          _tag: "cleared" as const,
          reason: applyParsed.reason,
        }
      }

      // fixed | fixed_and_deferred — changed work: Pre-Commit then severity policy
      fixRoundsUsed += 1
      deferred = applyParsed._tag === "fixed_and_deferred" ? applyParsed : null

      const nestedPreCommit = yield* preCommit(context, nestedPreCommitProgress)
      if (
        nestedPreCommit !== undefined &&
        typeof nestedPreCommit === "object" &&
        nestedPreCommit._tag === "decision_needed"
      ) {
        return nestedPreCommit
      }
      yield* recordReviewProgressCheckpoint(
        REVIEW_PROGRESS_CHECKPOINT_KIND.verifiedApply,
      )

      if (originalSeverity === "low") {
        yield* markAssessingRerunPhase
        const assessment = yield* runTurn({
          role: "assessment",
          deferred,
        }).pipe(
          asAgentDecision,
          Effect.mapError(
            (cause) =>
              new ReviewOpenCodeError({
                message: reviewAgentFailureMessage(
                  agentBackendLabel(context.agentBackend),
                  "during Review Rerun Assessment",
                  cause,
                  {
                    model: context.model,
                    phase: STEP_RUN_REASON.reviewAssessingRerun,
                  },
                ),
                worktreePath,
                sessionId,
                cause,
              }),
          ),
        )

        const assessmentDecision = yield* takeDecision(assessment.assistantText)
        if (assessmentDecision !== null) {
          return assessmentDecision
        }
        const assessmentParsed = parseRerunAssessmentResult(
          assessment.assistantText,
        )
        // Missing or malformed → conservative full reviewing pass
        if (assessmentParsed?._tag === "accepted") {
          return {
            _tag: "accepted" as const,
            reason: assessmentParsed.reason,
            deferred: deferred && {
              severity: deferred.severity,
              reason: deferred.reason,
            },
          }
        }
      }
      // medium/high mandatory rerun, low rerun_required, or malformed assessment
    }
  })
