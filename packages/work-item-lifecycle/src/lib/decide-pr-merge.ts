import { Effect, Schema } from "effect"
import { AgentBackend, agentBackendLabel } from "@ready-for-agent/agent-backend"
import { DbService } from "@ready-for-agent/db-service"
import {
  AgentTurnForgeCredentialMissingError,
  InvalidCapturedAgentBackendError,
  agentTurnForgeCredentialGuidance,
  forgeDisplayName,
  resolveAgentTurnForgeAuth,
} from "./agent-turn-forge-auth.js"
import { asAgentDecision } from "./capacity-gate.js"
import { resumeAnswerPromptSections } from "./decision-needed.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import {
  decodeWorkItemAutoMergeOverride,
  resolveEffectiveMergePolicy,
} from "./merge-policy.js"
import { RemoteCheckout } from "./remote-checkout.js"
import { DEFAULT_LIFECYCLE_MAX_DURATIONS } from "./types.js"
import { unwrapSentinelArgument } from "./unwrap-sentinel-argument.js"
import { workItemBranchName } from "./worktree-names.js"

export class DecidePrMergeContextError extends Schema.TaggedError<DecidePrMergeContextError>()(
  "DecidePrMergeContextError",
  {
    message: Schema.String,
  },
) {}

export class DecidePrMergeOpenCodeError extends Schema.TaggedError<DecidePrMergeOpenCodeError>()(
  "DecidePrMergeOpenCodeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type DecidePrMergeResult =
  | { readonly _tag: "clanker_merge" }
  | { readonly _tag: "needs_human"; readonly reason: string }

export const AUTO_MERGE_DISABLED_FOR_WORK_ITEM =
  "Auto-merge is disabled for this Work Item (a harness Merge Policy setting, " +
  "not a forge restriction). Merge the PR by hand whenever you're ready — " +
  "the harness's next scheduled Refresh Job (usually within 30-45 seconds) " +
  "will detect the merge and advance this Work Item to completion on its " +
  "own, with no Step Run history lost. No reset needed."
export const AUTO_MERGE_DISABLED_FOR_REPOSITORY =
  "Auto-merge is disabled for this repository (a harness Merge Policy " +
  "setting, not a forge restriction). Merge the PR by hand whenever you're " +
  "ready — the harness's next scheduled Refresh Job (usually within 30-45 " +
  "seconds) will detect the merge and advance this Work Item to completion " +
  "on its own, with no Step Run history lost. No reset needed."

/**
 * Human-merge reason when the effective Merge Policy is `off`.
 * A false Work Item pin is distinct from inheriting a live Repository `off`.
 */
export const decidePrMergeOffReason = (input: {
  readonly workItemAutoMergeOverride: boolean | null | undefined
}): string =>
  input.workItemAutoMergeOverride === false
    ? AUTO_MERGE_DISABLED_FOR_WORK_ITEM
    : AUTO_MERGE_DISABLED_FOR_REPOSITORY

const resolveContext = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    if (context.worktreePath === null || context.worktreePath.trim() === "") {
      return yield* new DecidePrMergeContextError({
        message: "Decide PR merge requires a persisted worktree path",
      })
    }
    if (context.sessionId === null || context.sessionId.trim() === "") {
      return yield* new DecidePrMergeContextError({
        message:
          "Decide PR merge requires a Session ID persisted by a successful Implement Step Run",
      })
    }
    const db = yield* DbService
    const repositories = yield* db.listRepositories
    const repository = repositories.find(
      ({ id }) => id === context.repositoryId,
    )
    if (repository === undefined) {
      return yield* new DecidePrMergeContextError({
        message: `Repository ${context.repositoryId} was not found`,
      })
    }
    return {
      repository,
      worktreePath: context.worktreePath,
      sessionId: context.sessionId,
    }
  })

export const parseDecidePrMergeResult = (
  output: string,
): DecidePrMergeResult | null => {
  const lines = output.split("\n").map((line) => line.trim())
  const nonEmptyLines = lines.filter((line) => line !== "")
  const resultLines = lines.filter((line) =>
    /^READY_FOR_AGENT_RESULT:/i.test(line),
  )
  const finalLine = nonEmptyLines.at(-1)

  if (
    resultLines.length !== 1 ||
    finalLine === undefined ||
    finalLine !== resultLines[0]
  ) {
    return null
  }
  if (/^READY_FOR_AGENT_RESULT:\s*CLANKER_MERGE$/i.test(finalLine)) {
    return { _tag: "clanker_merge" }
  }
  const needsHuman = finalLine.match(
    /^READY_FOR_AGENT_RESULT:\s*NEEDS_HUMAN\s*:\s*(.+)$/i,
  )
  if (needsHuman?.[1] !== undefined) {
    const reason = unwrapSentinelArgument(needsHuman[1])
    if (reason !== "") {
      return { _tag: "needs_human", reason: reason.slice(0, 500) }
    }
  }
  return null
}

/**
 * Continuation instructions for an explicit Resume of a merge-assessment
 * handoff. The recorded reason is context, not authorization. Only this
 * managed turn's final result line is parsed.
 */
export const mergeAssessmentResumePromptSection = (
  recordedReason: string | null,
): string => {
  const recorded =
    recordedReason === null || recordedReason.trim() === ""
      ? "The earlier handoff did not retain a separate reason text. Use the operator's clarification in this session."
      : `The recorded handoff was:\n${recordedReason.trim()}`
  return [
    "The operator resumed this merge assessment.",
    "Reconcile any clarification supplied with Resume or in the session with the recorded handoff, then decide again. Do not treat the clarification itself as permission to merge.",
    recorded,
    "Interactive session messages are not merge authorization. A previous READY_FOR_AGENT_RESULT line, including CLANKER_MERGE, does not count. Only the final result line of this managed turn is read.",
    "Do not merge the pull request. An approved decision still goes through the harness merge path, including current-head checks, conflicts, the repository CI gate, the effective Merge Policy, and Forge merge requirements.",
    "Resume is not a Merge Policy override.",
  ].join("\n")
}

/**
 * Production Decide PR Merge Lifecycle Step.
 * Continues the Implement OpenCode Session and asks for a risk-based decision:
 * whether a clanker may merge the PR or a human must. Does not merge.
 */
export const decidePrMerge = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const { repository, worktreePath, sessionId } =
      yield* resolveContext(context)
    const effectivePolicy = resolveEffectiveMergePolicy({
      repositoryMergePolicy: repository.mergePolicy,
      workItemMergeMode: context.mergeMode,
      workItemAutoMergeOverride: context.autoMergeOverride,
    })
    if (effectivePolicy === "off") {
      return {
        _tag: "needs_human" as const,
        reason: decidePrMergeOffReason({
          workItemAutoMergeOverride: decodeWorkItemAutoMergeOverride(
            context.autoMergeOverride,
          ),
        }),
      }
    }
    if (effectivePolicy === "always") {
      return { _tag: "clanker_merge" as const }
    }
    const accessScope = ((): string => {
      switch (repository.forge) {
        case "github":
          return "GitHub CLI or API access"
        case "gitlab":
          return "GitLab API access"
        case "azure-devops":
          return "Azure DevOps REST API access"
        default: {
          const _exhaustive: never = repository.forge
          return _exhaustive
        }
      }
    })()
    const auth = context.remote
      ? null
      : yield* resolveAgentTurnForgeAuth(repository).pipe(
          Effect.mapError((cause) => {
            if (
              cause instanceof AgentTurnForgeCredentialMissingError ||
              cause instanceof InvalidCapturedAgentBackendError
            ) {
              return new DecidePrMergeContextError({ message: cause.message })
            }
            return new DecidePrMergeContextError({
              message: `Failed to resolve the repository ${forgeDisplayName(repository.forge)} credential`,
            })
          }),
        )
    const branch = workItemBranchName({
      projectPath: repository.projectPath,
      issueNumber: context.issueNumber,
      workItemId: context.workItemId,
      origin: context.origin,
    })
    if (context.remote) {
      // A person may have pushed to the pull request since the checkout did.
      const fetched = yield* (yield* RemoteCheckout).run({
        directory: worktreePath,
        command: "git fetch --quiet origin",
      })
      if (fetched.exitCode !== 0) {
        return yield* new DecidePrMergeContextError({
          message: `Could not fetch the current pull request into the remote checkout to assess it: ${fetched.stderr.trim().slice(0, 500)}`,
        })
      }
    }
    const continuation =
      context.mergeAssessmentResume === undefined
        ? []
        : [
            mergeAssessmentResumePromptSection(
              context.mergeAssessmentResume.recordedReason,
            ),
            "",
          ]
    const prompt = [
      ...continuation,
      ...resumeAnswerPromptSections(context.resumeAnswer),
      "Assess whether this pull request is low enough risk for an automated agent (clanker) to merge, or whether a human must merge it.",
      ...(context.pullRequestNumber === undefined
        ? []
        : [
            `Assess ${repository.projectPath} pull/merge request #${context.pullRequestNumber}.`,
          ]),
      "Base the decision on risk: blast radius, security or auth changes, data migrations, irreversible operations, ambiguous requirements, incomplete verification, or anything that needs human judgment.",
      ...(auth === null
        ? [
            `The pull request is currently at origin/${branch}, which was just fetched. Assess that commit against its base branch on origin: the files checked out here can be older. GitHub is unavailable in this session, and the harness monitors the status checks itself.`,
            "Do not merge the pull request.",
          ]
        : [
            "Inspect the PR and its checks if needed. Do not merge the pull request.",
            agentTurnForgeCredentialGuidance(repository, auth, accessScope),
          ]),
      "End your final response with exactly one machine-readable result line:",
      "READY_FOR_AGENT_RESULT: CLANKER_MERGE",
      "or, only when a human must merge:",
      "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: <concise reason>",
    ].join("\n")
    const agentBackend = yield* AgentBackend
    const result = yield* agentBackend
      .continueTurn({
        sessionId,
        prompt,
        cwd: worktreePath,
        model: context.model,
        thinkingLevel: context.thinkingLevel,
        timeout:
          context.maxDuration ??
          DEFAULT_LIFECYCLE_MAX_DURATIONS.decide_pr_merge,
      })
      .pipe(
        asAgentDecision,
        Effect.mapError(
          (cause) =>
            new DecidePrMergeOpenCodeError({
              message:
                cause instanceof Error && cause.message.trim() !== ""
                  ? `${agentBackendLabel(context.agentBackend)} failed while deciding PR merge risk: ${cause.message}`
                  : `${agentBackendLabel(context.agentBackend)} failed while deciding PR merge risk`,
              cause,
            }),
        ),
      )
    const decision = parseDecidePrMergeResult(result.assistantText)
    if (decision === null) {
      return yield* new DecidePrMergeOpenCodeError({
        message: `${agentBackendLabel(context.agentBackend)} did not report CLANKER_MERGE or NEEDS_HUMAN`,
      })
    }
    return decision
  })
