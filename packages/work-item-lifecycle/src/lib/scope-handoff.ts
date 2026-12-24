import { join } from "node:path"
import { Effect, FileSystem } from "effect"
import { workItemOriginPolicy } from "@ready-for-agent/lifecycle-model"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import { promptUserContentSection } from "./sanitize-prompt-user-content.js"

const MACHINE_PREFIX = /^[a-z0-9][a-z0-9_-]+:(?=~?\/)/i

/** Whether a checkout is on a MicroVM, addressed as `machine:~/path`. */
export const isRemoteDirectory = (directory: string): boolean =>
  MACHINE_PREFIX.test(directory)

/** A path as both the shell and the file tools of its MicroVM accept it. */
export const remotePath = (path: string): string =>
  path.replace(MACHINE_PREFIX, "")

/** Kept with the worktree across Retry and compaction; excluded from publication. */
export const scopeHandoffPath = (worktreePath: string): string =>
  join(remotePath(worktreePath), ".ready-for-agent", "scope.md")

/** Continuations can point the agent at the current file without copying it. */
export const ensureScopeHandoff = (
  context: LifecycleStepContext,
  worktreePath: string,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = scopeHandoffPath(worktreePath)
    if (!(yield* fs.exists(path))) {
      yield* fs.makeDirectory(join(worktreePath, ".ready-for-agent"), {
        recursive: true,
      })
      yield* fs.writeFileString(
        path,
        [
          `# Scope for Work Item ${context.workItemId}`,
          workItemOriginPolicy(context.origin).scopeIssueLine({
            issueUrl: context.issueSource?.url ?? null,
            repositoryId: context.repositoryId,
            issueNumber: context.issueNumber ?? 0,
          }),
          "",
          "## Agreed requirements",
          "Not yet summarized. Read the Issue and explicit operator decisions in this Session.",
          "",
          "## Operator amendments and accepted limitations",
          "None recorded yet; this does not mean none exist in the Session.",
          "",
          "## Deferred work",
          "Record explicit exclusions with their source and any follow-up Issue.",
          "",
        ].join("\n"),
      )
    }
    return path
  })

export const readScopeHandoff = (
  context: LifecycleStepContext,
  worktreePath: string,
) =>
  Effect.gen(function* () {
    const path = yield* ensureScopeHandoff(context, worktreePath)
    const contents = yield* (yield* FileSystem.FileSystem).readFileString(path)
    return {
      path,
      section: promptUserContentSection("scope_handoff", contents),
    }
  })

export const scopeGuidance = (path: string, includeDecisionMarker: boolean) =>
  [
    "## Scope handoff",
    `Durable scope file: ${path}`,
    "Before implementing, reviewing, or delegating, reconcile this handoff with the Issue and the latest explicit operator decisions in this Session. Update only this scope file to record the agreed requirements, amendments, accepted limitations, and deferred work with source quotes or references.",
    "Explicit operator amendments override the original Issue where they conflict. Agent suggestions and review findings are not operator approval to change scope. Preserve decisions across retries; never infer acceptance from silence. If a material conflict cannot be resolved from those sources, request a scope decision instead of inventing one." +
      (includeDecisionMarker
        ? " Write the request, options, and recommendation, then end with exactly READY_FOR_AGENT_RESULT: DECISION_NEEDED. Do not combine that marker with another result line, and do not treat silence as acceptance."
        : ""),
    "Pass the complete reconciled scope handoff to every delegated agent, including reviewers; an Issue link alone is insufficient. Keep it current when the operator changes scope, before returning or compacting the Session.",
  ].join("\n")

export const loadScopeHandoff = (
  context: LifecycleStepContext,
  worktreePath: string,
) =>
  readScopeHandoff(context, worktreePath).pipe(
    Effect.map(
      ({ path, section }) => `${scopeGuidance(path, true)}\n${section}`,
    ),
  )
