import { Effect, Schema } from "effect"
import { AgentBackend, agentBackendLabel } from "@ready-for-agent/agent-backend"
import { DbService } from "@ready-for-agent/db-service"
import type { Forge } from "@ready-for-agent/lifecycle-model"
import {
  type AgentTurnForgeAuth,
  AgentTurnForgeCredentialMissingError,
  type AgentTurnForgeRepository,
  InvalidCapturedAgentBackendError,
  agentTurnForgeCredentialGuidance,
  forgeDisplayName,
  resolveAgentTurnForgeAuth,
} from "./agent-turn-forge-auth.js"
import { asAgentDecision } from "./capacity-gate.js"
import { forgeObservation } from "./forge-observation.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import {
  buildRemotePrRecoveryPrompt,
  fetchRemotePr,
  pushRemotePrRepair,
  remotePrRepairGuidance,
  withRemotePrCheckout,
} from "./remote-pr-repair.js"
import { DEFAULT_LIFECYCLE_MAX_DURATIONS } from "./types.js"
import { unwrapSentinelArgument } from "./unwrap-sentinel-argument.js"
import { workItemBranchName } from "./worktree-names.js"

export class ResolvePrMergeConflictContextError extends Schema.TaggedError<ResolvePrMergeConflictContextError>()(
  "ResolvePrMergeConflictContextError",
  {
    message: Schema.String,
  },
) {}

export class ResolvePrMergeConflictOpenCodeError extends Schema.TaggedError<ResolvePrMergeConflictOpenCodeError>()(
  "ResolvePrMergeConflictOpenCodeError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type ResolvePrMergeConflictResult =
  | { readonly _tag: "processed" }
  | { readonly _tag: "needs_human"; readonly reason: string }

const parseResult = (
  output: string,
): "processed" | { readonly reason: string } | null => {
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
  if (/^READY_FOR_AGENT_RESULT:\s*PROCESSED$/i.test(finalLine)) {
    return "processed"
  }
  const needsHuman = finalLine.match(
    /^READY_FOR_AGENT_RESULT:\s*NEEDS_HUMAN\s*:\s*(.+)$/i,
  )
  if (needsHuman?.[1] === undefined) {
    return null
  }
  const reason = unwrapSentinelArgument(needsHuman[1])
  return reason === "" ? null : { reason: reason.slice(0, 500) }
}

const hasResultLine = (output: string): boolean =>
  output
    .split("\n")
    .some((line) => /^READY_FOR_AGENT_RESULT:/i.test(line.trim()))

const mergeConflictOutcomeContractLines = (): readonly string[] => [
  "You may include a concise work and verification summary before the result line.",
  "End your final response with exactly one machine-readable result line:",
  "READY_FOR_AGENT_RESULT: PROCESSED",
  "or, only when the conflict could not be resolved and pushed autonomously or requires a human decision:",
  "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: <concise reason>",
]

const REMOTE_OUTCOME_CONTRACT: readonly string[] = [
  "You may include a concise work and verification summary before the result line.",
  "End your final response with exactly one machine-readable result line:",
  "READY_FOR_AGENT_RESULT: PROCESSED",
  "or, only when the conflict could not be resolved autonomously or requires a human decision:",
  "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: <concise reason>",
]

const forgeFetchPushAccessScope = (forge: Forge): string => {
  switch (forge) {
    case "github":
      return "GitHub CLI, API, fetch, or push access"
    case "gitlab":
      return "GitLab API, fetch, or push access"
    case "azure-devops":
      return "Azure DevOps REST API, fetch, or push access"
    default: {
      const _exhaustive: never = forge
      return _exhaustive
    }
  }
}

const workPrompt = (
  repository: AgentTurnForgeRepository,
  auth: AgentTurnForgeAuth,
): string =>
  [
    "Resolve the merge conflict on the existing pull request for this worktree by rebasing its branch.",
    "Fetch origin and inspect the pull request to determine its current base branch (normally the repository default branch).",
    "Incorporate every current remote commit from the pull-request branch into the local branch before rebasing onto the latest remote base branch. Do not drop another contributor's commits.",
    "Resolve the rebase conflicts, then run the appropriate verification for the repository.",
    "Push the rebased pull-request branch with --force-with-lease. Do not use an unconditional force push.",
    "If the lease is rejected, refetch, incorporate the updated remote PR branch, rebase onto the current remote base again, verify, and retry the --force-with-lease push exactly once. If that second push cannot safely succeed, stop and report human intervention is needed via the NEEDS_HUMAN outcome.",
    "Do not create or merge another pull request and do not do unrelated work.",
    agentTurnForgeCredentialGuidance(
      repository,
      auth,
      forgeFetchPushAccessScope(repository.forge),
    ),
    ...mergeConflictOutcomeContractLines(),
  ].join("\n")

const remoteWorkPrompt = (branch: string, base: string): string =>
  [
    `Resolve the merge conflict on the existing pull request for this checkout by rebasing its branch onto origin/${base}.`,
    ...remotePrRepairGuidance(branch),
    "Resolve the rebase conflicts, then run the appropriate verification for the repository.",
    "Do not do unrelated work.",
    ...REMOTE_OUTCOME_CONTRACT,
  ].join("\n")

const outcomeFallbackPrompt = (outcomeContract: readonly string[]): string =>
  [
    "Based only on the PR merge-conflict resolution work you just did in this session, report the outcome.",
    "Do not change files or run builds, tests or other project checks.",
    ...outcomeContract,
  ].join("\n")

export const resolvePrMergeConflict = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    if (context.worktreePath === null || context.worktreePath.trim() === "") {
      return yield* new ResolvePrMergeConflictContextError({
        message: "Resolve PR Merge Conflict requires a persisted worktree path",
      })
    }
    if (context.sessionId === null || context.sessionId.trim() === "") {
      return yield* new ResolvePrMergeConflictContextError({
        message:
          "Resolve PR Merge Conflict requires a Session ID persisted by a successful Implement Step Run",
      })
    }
    const db = yield* DbService
    const repositories = yield* db.listRepositories
    const repository = repositories.find(
      ({ id }) => id === context.repositoryId,
    )
    if (repository === undefined) {
      return yield* new ResolvePrMergeConflictContextError({
        message: `Repository ${context.repositoryId} was not found`,
      })
    }
    const { sessionId, worktreePath } = context
    const agentBackend = yield* AgentBackend
    const timeout =
      context.maxDuration ??
      DEFAULT_LIFECYCLE_MAX_DURATIONS.resolve_pr_merge_conflict

    const continueTurn = (prompt: string, phase: string) =>
      agentBackend
        .continueTurn({
          sessionId,
          prompt,
          cwd: worktreePath,
          model: context.model,
          thinkingLevel: context.thinkingLevel,
          timeout,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ResolvePrMergeConflictOpenCodeError({
                message: `${agentBackendLabel(context.agentBackend)} failed while resolving PR merge conflict (${phase})`,
                cause,
              }),
          ),
        )

    /** One work turn, and one more when it did not report an outcome. */
    const resolve = (
      prompt: string,
      phase: string,
      outcomeContract: readonly string[],
    ) =>
      Effect.gen(function* () {
        const work = yield* continueTurn(prompt, phase)
        let result = parseResult(work.assistantText)
        if (result === null && !hasResultLine(work.assistantText)) {
          const fallback = yield* continueTurn(
            outcomeFallbackPrompt(outcomeContract),
            "outcome fallback",
          ).pipe(asAgentDecision)
          result = parseResult(fallback.assistantText)
        }
        if (result === null) {
          return yield* new ResolvePrMergeConflictOpenCodeError({
            message: `${agentBackendLabel(context.agentBackend)} did not report PROCESSED or NEEDS_HUMAN`,
          })
        }
        return result === "processed"
          ? ({ _tag: "processed" } satisfies ResolvePrMergeConflictResult)
          : ({
              _tag: "needs_human",
              reason: result.reason,
            } satisfies ResolvePrMergeConflictResult)
      })

    if (context.remote) {
      const branch = workItemBranchName({
        projectPath: repository.projectPath,
        issueNumber: context.issueNumber,
        workItemId: context.workItemId,
        origin: context.origin,
      })
      const status = yield* (yield* forgeObservation(
        repository,
      )).getPullRequestCheckStatus(
        repository,
        branch,
        context.pullRequestNumber,
      )
      // A person can have resolved it before Retry, perhaps because the
      // MicroVM is gone. The check watch decides what happens next.
      if (status._tag === "closed" || status.mergeability !== "conflicting") {
        return { _tag: "processed" } satisfies ResolvePrMergeConflictResult
      }
      const base = status.baseRefName ?? "HEAD"
      const attempt = (prompt: string, phase: string) =>
        Effect.gen(function* () {
          const result = yield* resolve(prompt, phase, REMOTE_OUTCOME_CONTRACT)
          if (result._tag === "needs_human") return { result, problem: null }
          const problem = yield* pushRemotePrRepair(worktreePath, branch, {
            rebasedOnto: base,
          })
          return { result, problem }
        })
      return yield* withRemotePrCheckout(
        worktreePath,
        Effect.gen(function* () {
          yield* fetchRemotePr(worktreePath, branch)
          const first = yield* attempt(remoteWorkPrompt(branch, base), "work")
          if (first.problem === null) return first.result
          yield* fetchRemotePr(worktreePath, branch)
          const second = yield* attempt(
            buildRemotePrRecoveryPrompt(
              first.problem,
              branch,
              REMOTE_OUTCOME_CONTRACT,
            ),
            "recovery",
          )
          return second.problem === null
            ? second.result
            : ({
                _tag: "needs_human",
                reason: `The merge conflict resolution could not be pushed from the MicroVM. Resolve the conflict on the pull request branch; the Harness then continues. ${second.problem.slice(-500)}`,
              } satisfies ResolvePrMergeConflictResult)
        }),
      )
    }

    const auth = yield* resolveAgentTurnForgeAuth(repository).pipe(
      Effect.mapError((cause) => {
        if (
          cause instanceof AgentTurnForgeCredentialMissingError ||
          cause instanceof InvalidCapturedAgentBackendError
        ) {
          return new ResolvePrMergeConflictContextError({
            message: cause.message,
          })
        }
        return new ResolvePrMergeConflictContextError({
          message: `Failed to resolve the repository ${forgeDisplayName(repository.forge)} credential`,
        })
      }),
    )
    return yield* resolve(
      workPrompt(repository, auth),
      "work",
      mergeConflictOutcomeContractLines(),
    )
  })
