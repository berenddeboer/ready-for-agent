import { createHash } from "node:crypto"
import { lstat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { Clock, Deferred, Effect, Fiber, FileSystem, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { DbService } from "@ready-for-agent/db-service"
import { CurrentStepRun } from "./capacity-gate.js"
import { loadCiRepairRetryRequest } from "./ci-repair-retry.js"
import type { CiRepairTarget } from "./ci-repair-work-item.js"
import { LifecycleStepFailedError } from "./errors.js"
import { runGit } from "./git.js"
import type {
  LifecycleStepContext,
  LifecycleStepsShape,
} from "./lifecycle-steps.js"
import { isLinearIssueSource } from "./linear-milestones.js"
import { promptUserContentSection } from "./sanitize-prompt-user-content.js"
import { scopeHandoffPath } from "./scope-handoff.js"

export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex")

export const ImplementAttempt = Schema.Struct({
  instructions: Schema.String,
  answer: Schema.String,
  clarification: Schema.Boolean,
  observation: Schema.optionalKey(Schema.String),
  // If the client exits before submission, these deltas are still owed.
  continuation: Schema.optionalKey(
    Schema.Struct({
      instructionsChanged: Schema.Boolean,
      answerChanged: Schema.Boolean,
      observationPending: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  // Absent until the process has stopped. Null means the snapshot failed.
  worktree: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type ImplementAttempt = typeof ImplementAttempt.Type

export type ImplementRetry = {
  // Recovery decisions for prompt selection and logs, not Step Run reason codes.
  readonly reason:
    | "session_missing"
    | "exact_reply"
    | "interrupted"
    | "no_turn_checkpoint"
    | "initial_not_submitted"
    | "continuation_not_submitted"
    | "instructions_changed"
    | "operator_input_changed"
    | "worktree_changed"
    | "ci_observation_changed"
  readonly instructionsChanged: boolean
  readonly deliveredInput?: string | null
  readonly answerChanged: boolean
  readonly clarification: boolean
}

export type ImplementInputs =
  | {
      readonly _tag: "issue"
      readonly issue: { readonly title: string; readonly body: string } | null
    }
  | {
      readonly _tag: "ci_repair"
      readonly target: CiRepairTarget
      readonly canRequestRetry: boolean
      readonly observation: string
    }

export const observationReceipt = (sessionId: string, observation: string) =>
  observation ? digest([sessionId, "ci_observation", observation]) : undefined

export const ciObservationChanged = (
  sql: SqlClient.SqlClient,
  workItemId: string,
  sessionId: string,
  attempt: ImplementAttempt,
) =>
  Effect.gen(function* () {
    const request = yield* loadCiRepairRetryRequest(sql, workItemId).pipe(
      Effect.mapError(
        () =>
          new LifecycleStepFailedError({
            message:
              "Cannot verify the CI observation for the saved Implement reply.",
          }),
      ),
    )
    if (!request) return attempt.observation !== undefined
    // A poll must settle before a turn can report on it.
    if (request.phase.kind !== "observed") return true
    return (
      attempt.observation !==
      observationReceipt(
        sessionId,
        promptUserContentSection("diagnostics", request.phase.message),
      )
    )
  })

export type ImplementContinuation = Pick<
  ImplementRetry,
  "instructionsChanged" | "answerChanged" | "deliveredInput"
> & { readonly reason: ImplementRetry["reason"] | "decision" }

export const pendingImplementInputs = (
  sessionId: string | null,
  inputs: ImplementInputs,
  continuation: ImplementContinuation | undefined,
) => {
  if (!sessionId) return { inputs, continuation, pendingReceipt: undefined }
  if (inputs._tag === "ci_repair") {
    const receipt = observationReceipt(sessionId, inputs.observation)
    return receipt && receipt === continuation?.deliveredInput
      ? {
          inputs: { ...inputs, observation: "" },
          continuation,
          pendingReceipt: undefined,
        }
      : { inputs, continuation, pendingReceipt: receipt }
  }
  if (!continuation?.instructionsChanged || !inputs.issue)
    return { inputs, continuation, pendingReceipt: undefined }
  const receipt = digest([sessionId, inputs.issue.title, inputs.issue.body])
  return receipt === continuation.deliveredInput
    ? {
        inputs,
        continuation: { ...continuation, instructionsChanged: false },
        pendingReceipt: undefined,
      }
    : { inputs, continuation, pendingReceipt: receipt }
}

const deliveryPath = "$.deliveredInput"

// Legacy checkpoints and backends without turn tracking have no issue
// digest. The reconciler only upserts issues whose stored data changed.
// Keep the first attempt in this retry chain as the baseline. Selecting
// a model for a retry does not prove its prompt reached the session.
export const readImplementInputHistory = (
  sql: SqlClient.SqlClient,
  workItem: {
    readonly id: string
    readonly repository_id: string
    readonly issue_tracker: string | null
    readonly issue_native_id: string | null
    readonly issue_number: number | null
  },
) =>
  sql
    .unsafe<{ deliveredInput: string | null; issueChanged: number }>(
      `WITH attempts AS (
           SELECT run.rowid AS position, run.reason_detail,
                  COALESCE(model.created_at, run.started_at, run.queued_at) AS started
           FROM step_run run
           LEFT JOIN step_run_agent_model model ON model.step_run_id = run.id
           WHERE run.work_item_id = ? AND run.step = 'implement'
             AND run.status IN ('failed', 'interrupted')
             AND run.rowid > COALESCE((
               SELECT MAX(prior.rowid) FROM step_run prior
               WHERE prior.work_item_id = run.work_item_id
                 AND (prior.step != 'implement' OR prior.status = 'succeeded')
             ), 0)
         )
       SELECT (
         SELECT json_extract(reason_detail, '${deliveryPath}') FROM attempts
         WHERE json_valid(reason_detail) AND json_type(reason_detail, '${deliveryPath}') = 'text'
         ORDER BY position DESC LIMIT 1
       ) AS deliveredInput, EXISTS (
         SELECT 1 FROM issue
         WHERE repository_id = ? AND issue_tracker = ? AND issue_native_id = ?
           AND updated_at >= (SELECT MIN(started) FROM attempts)
       ) AS issueChanged`,
      [
        workItem.id,
        workItem.repository_id,
        workItem.issue_tracker ?? "github",
        workItem.issue_native_id || String(workItem.issue_number),
      ],
    )
    .pipe(
      Effect.map(([update]) => ({
        instructionsChanged: Boolean(update?.issueChanged),
        deliveredInput: update?.deliveredInput ?? null,
      })),
    )

// Without transcript recovery, only an acknowledgement from the running
// turn establishes delivery. Bind the receipt to the session and the exact
// issue update or CI observation, without storing the prompt.
export const recordInputDelivery = (workItemId: string, receipt: string) =>
  Effect.gen(function* () {
    const step = yield* CurrentStepRun
    if (!step) return
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(
      `UPDATE step_run SET reason_detail = json_set(COALESCE(reason_detail, '{}'), '${deliveryPath}', ?)
       WHERE id = ? AND work_item_id = ? AND step = 'implement' AND status = 'running'`,
      [receipt, step.stepRunId, workItemId],
    )
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Could not record Implement input delivery"),
    ),
  )

// Persist while the turn runs, and drain an acknowledgement even if the
// backend fails or is interrupted immediately after emitting it.
export const observeInputDelivery = <A, E>(
  workItemId: string,
  receipt: string,
  run: (accepted: () => void) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const accepted = yield* Deferred.make<boolean>()
      const writer = yield* Deferred.await(accepted).pipe(
        Effect.flatMap((received) =>
          received ? recordInputDelivery(workItemId, receipt) : Effect.void,
        ),
        Effect.forkScoped,
      )
      return yield* run(() =>
        Deferred.doneUnsafe(accepted, Effect.succeed(true)),
      ).pipe(
        // Only the adapter can acknowledge the prompt. A returned reply is
        // checkpointed separately; process exit alone is not delivery evidence.
        Effect.ensuring(
          Deferred.succeed(accepted, false).pipe(
            Effect.andThen(Fiber.join(writer)),
          ),
        ),
      )
    }),
  )

export const loadImplementIssue = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const db = yield* DbService
    const stored = (yield* db.listIssues(context.repositoryId)).find(
      (candidate) =>
        isLinearIssueSource(context.issueSource)
          ? candidate.nativeId === context.issueSource.nativeId
          : candidate.issueNumber === context.issueNumber,
    )
    return stored === undefined
      ? context.issueTitle === null
        ? null
        : { title: context.issueTitle, body: "" }
      : { title: stored.title, body: stored.body }
  })

export const implementInstructions = (
  context: LifecycleStepContext,
  issue: { readonly title: string; readonly body: string } | null,
) =>
  digest([
    context.repositoryId,
    context.issueSource,
    context.issueNumber,
    issue,
    context.startingCommitOid,
    context.worktreePath,
    context.ciRepairDefaultBranch,
    context.ciRepairHeadSha,
    context.ciRepairFailingRuns,
  ])

// Capture *after* the agent's edits, before consuming its reply. Status alone
// misses modifications to a file which was already dirty or untracked.
export const implementFingerprint = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const git = (...args: string[]) =>
      runGit({ localPath: cwd, isBare: false }, args)
    const head = yield* git("rev-parse", "HEAD")
    const status = yield* git(
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    )
    const index = yield* git("diff", "--cached", "--raw", "--no-abbrev", "HEAD")
    const hash = createHash("sha256").update(
      JSON.stringify([cwd, head, status, index]),
    )
    const paths = new Set([scopeHandoffPath(cwd)])
    for (const entry of status.split("\0")) {
      if (entry) paths.add(join(cwd, entry.slice(3)))
    }
    for (const path of paths) {
      hash.update(JSON.stringify(path))
      const stat = yield* Effect.tryPromise(() => statIfPresent(path))
      if (!stat) {
        hash.update("deleted")
        continue
      }
      if (stat.isSymbolicLink()) {
        // Git tracks the link text, even for a dangling or external target.
        hash.update(digest(["symlink", yield* fs.readLink(path)]))
        continue
      }
      if (!stat.isFile()) return null
      hash.update(digest(stat.mode))
      hash.update(
        createHash("sha256")
          .update(yield* fs.readFile(path))
          .digest(),
      )
    }
    return hash.digest("hex")
  }).pipe(Effect.orElseSucceed(() => null))

export const verifyImplementWorktree = (
  steps: LifecycleStepsShape,
  cwd: string | null,
  attempt: ImplementAttempt,
  completedAt: number | undefined,
) =>
  Effect.gen(function* () {
    if (!cwd) return null
    if (attempt.worktree && steps.implementFingerprint) {
      const fingerprint = yield* steps.implementFingerprint(cwd)
      return fingerprint === null ? null : fingerprint === attempt.worktree
    }
    if (
      attempt.worktree === undefined &&
      completedAt !== undefined &&
      steps.unchangedSinceImplementReply
    )
      return yield* steps.unchangedSinceImplementReply(cwd, completedAt)
    return null
  })

// Inspect the directory entry itself, including dangling symlinks. Following
// a link would compare the target's timestamps instead of the worktree edit.
const statIfPresent = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null
    throw error
  })

// Only used when the harness died before the stop callback could fingerprint
// the edits. A hash taken for the first time on Retry cannot establish freshness.
// Check metadata changes too: a reverted file may already be clean, and a
// removed untracked file leaves only its directory's change time behind.
export const unchangedSinceImplementReply = (
  cwd: string,
  completedAt: number,
) =>
  Effect.gen(function* () {
    if (
      !Number.isSafeInteger(completedAt) ||
      completedAt <= 0 ||
      completedAt > (yield* Clock.currentTimeMillis)
    )
      return null
    const root = resolve(cwd)
    const git = (...args: string[]) =>
      runGit({ localPath: root, isBare: false }, [
        "--no-optional-locks",
        ...args,
      ])
    const metadata = yield* git(
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
      "--git-path",
      "HEAD",
      "--git-path",
      "logs/HEAD",
      "--git-path",
      "index",
      "--symbolic-full-name",
      "HEAD",
    )
    // rev-parse prints one line per requested path/ref in argument order.
    // An embedded newline or unexpected Git output makes attribution unsafe.
    const fields = metadata.trimEnd().split("\n")
    if (fields.length !== 5) return null
    const [common, head, reflog, index, ref] = fields
    if (!common || !head || !reflog || !index || !ref) return null
    if (ref !== "HEAD" && !ref.startsWith("refs/")) return null
    const files = yield* git("ls-files", "-co", "--exclude-standard", "-z")
    const required = new Set([root, head, index])
    const paths = new Set([...required, reflog])
    for (const name of [...files.split("\0"), scopeHandoffPath(root)]) {
      if (!name) continue
      let path = resolve(root, name)
      if (!path.startsWith(`${root}/`)) return null
      while (!paths.has(path)) {
        paths.add(path)
        path = dirname(path)
      }
    }
    return yield* Effect.tryPromise(async () => {
      // Another worktree can move the shared branch without updating this
      // worktree's HEAD, reflog or index. Check the ref independently.
      if (ref !== "HEAD") {
        const branch =
          (await statIfPresent(join(common, ref))) ??
          (await lstat(join(common, "packed-refs")))
        if (branch.ctimeMs >= completedAt || branch.mtimeMs >= completedAt)
          return false
      }
      for (const path of paths) {
        // ls-files includes tracked deletions. The first surviving parent
        // records when the directory entry was removed.
        const stat = required.has(path)
          ? await lstat(path)
          : await statIfPresent(path)
        if (!stat) continue
        if (stat.ctimeMs >= completedAt || stat.mtimeMs >= completedAt)
          return false
      }
      return true
    })
  }).pipe(Effect.orElseSucceed(() => null))
