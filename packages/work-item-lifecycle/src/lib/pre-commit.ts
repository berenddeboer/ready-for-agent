import { dirname, resolve } from "node:path"
import { Effect, FileSystem } from "effect"
import type { SqlClient } from "effect/sql"
import { AgentBackend, agentBackendLabel } from "@ready-for-agent/agent-backend"
import type { DbService } from "@ready-for-agent/db-service"
import {
  type CapacityDemand,
  HARNESS_WORK,
  LOCAL_WORK,
  withCapacity,
} from "./capacity-gate.js"
import { runGitInWorktree } from "./checkout-execution.js"
import { parseDecisionNeeded } from "./decision-needed.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import {
  PreCommitInvalidWorktreeContextError,
  PreCommitOpenCodeError,
  PreCommitSessionContextMissingError,
  PreCommitStageError,
  PreCommitWorktreeContextMissingError,
} from "./pre-commit-errors.js"
import { loadScopeHandoff } from "./scope-handoff.js"
import { DEFAULT_LIFECYCLE_MAX_DURATIONS } from "./types.js"

const resolveWorktreePath = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = context.worktreePath
    if (worktreePath === null || worktreePath.trim() === "") {
      return yield* new PreCommitWorktreeContextMissingError({
        workItemId: context.workItemId,
        message:
          "Pre-Commit requires a worktree path persisted by Create Worktree",
      })
    }

    const fs = yield* FileSystem.FileSystem
    const exists = yield* fs.exists(worktreePath)
    if (!exists) {
      return yield* new PreCommitInvalidWorktreeContextError({
        workItemId: context.workItemId,
        worktreePath,
        message: `Worktree path does not exist: ${worktreePath}`,
      })
    }

    const stat = yield* fs.stat(worktreePath)
    if (stat.type !== "Directory") {
      return yield* new PreCommitInvalidWorktreeContextError({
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
      new PreCommitSessionContextMissingError({
        workItemId: context.workItemId,
        message:
          "Pre-Commit requires a Session ID persisted by a successful Implement Step Run",
      }),
    )
  }
  return Effect.succeed(sessionId)
}

const writeHookOutputLog = (workItemId: string, output: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const logPath = yield* Effect.acquireRelease(
      fs.makeTempFile({
        prefix: `ready-for-agent-pre-commit-${workItemId}-`,
        suffix: ".log",
      }),
      (path) =>
        fs
          .remove(dirname(path), { recursive: true, force: true })
          .pipe(Effect.orDie),
    )
    yield* fs.writeFileString(logPath, output)
    yield* fs.chmod(logPath, 0o600)
    return logPath
  })

const buildFixPrompt = (exitCode: number, logPath: string) =>
  [
    "The repository pre-commit hook failed after staging the worktree changes.",
    `Exit code: ${exitCode}`,
    `Full hook output is at: ${logPath}`,
    "Do not read that log or re-run the pre-commit hook in this main session — hook output is noisy and must stay out of the main context.",
    "Delegate to a sub-agent that:",
    "1. Reads the log and/or runs `git hook run --ignore-missing pre-commit` in this worktree",
    "2. Returns only a concise summary of what failed and what to fix (no raw hook logs)",
    "Use that summary to diagnose and fix the failures in this worktree so pre-commit can pass.",
    "When re-checking, use a sub-agent again for the same reason; only bring back pass/fail plus a short failure summary.",
    "Keep repairs limited to the failed checks within the agreed scope. The harness owns full review; these delegates verify checks, not the entire feature.",
    "Do not create a git commit or open a pull request.",
    "If a genuine scope or operator decision is unresolved, do not guess. Write the decision request, options, and recommendation, then end with READY_FOR_AGENT_RESULT: DECISION_NEEDED as the only result line.",
  ].join("\n")

const askOpencodeToFix = (
  context: LifecycleStepContext,
  worktreePath: string,
  sessionId: string,
  exitCode: number,
  output: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const logPath = yield* writeHookOutputLog(context.workItemId, output)
      const agentBackend = yield* AgentBackend
      const scopeHandoff = yield* loadScopeHandoff(context, worktreePath)
      const turn = yield* agentBackend
        .continueTurn({
          sessionId,
          replyToPromptOnly: true,
          collectBackgroundReplies: true,
          prompt: `${buildFixPrompt(exitCode, logPath)}\n\n${scopeHandoff}`,
          cwd: worktreePath,
          model: context.model,
          thinkingLevel: context.thinkingLevel,
          timeout:
            context.maxDuration ?? DEFAULT_LIFECYCLE_MAX_DURATIONS.pre_commit,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new PreCommitOpenCodeError({
                message: `${agentBackendLabel(context.agentBackend)} failed to fix pre-commit validation failures`,
                worktreePath,
                sessionId,
                cause,
              }),
          ),
        )
      const requests = new Set<string>()
      for (const reply of turn.assistantReplies ?? [turn.assistantText]) {
        const decision = parseDecisionNeeded(reply)
        if (decision._tag === "invalid") {
          return yield* new PreCommitOpenCodeError({
            message: `${agentBackendLabel(context.agentBackend)} reported an invalid decision marker: ${decision.message}`,
            worktreePath,
            sessionId,
          })
        }
        if (decision._tag === "needed") {
          requests.delete(decision.request)
          requests.add(decision.request)
        }
      }
      if (!requests.size) return undefined
      // Free-form requests can change meaning between updates. Preserve
      // distinct versions for the operator instead of guessing equivalence.
      return {
        _tag: "decision_needed" as const,
        request: [...requests].reverse().join("\n\nEarlier request:\n"),
      }
    }),
  )

/**
 * What a command that triggers the pre-commit hook takes. Without a hook there
 * is no check to run, so it takes nothing.
 */
export const preCommitDemand = (worktreePath: string) =>
  Effect.gen(function* () {
    // Newer Git also finds hooks defined in its configuration.
    const listed = yield* runGitInWorktree(worktreePath, [
      "hook",
      "list",
      "pre-commit",
    ])
    if (listed.exitCode === 0) return LOCAL_WORK
    if (listed.exitCode === 1) return HARNESS_WORK
    // Older Git has no `hook list` and only runs hooks from a directory.
    const located = yield* runGitInWorktree(worktreePath, [
      "rev-parse",
      "--git-path",
      "hooks/pre-commit",
    ])
    if (located.exitCode !== 0) return LOCAL_WORK
    const fs = yield* FileSystem.FileSystem
    return (yield* fs.exists(resolve(worktreePath, located.stdout.trim())))
      ? LOCAL_WORK
      : HARNESS_WORK
  }).pipe(Effect.orElseSucceed((): CapacityDemand => LOCAL_WORK))

/**
 * Production Pre-Commit Lifecycle Step.
 * Stages all worktree changes then runs the repository pre-commit hook via
 * `git hook run --ignore-missing pre-commit`. Missing hooks succeed. A failing
 * hook writes full output to a temp log, continues the Implement OpenCode
 * Session with instructions to diagnose via a sub-agent (keeping raw hook
 * logs out of the main context), then re-stages and re-runs until the hook
 * passes (bounded by the step max duration). OpenCode or stage failures fail
 * the Step Run.
 */
export type PreCommitTurnResult =
  | undefined
  | {
      readonly _tag: "decision_needed"
      readonly request: string
    }

export const preCommit = (
  context: LifecycleStepContext,
  /** Run before each check and each repair, so a caller can report progress. */
  progress: {
    readonly beforeCheck?: Effect.Effect<
      void,
      never,
      SqlClient.SqlClient | DbService
    >
    readonly beforeRepair?: Effect.Effect<
      void,
      never,
      SqlClient.SqlClient | DbService
    >
  } = {},
) =>
  Effect.gen(function* () {
    const worktreePath = yield* resolveWorktreePath(context)
    const sessionId = yield* resolveSessionId(context)

    for (;;) {
      const stage = yield* runGitInWorktree(worktreePath, ["add", "-A"])
      if (stage.exitCode !== 0) {
        return yield* new PreCommitStageError({
          message: `Failed to stage worktree changes before pre-commit (exit ${stage.exitCode})`,
          worktreePath,
          exitCode: stage.exitCode,
          output: stage.output || "(no output)",
        })
      }

      if (progress.beforeCheck !== undefined) yield* progress.beforeCheck
      const hook = yield* withCapacity(
        yield* preCommitDemand(worktreePath),
        runGitInWorktree(worktreePath, [
          "hook",
          "run",
          "--ignore-missing",
          "pre-commit",
        ]),
      )
      if (hook.exitCode === 0) {
        return
      }

      if (progress.beforeRepair !== undefined) yield* progress.beforeRepair
      const fix = yield* askOpencodeToFix(
        context,
        worktreePath,
        sessionId,
        hook.exitCode,
        hook.output || "(no output)",
      )
      if (fix?._tag === "decision_needed") {
        return fix
      }
    }
  })
