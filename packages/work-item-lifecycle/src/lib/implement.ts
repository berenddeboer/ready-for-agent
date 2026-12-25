import { Clock, Effect, FileSystem } from "effect"
import { SqlClient } from "effect/sql"
import {
  AgentBackend,
  type AgentTurnResult,
  agentBackendLabel,
} from "@ready-for-agent/agent-backend"
import { DbService, type RepositoryRecord } from "@ready-for-agent/db-service"
import { resolveForgeIssuePresentation } from "@ready-for-agent/forge-contract"
import {
  GitHubService,
  isGitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  STEP_RUN_REASON,
  formatIssueDisplayId,
  workItemOriginPolicy,
} from "@ready-for-agent/lifecycle-model"
import {
  type AgentTurnForgeAuth,
  AgentTurnForgeCredentialMissingError,
  type AgentTurnForgeRepository,
  InvalidCapturedAgentBackendError,
  agentTurnForgeCredentialGuidance,
  forgeDisplayName,
  resolveAgentTurnForgeAuth,
} from "./agent-turn-forge-auth.js"
import {
  AGENT_DECISION,
  OnAgentTurnAdmitted,
  asAgentDecision,
  withCapacity,
} from "./capacity-gate.js"
import {
  CI_REPAIR_RETRY_POLL_MS,
  loadCiRepairRetryRequest,
  observeCiRepairRetry,
  parseCiRepairRetryMarker,
  requestCiRepairRetry,
  resolveObservedRetryTarget,
} from "./ci-repair-retry.js"
import {
  type CiRepairTarget,
  buildCiRepairImplementPrompt,
  ciRepairDecisionRestrictions,
  ciRepairTargetUpdate,
  ciRetryReportInstruction,
} from "./ci-repair-work-item.js"
import {
  DECISION_NEEDED_RESULT_LINE,
  decisionNeededPromptSection,
  decisionResumePromptSection,
  parseDecisionNeeded,
  resumeAnswerPromptSections,
} from "./decision-needed.js"
import { LifecycleStepFailedError } from "./errors.js"
import { gitExitCode } from "./git.js"
import {
  ImplementForgeCredentialError,
  ImplementInvalidWorktreeContextError,
  ImplementIssueContextMissingError,
  ImplementOpenCodeError,
  ImplementRepositoryNotFoundError,
  ImplementWorktreeContextMissingError,
} from "./implement-errors.js"
import {
  type ImplementAttempt,
  type ImplementContinuation,
  type ImplementInputs,
  digest,
  implementInstructions,
  loadImplementIssue,
  observationReceipt,
  observeInputDelivery,
  pendingImplementInputs,
  recordInputDelivery,
} from "./implement-recovery.js"
import { issueOperationsForge } from "./issue-source-execution.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import {
  isLinearIssueSource,
  notifyLinearWorkStarted,
} from "./linear-milestones.js"
import { persistSessionIdMidRun } from "./persist-agent-session.js"
import { promptUserContentSection } from "./sanitize-prompt-user-content.js"
import { ensureScopeHandoff, loadScopeHandoff } from "./scope-handoff.js"
import { DEFAULT_LIFECYCLE_MAX_DURATIONS } from "./types.js"
import { workItemAttachmentDirectory } from "./work-item-attachment-directory.js"

const resolveWorktreePath = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = context.worktreePath
    if (worktreePath === null || worktreePath.trim() === "") {
      return yield* new ImplementWorktreeContextMissingError({
        workItemId: context.workItemId,
        message:
          "Implement requires a worktree path persisted by Create Worktree",
      })
    }

    const fs = yield* FileSystem.FileSystem
    const exists = yield* fs.exists(worktreePath)
    if (!exists) {
      return yield* new ImplementInvalidWorktreeContextError({
        workItemId: context.workItemId,
        worktreePath,
        message: `Worktree path does not exist: ${worktreePath}`,
      })
    }

    const stat = yield* fs.stat(worktreePath)
    if (stat.type !== "Directory") {
      return yield* new ImplementInvalidWorktreeContextError({
        workItemId: context.workItemId,
        worktreePath,
        message: `Worktree path is not a directory: ${worktreePath}`,
      })
    }

    return worktreePath
  })

const resolveRepository = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const db = yield* DbService
    const repositories = yield* db.listRepositories
    const repository = repositories.find(
      ({ id }) => id === context.repositoryId,
    )
    if (repository === undefined) {
      return yield* new ImplementRepositoryNotFoundError({
        repositoryId: context.repositoryId,
        message: `Repository not found for Implement: ${context.repositoryId}`,
      })
    }
    return repository
  })

const resolveIssueNumber = (context: LifecycleStepContext) => {
  const issueNumber = context.issueNumber
  if (
    issueNumber === null ||
    !Number.isInteger(issueNumber) ||
    issueNumber <= 0
  ) {
    return Effect.fail(
      new ImplementIssueContextMissingError({
        workItemId: context.workItemId,
        message: "Implement requires a positive issue number on the Work Item",
      }),
    )
  }
  return Effect.succeed(issueNumber)
}

const implementTheIssuePromptLine =
  "Do not merely propose a plan; implement the requested changes in this worktree for that exact issue."

const visualEvidencePromptLines = (workItemId: string): readonly string[] => {
  const attachmentDirectory = workItemAttachmentDirectory({ workItemId })
  return [
    `Work Item attachment directory: ${attachmentDirectory}`,
    "If the Issue asks for visual PR evidence, capture a genuine before-shot before any repository change, then after/production into that directory. Do not open or edit a pull request to attach images.",
  ]
}

/**
 * Issue identity and source-credential guidance in the prompt follow the
 * Original Issue Source. Git/PR credentials follow the Repository hosting
 * Forge. GitHub stays ambient; GitLab and Azure DevOps name the host.
 */
const buildImplementPrompt = (
  gitRepository: AgentTurnForgeRepository,
  issueNumber: number,
  workItemId: string,
  forgeAuth: AgentTurnForgeAuth,
  mode: "start" | "continue",
  issueUrl: string | undefined,
  issueSource: LifecycleStepContext["issueSource"],
  liveIssue: { readonly title: string; readonly body: string } | null,
  remote: boolean,
) => {
  if (isLinearIssueSource(issueSource)) {
    const display = formatIssueDisplayId(issueSource.displayId)
    const identityLine =
      mode === "start"
        ? `Implement Linear issue ${display}.`
        : `Continue implementing Linear issue ${display}.`
    const inspectLine =
      mode === "start"
        ? "Inspect the current Linear Issue and this Repository's agent/project instructions."
        : "Inspect the current Linear Issue, this Repository's agent/project instructions, and any partial work already present."
    const contentLines =
      liveIssue === null
        ? []
        : [
            promptUserContentSection("issue_title", liveIssue.title),
            promptUserContentSection("issue_body", liveIssue.body),
          ]
    return [
      identityLine,
      issueSource.url,
      ...(mode === "continue"
        ? [
            "A previous Implement attempt was interrupted or failed; resume from the existing session and worktree state.",
          ]
        : []),
      inspectLine,
      ...contentLines,
      "Leave the tracker Issue open. Do not close, complete, or change its Linear workflow state.",
      "Implement in this GitHub Repository. Do not fabricate a GitHub numeric closing reference for this Linear Issue.",
      mode === "start"
        ? "Make the implementation in this worktree and run appropriate verification."
        : "Finish the implementation in this worktree and run appropriate verification.",
      implementTheIssuePromptLine,
      "Deliver the smallest change satisfying the agreed scope. If a requirement genuinely needs broader work, request a scope decision before expanding it.",
      decisionNeededPromptSection(),
      ...visualEvidencePromptLines(workItemId),
    ].join("\n")
  }

  const presentation = resolveForgeIssuePresentation({
    forge: gitRepository.forge,
    forgeHost: gitRepository.forgeHost,
    projectPath: gitRepository.projectPath,
    issueNumber,
  })
  const identityLine =
    mode === "start"
      ? `Implement ${presentation.identityText}.`
      : `Continue implementing ${presentation.identityText}.`
  const inspectLine =
    mode === "start"
      ? `Inspect the current ${presentation.issueNoun} and this Repository's agent/project instructions.`
      : `Inspect the current ${presentation.issueNoun}, this Repository's agent/project instructions, and any partial work already present.`
  // Host credentials and `gh` stay on the Harness machine, so a remote agent
  // works from the stored Issue.
  const remoteLines = remote
    ? [
        "This session works in a dedicated remote checkout. Use the shell and file tools for all work; Keymaxxer, forge credentials and other tools of the Harness machine are unavailable. The current Issue is below.",
        ...(liveIssue === null
          ? []
          : [
              promptUserContentSection("issue_title", liveIssue.title),
              promptUserContentSection("issue_body", liveIssue.body),
            ]),
      ]
    : []
  const credentialLine =
    !remote && presentation.includeCredentialGuidance
      ? [
          agentTurnForgeCredentialGuidance(
            gitRepository,
            forgeAuth,
            presentation.implementAccessScope,
          ),
        ]
      : []
  const urlLine =
    issueUrl !== undefined && issueUrl.trim() !== "" ? [issueUrl] : []
  return [
    identityLine,
    ...urlLine,
    ...(mode === "continue"
      ? [
          "A previous Implement attempt was interrupted or failed; resume from the existing session and worktree state.",
        ]
      : []),
    inspectLine,
    ...credentialLine,
    ...remoteLines,
    presentation.stayOpenGuidance,
    mode === "start"
      ? "Make the implementation in this worktree and run appropriate verification."
      : "Finish the implementation in this worktree and run appropriate verification.",
    implementTheIssuePromptLine,
    "Deliver the smallest change satisfying the agreed scope. Existing upstream limitations and speculative hardening are follow-up observations, not new requirements. If a requirement genuinely needs broader work, request a scope decision before expanding it.",
    decisionNeededPromptSection(),
    "Run appropriate verification; the harness owns the full review cycle. Do not launch your own full-worktree reviews.",
    ...(remote ? [] : visualEvidencePromptLines(workItemId)),
  ].join("\n")
}

const priorSessionId = (context: LifecycleStepContext): string | null => {
  const sessionId = context.sessionId
  if (sessionId === null || sessionId.trim() === "") {
    return null
  }
  return sessionId
}

export type ImplementTurnResult =
  | string
  | {
      readonly _tag: "decision_needed"
      readonly sessionId: string
      readonly request: string
    }
  | {
      readonly _tag: "retry_pending"
      readonly sessionId: string | null
      readonly delayMs: number
      readonly note: string
    }

const loadOpenDecisionRequest = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const { workItemId, issueSource } = context
    // A later step such as Commit can ask for a decision. Include Issue
    // updates since the last successful Implement, even before that question.
    const [decision] = yield* sql
      .unsafe<{ reason_message: string | null; issueChanged: number }>(
        `SELECT reason_message, EXISTS (
           SELECT 1 FROM issue
           WHERE repository_id = ? AND issue_tracker = ? AND issue_native_id = ?
             AND updated_at >= COALESCE((
               SELECT MAX(started_at) FROM step_run
               WHERE work_item_id = decision.work_item_id
                 AND step = 'implement' AND status = 'succeeded'
             ), 0)
         ) AS issueChanged
         FROM step_run AS decision
         WHERE work_item_id = ?
           AND status = 'succeeded'
           AND reason_code = ?
           AND finished_at > COALESCE((
             SELECT MAX(finished_at) FROM step_run
             WHERE work_item_id = decision.work_item_id
               AND step = 'implement'
               AND status = 'succeeded'
               AND (reason_code IS NULL OR reason_code != ?)
           ), 0)
         ORDER BY finished_at DESC, rowid DESC
         LIMIT 1`,
        [
          context.repositoryId,
          issueSource?.tracker ?? "github",
          issueSource?.nativeId ?? String(context.issueNumber),
          workItemId,
          STEP_RUN_REASON.decisionNeeded,
          STEP_RUN_REASON.decisionNeeded,
        ],
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new LifecycleStepFailedError({
              message:
                "Could not read the decision history. Retry Implement when the database is available.",
              cause,
            }),
        ),
      )
    const request = decision?.reason_message?.trim()
    return request
      ? {
          reason: "decision" as const,
          request,
          instructionsChanged: Boolean(decision?.issueChanged),
          answerChanged: true,
        }
      : null
  })

/**
 * Tell a continued Session that its files are gone. The Session remembers
 * edits that a replaced remote checkout does not have.
 */
const checkoutReplacedNotice = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    if (!context.remote || priorSessionId(context) === null) return []
    const sql = yield* SqlClient.SqlClient
    const lost = yield* sql
      .unsafe(
        `SELECT 1 FROM step_run
         WHERE work_item_id = ? AND status = 'failed' AND reason_code = ?
           AND rowid > COALESCE((
             SELECT MAX(rowid) FROM step_run
             WHERE work_item_id = ? AND step = 'implement'
               AND status = 'succeeded'
           ), 0)
         LIMIT 1`,
        [
          context.workItemId,
          STEP_RUN_REASON.remoteCheckoutLost,
          context.workItemId,
        ],
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new LifecycleStepFailedError({
              message:
                "Could not read the checkout history. Retry Implement when the database is available.",
              cause,
            }),
        ),
      )
    return lost.length === 0
      ? []
      : [
          "The machine this Session worked on was lost and replaced with a fresh clone. Files and commits that were not pushed to GitHub before that no longer exist, whatever this Session remembers. Inspect the checkout and its Git log first, then redo the missing work. Keep anything already redone in this checkout.",
        ]
  })

const implementTurnSettings = (
  {
    model,
    thinkingLevel,
    maxDuration,
    trackImplementStop,
    checkpointImplementReply,
  }: LifecycleStepContext,
  worktreePath: string,
) => ({
  cwd: worktreePath,
  model,
  thinkingLevel,
  timeout: maxDuration ?? DEFAULT_LIFECYCLE_MAX_DURATIONS.implement,
  ...(trackImplementStop && { trackImplementStop }),
  ...(checkpointImplementReply && {
    onTerminalReply: (reply: AgentTurnResult) =>
      Effect.gen(function* () {
        const completedAt =
          reply.completedAt ?? (yield* Clock.currentTimeMillis)
        yield* checkpointImplementReply(
          reply.sessionId,
          { ...reply, completedAt },
          "terminal",
        )
      }).pipe(
        // The normal return path retries the checkpoint with a fingerprint.
        Effect.catch(() =>
          Effect.logWarning(
            "Could not checkpoint the terminal Implement reply",
          ),
        ),
      ),
  }),
})

const continuationPrompt = (
  context: LifecycleStepContext,
  continuation: ImplementContinuation,
  scopePath: string,
  inputs: ImplementInputs,
  decisionRequest: string | undefined,
) => {
  const resumingDecision = decisionRequest && continuation.answerChanged
  const lines = resumingDecision
    ? [
        decisionResumePromptSection(decisionRequest),
        `Read ${scopePath}, reconcile it with ${inputs._tag === "issue" ? "the current Issue and " : ""}the decision, and update it before working or delegating. Pass the agreed scope to delegates.`,
        `Finish the remaining work and verify ${inputs._tag === "issue" ? "affected changes" : "the outcome"}. The harness runs a fresh review before publication.`,
      ]
    : [
        "Continue only unfinished implementation and verification in this session and worktree. Keep completed work; do not repeat completed checks unless affected by changes.",
        `Apply any amendments in ${scopePath} and new operator input.`,
      ]
  if (continuation.reason === "worktree_changed")
    lines.push(
      "The worktree changed after the previous turn. Reconcile those changes before reporting.",
    )
  if (continuation.reason === "no_turn_checkpoint")
    lines.push("Check the current task for changed requirements.")
  if (inputs._tag === "issue") {
    if (continuation.instructionsChanged) {
      lines.push("The Issue changed. Apply the current requirements.")
      if (inputs.issue)
        lines.push(
          promptUserContentSection("issue_title", inputs.issue.title),
          promptUserContentSection("issue_body", inputs.issue.body),
        )
    }
    lines.push("Leave the tracker open.")
  } else {
    if (resumingDecision) lines.push(ciRepairDecisionRestrictions)
    if (continuation.instructionsChanged)
      lines.push(ciRepairTargetUpdate(inputs.target))
    lines.push(
      inputs.canRequestRetry
        ? ciRetryReportInstruction
        : "Do not request another CI retry.",
    )
    if (inputs.observation) lines.push(inputs.observation)
  }
  if (continuation.answerChanged)
    lines.push(...resumeAnswerPromptSections(context.resumeAnswer))
  lines.push(
    "Report the outcome. For an unresolved decision only, give the question, context, options and recommendation, then end with this sole result line:",
    DECISION_NEEDED_RESULT_LINE,
  )
  return lines.join("\n")
}

// A backend result belongs to this invocation. Save it before validation or
// interruption can separate it from the Step Run that submitted the prompt.
const checkpointTurn = <R>(
  context: LifecycleStepContext,
  worktreePath: string,
  run: Effect.Effect<AgentTurnResult, ImplementOpenCodeError, R>,
  clarificationSession?: string,
) => {
  const save = context.checkpointImplementReply
  if (!save) return run
  const checkpoint = (sessionId: string, reply: AgentTurnResult | null) =>
    save(sessionId, reply).pipe(
      Effect.mapError(
        (cause) =>
          new ImplementOpenCodeError({
            message: "Could not save the Implement turn for recovery.",
            worktreePath,
            cause,
          }),
      ),
    )
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      // Spend the allowance before sending: even a lost reply must not cause
      // another clarification or a new implementation turn.
      if (clarificationSession !== undefined)
        yield* checkpoint(clarificationSession, null)
      const result = yield* restore(run)
      if (
        result.sessionId.trim() &&
        (clarificationSession === undefined ||
          result.sessionId === clarificationSession)
      )
        yield* checkpoint(result.sessionId, result)
      return result
    }),
  )
}

// A fresh session's ID is only known when the backend reports it. Bind
// diagnostics to that ID at checkpoint time, including report corrections.
const prepareAttempt = (
  context: LifecycleStepContext,
  issue: { readonly title: string; readonly body: string } | null,
  observation: string,
  turn: Pick<ImplementAttempt, "clarification" | "continuation">,
) => {
  const instructions = implementInstructions(context, issue)
  const answer = digest(context.resumeAnswer ?? null)
  context.prepareImplementAttempt?.((sessionId) => {
    const receipt = observationReceipt(sessionId, observation)
    return {
      instructions,
      answer,
      ...turn,
      ...(receipt && { observation: receipt }),
    }
  })
}

const runImplementTurn = ({
  context,
  worktreePath,
  purpose,
  promptBody,
  failureMessage,
  inputs,
  onTurnAdmitted = Effect.void,
}: {
  readonly context: LifecycleStepContext
  readonly worktreePath: string
  readonly purpose: "implement" | "check_prerequisite"
  readonly promptBody: string
  readonly failureMessage: string
  readonly inputs: ImplementInputs
  readonly onTurnAdmitted?: Effect.Effect<void> | undefined
}) =>
  Effect.gen(function* () {
    const db = yield* DbService
    const existingSessionId = priorSessionId(context)
    const observation = inputs._tag === "ci_repair" ? inputs.observation : ""
    const openDecision = yield* loadOpenDecisionRequest(context)
    const decision = purpose === "implement" ? openDecision : null
    const retry = context.implementRetry
    // A decision follows a finished turn, which already had any CI retry
    // result. A retry of an unfinished turn tracks its own delivery.
    const seenReceipt =
      decision && !retry && existingSessionId !== null
        ? observationReceipt(existingSessionId, observation)
        : undefined
    // Record it on this turn too, so retrying a failed Resume does not replay it.
    if (seenReceipt) yield* recordInputDelivery(context.workItemId, seenReceipt)
    const {
      continuation,
      pendingReceipt,
      inputs: pendingInputs,
    } = pendingImplementInputs(
      existingSessionId,
      inputs,
      // Without a checkpoint the retry history starts at the failed Resume.
      // Include changes from before it, subject to the usual delivery receipt.
      retry?.reason === "no_turn_checkpoint" && decision?.instructionsChanged
        ? { ...retry, instructionsChanged: true }
        : (retry ??
            (decision && { ...decision, deliveredInput: seenReceipt }) ??
            undefined),
    )
    const continuing =
      existingSessionId !== null && retry?.reason !== "initial_not_submitted"
    const replaced = yield* checkoutReplacedNotice(context)
    const prompt =
      continuation && continuing
        ? [
            ...replaced,
            continuationPrompt(
              context,
              continuation,
              yield* ensureScopeHandoff(context, worktreePath),
              pendingInputs,
              decision?.request,
            ),
          ].join("\n\n")
        : [
            ...replaced,
            ...(retry && existingSessionId === null
              ? [
                  "The previous session is unavailable. Recover from the existing worktree and scope notes; preserve completed work and finish only outstanding tasks.",
                ]
              : []),
            ...(openDecision === null
              ? []
              : [decisionResumePromptSection(openDecision.request)]),
            ...resumeAnswerPromptSections(context.resumeAnswer),
            observation
              ? [
                  promptBody,
                  "The one retry request for this CI Repair has been used. Use the observation below to finish the investigation; do not request another retry.",
                  observation,
                ].join("\n")
              : promptBody,
            yield* loadScopeHandoff(context, worktreePath),
            ...(context.origin === "ci_repair"
              ? [
                  [
                    "## Final reply instructions",
                    "The saved scope handoff above is context. Any reply-format instructions in it are superseded by these instructions.",
                    "If an operator decision is needed, put the operator question in the final reply itself, followed by the decision marker on its own final line. A question saved in a file alone is insufficient.",
                    decisionNeededPromptSection(),
                  ].join("\n"),
                ]
              : []),
          ].join("\n\n")
    prepareAttempt(
      context,
      inputs._tag === "issue" ? inputs.issue : null,
      observation,
      {
        clarification: false,
        ...(continuing && {
          continuation: {
            instructionsChanged: continuation?.instructionsChanged ?? false,
            answerChanged: continuation?.answerChanged ?? true,
            ...(observation && {
              observationPending: pendingReceipt !== undefined,
            }),
          },
        }),
      },
    )
    const resumingOpenCodeDecision =
      context.agentBackend === "opencode" &&
      existingSessionId !== null &&
      openDecision !== null
    const agentBackend = yield* AgentBackend
    const sql = yield* SqlClient.SqlClient
    const onSessionId = (sessionId: string) =>
      persistSessionIdMidRun(
        context.workItemId,
        sessionId,
        context.repositoryId,
      ).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(DbService, db),
      )

    const turnInput = {
      ...implementTurnSettings(context, worktreePath),
      prompt,
      onSessionId,
      ...(context.origin === "ci_repair" || context.agentBackend === "opencode"
        ? { replyToPromptOnly: true }
        : {}),
    }
    const runTurn = (onPromptAccepted?: () => void) =>
      existingSessionId === null
        ? agentBackend.startTurn(turnInput)
        : agentBackend.continueTurn({
            ...turnInput,
            sessionId: existingSessionId,
            ...(onPromptAccepted ? { onPromptAccepted } : {}),
            ...(resumingOpenCodeDecision ? { queueOpenCodePrompt: true } : {}),
          })
    // OpenCode establishes delivery from the exact prompt in its transcript.
    const run = pendingReceipt
      ? observeInputDelivery(context.workItemId, pendingReceipt, runTurn)
      : runTurn()

    const result = yield* checkpointTurn(
      context,
      worktreePath,
      run.pipe(
        Effect.provideService(OnAgentTurnAdmitted, onTurnAdmitted),
        Effect.mapError(
          (cause) =>
            new ImplementOpenCodeError({
              message: failureMessage,
              worktreePath,
              cause,
            }),
        ),
      ),
    )

    return yield* parseImplementReply(
      context,
      worktreePath,
      result,
      observation,
    )
  })

const correctDecisionReply = (
  context: LifecycleStepContext,
  worktreePath: string,
  sessionId: string,
  observation: string,
) =>
  Effect.gen(function* () {
    const backendLabel = agentBackendLabel(context.agentBackend)
    const agentBackend = yield* AgentBackend
    prepareAttempt(context, null, observation, { clarification: true })
    yield* Effect.logInfo("Implement report clarification", {
      workItemId: context.workItemId,
      reason: "missing_decision_request",
    })
    // Keep the original Session ID; a correction must never replace it.
    // The checkpoint spends the one allowance, so hold the capacity first: a
    // wait must not use it up without sending the question.
    const corrected = yield* withCapacity(
      AGENT_DECISION,
      checkpointTurn(
        context,
        worktreePath,
        agentBackend
          .continueTurn({
            ...implementTurnSettings(context, worktreePath),
            sessionId,
            replyToPromptOnly: true,
            prompt: [
              "Do not use tools, edit files, resume implementation, run CI, or request a failed-job retry.",
              "Your final reply contained only the decision marker. Reply with only the missing operator question, including the context, options, and recommendation if available, followed by this exact line on its own final line:",
              DECISION_NEEDED_RESULT_LINE,
            ].join("\n"),
          })
          .pipe(
            asAgentDecision,
            Effect.mapError(
              (cause) =>
                new ImplementOpenCodeError({
                  message: `${backendLabel} failed to obtain the missing decision request in the correction turn`,
                  worktreePath,
                  cause,
                }),
            ),
          ),
        sessionId,
      ),
    )
    const decision = parseDecisionNeeded(corrected.assistantText ?? "")
    if (corrected.sessionId !== sessionId || decision._tag !== "needed") {
      return yield* new ImplementOpenCodeError({
        message: `${backendLabel} did not provide a valid decision handoff in the same Session after one correction. The final reply must include the operator question followed by ${DECISION_NEEDED_RESULT_LINE} as its only result line.`,
        worktreePath,
        invalidReply: true,
      })
    }
    return {
      _tag: "decision_needed" as const,
      sessionId,
      request: decision.request,
    }
  })

const parseImplementReply = (
  context: LifecycleStepContext,
  worktreePath: string,
  result: AgentTurnResult,
  observation = "",
) =>
  Effect.gen(function* () {
    if (result.sessionId.trim() === "") {
      return yield* new ImplementOpenCodeError({
        message: `${agentBackendLabel(context.agentBackend)} completed without returning a Session ID`,
        worktreePath,
      })
    }

    const assistantText = result.assistantText ?? ""
    const precedingAssistantText = result.precedingAssistantText ?? ""
    const decision = parseDecisionNeeded(assistantText)
    if (context.implementRetry?.clarification && decision._tag !== "needed") {
      return yield* new ImplementOpenCodeError({
        message:
          "The one permitted clarification did not contain a valid decision handoff.",
        worktreePath,
        invalidReply: true,
      })
    }
    if (decision._tag === "invalid") {
      if (
        context.origin === "ci_repair" &&
        decision.reason === "missing_request"
      ) {
        return yield* correctDecisionReply(
          context,
          worktreePath,
          result.sessionId,
          observation,
        )
      }
      return yield* new ImplementOpenCodeError({
        message: `${agentBackendLabel(context.agentBackend)} reported an invalid decision marker: ${decision.message}`,
        worktreePath,
        invalidReply: true,
      })
    }
    if (decision._tag === "needed") {
      return {
        _tag: "decision_needed" as const,
        sessionId: result.sessionId,
        request: decision.request,
      }
    }

    return {
      _tag: "implemented" as const,
      sessionId: result.sessionId,
      assistantText,
      precedingAssistantText,
    }
  })

const implementCiRepairOrigin = (
  context: LifecycleStepContext,
  worktreePath: string,
  repository: {
    readonly forge: AgentTurnForgeRepository["forge"]
    readonly forgeHost: string
    readonly projectPath: string
  },
) =>
  Effect.gen(function* () {
    const gitRepository = {
      forge: repository.forge,
      forgeHost: repository.forgeHost,
      projectPath: repository.projectPath,
    }
    const target: CiRepairTarget = {
      defaultBranch:
        context.ciRepairDefaultBranch?.trim() || "the default branch",
      headSha: context.ciRepairHeadSha ?? null,
      failingRuns: context.ciRepairFailingRuns ?? [],
    }
    const failureMessage = `${agentBackendLabel(context.agentBackend)} failed to implement the CI Repair Work Item`
    const retryError = (cause: Error) =>
      new ImplementOpenCodeError({
        message: cause.message,
        worktreePath,
        cause,
      })
    const canRetry =
      repository.forge === "github" &&
      target.failingRuns.some(
        (run) =>
          resolveObservedRetryTarget(run.runIdentity, target.failingRuns) !==
          null,
      )
    const github = canRetry ? yield* GitHubService : null
    const retryAvailable =
      github?.readCiRepairRun !== undefined &&
      github.rerunFailedJobs !== undefined
    const stored = canRetry
      ? yield* loadCiRepairRetryRequest(
          yield* SqlClient.SqlClient,
          context.workItemId,
        ).pipe(Effect.mapError(retryError))
      : null
    let observation = ""
    if (stored !== null) {
      const retry = yield* observeCiRepairRetry(
        context.workItemId,
        gitRepository,
        stored,
      ).pipe(
        Effect.mapError((error) =>
          isGitHubThrottledError(error) ? error : retryError(error),
        ),
      )
      if (retry.kind === "pending") {
        return {
          _tag: "retry_pending" as const,
          sessionId: priorSessionId(context),
          delayMs: CI_REPAIR_RETRY_POLL_MS,
          note: retry.note,
        }
      }
      observation = promptUserContentSection("diagnostics", retry.message)
    }
    const forgeAuth = yield* resolveAgentTurnForgeAuth(gitRepository).pipe(
      Effect.mapError((cause) => {
        if (
          cause instanceof AgentTurnForgeCredentialMissingError ||
          cause instanceof InvalidCapturedAgentBackendError
        ) {
          return new ImplementForgeCredentialError({
            repositoryId: context.repositoryId,
            message: cause.message,
          })
        }
        return new ImplementForgeCredentialError({
          repositoryId: context.repositoryId,
          message: `Failed to resolve the ${forgeDisplayName(repository.forge)} credential`,
          cause,
        })
      }),
    )
    const canRequestRetry = retryAvailable && stored === null
    const promptBody = [
      buildCiRepairImplementPrompt({
        ...target,
        canRequestRetry,
        mode: priorSessionId(context) === null ? "start" : "continue",
      }),
      agentTurnForgeCredentialGuidance(
        gitRepository,
        forgeAuth,
        "read of CI logs",
      ),
    ].join("\n")
    const outcome = yield* context.recoveredImplementReply === undefined
      ? runImplementTurn({
          context,
          worktreePath,
          purpose: "implement",
          promptBody,
          failureMessage,
          inputs: { _tag: "ci_repair", target, canRequestRetry, observation },
        })
      : parseImplementReply(
          context,
          worktreePath,
          context.recoveredImplementReply,
          observation,
        )
    if (outcome._tag !== "implemented") return outcome
    const marker = parseCiRepairRetryMarker(
      outcome.assistantText,
      outcome.precedingAssistantText,
    )
    if (marker.kind === "absent") return outcome.sessionId
    if (marker.kind === "invalid") {
      return yield* new ImplementOpenCodeError({
        message:
          "A CI retry must name one observed failing run in the only final result line. No retry was sent.",
        worktreePath,
        invalidReply: true,
      })
    }
    const run = resolveObservedRetryTarget(marker.identity, target.failingRuns)
    if (!retryAvailable || stored !== null || run === null) {
      return yield* new ImplementOpenCodeError({
        message:
          stored !== null
            ? "The bounded CI retry was already observed. No second retry was sent."
            : "CI Repair can only retry a listed failing GitHub run. No retry was sent.",
        worktreePath,
        invalidReply: true,
      })
    }
    const staged = context.stageCiRepairRetry?.({
      sessionId: outcome.sessionId,
      runId: run.runId,
      attempt: run.attempt,
    })
    if (!staged) {
      yield* requestCiRepairRetry(
        context.workItemId,
        outcome.sessionId,
        run,
      ).pipe(Effect.mapError(retryError))
    }
    return {
      _tag: "retry_pending" as const,
      sessionId: outcome.sessionId,
      delayMs: 0,
      note: `CI retry requested for ${run.runId}:${run.attempt}; checking current GitHub status before dispatch.`,
    }
  })

const runIssueImplementTurn = (
  context: LifecycleStepContext,
  worktreePath: string,
  repository: RepositoryRecord,
  failureMessage: string,
) =>
  Effect.gen(function* () {
    const issueNumber = yield* resolveIssueNumber(context)
    const issueForge = issueOperationsForge(
      context.issueSource,
      repository.forge,
    )
    const gitForge = isLinearIssueSource(context.issueSource)
      ? repository.forge
      : issueForge
    if (gitForge === null) {
      return yield* new ImplementIssueContextMissingError({
        workItemId: context.workItemId,
        message:
          "Implement requires a Forge-hosted Repository for git and pull requests",
      })
    }
    const gitRepository = {
      forge: gitForge,
      forgeHost: repository.forgeHost,
      projectPath: repository.projectPath,
    }
    const forgeAuth = yield* resolveAgentTurnForgeAuth(gitRepository).pipe(
      Effect.mapError((cause) => {
        if (
          cause instanceof AgentTurnForgeCredentialMissingError ||
          cause instanceof InvalidCapturedAgentBackendError
        ) {
          return new ImplementForgeCredentialError({
            repositoryId: context.repositoryId,
            message: cause.message,
          })
        }
        return new ImplementForgeCredentialError({
          repositoryId: context.repositoryId,
          message: `Failed to resolve the ${forgeDisplayName(gitForge)} credential`,
          cause,
        })
      }),
    )

    if (isLinearIssueSource(context.issueSource)) {
      yield* notifyLinearWorkStarted({
        repository,
        issueSource: context.issueSource,
        workItemId: context.workItemId,
      })
    }

    const liveIssue = yield* loadImplementIssue(context)

    const implementationPrompt = buildImplementPrompt(
      gitRepository,
      issueNumber,
      context.workItemId,
      forgeAuth,
      priorSessionId(context) === null ? "start" : "continue",
      context.issueSource?.url,
      context.issueSource,
      isLinearIssueSource(context.issueSource) || context.remote
        ? liveIssue
        : null,
      context.remote ?? false,
    )
    const github = issueForge === "github" ? yield* GitHubService : null
    const updateIssueStatus = github?.advanceTodoIssueToInProgress?.(
      gitRepository,
      issueNumber,
    )
    return yield* runImplementTurn({
      context,
      worktreePath,
      purpose: "implement",
      promptBody: `${implementationPrompt}\nBefore requesting a rebase for a merged prerequisite, run \`git merge-base --is-ancestor <landed-oid> HEAD\` in this worktree and inspect the changed paths at HEAD. If missing ancestry is the only blocker, write \`Missing prerequisite commit: <full landed OID>\` immediately before the decision marker.`,
      failureMessage,
      inputs: { _tag: "issue", issue: liveIssue },
      onTurnAdmitted: updateIssueStatus?.pipe(
        Effect.timeout("5 seconds"),
        Effect.catch((error) =>
          Effect.logWarning("Could not advance GitHub issue to In progress", {
            workItemId: context.workItemId,
            repository: repository.projectPath,
            issueNumber,
            error: error.message,
            ...("statusCode" in error ? { statusCode: error.statusCode } : {}),
          }),
        ),
        // Status updates must not consume the admitted Build's time budget.
        Effect.forkDetach({ startImmediately: true }),
        Effect.asVoid,
      ),
    })
  })

/**
 * Production Implement Lifecycle Step. A fresh Work Item starts a Session,
 * and a Retry continues the previous Session or consumes its recovered reply.
 */
export const implement = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = yield* resolveWorktreePath(context)
    if (!workItemOriginPolicy(context.origin).implementsFromIssue) {
      const repository = yield* resolveRepository(context)
      return yield* implementCiRepairOrigin(context, worktreePath, repository)
    }
    const failureMessage = `${agentBackendLabel(context.agentBackend)} failed to implement the Work Item issue`
    const outcome = yield* context.recoveredImplementReply === undefined
      ? Effect.flatMap(resolveRepository(context), (repository) =>
          runIssueImplementTurn(
            context,
            worktreePath,
            repository,
            failureMessage,
          ),
        )
      : parseImplementReply(
          context,
          worktreePath,
          context.recoveredImplementReply,
        )
    if (outcome._tag === "implemented") return outcome.sessionId
    const oid =
      /^Missing prerequisite commit: ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/i.exec(
        outcome.request.split("\n").at(-1) ?? "",
      )?.[1]
    if (!oid) return outcome

    const ancestry = yield* gitExitCode(
      { localPath: worktreePath, isBare: false },
      ["merge-base", "--is-ancestor", oid, "HEAD"],
    ).pipe(Effect.orElseSucceed(() => null))
    if (ancestry !== 0) return outcome

    // One correction only: an ancestor may have been reverted. A decision
    // about the actual contents of HEAD must still reach the operator.
    const corrected = yield* runImplementTurn({
      context: {
        ...context,
        sessionId: outcome.sessionId,
        implementRetry: undefined,
      },
      worktreePath,
      purpose: "check_prerequisite",
      promptBody: `Git confirms ${oid} is already an ancestor of HEAD in this worktree. Inspect that commit's changed paths at HEAD. Continue implementation and verification if the prerequisite is present; if it was reverted or a decision is still needed, report that evidence. This check does not authorize a rebase.`,
      failureMessage,
      inputs: { _tag: "issue", issue: yield* loadImplementIssue(context) },
    })
    return corrected._tag === "implemented" ? corrected.sessionId : corrected
  })
