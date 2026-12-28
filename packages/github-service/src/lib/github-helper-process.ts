import type { Effect } from "effect"
import { advanceTodoIssueToInProgressProgram } from "../bin/advance-todo-issue-to-in-progress.js"
import { runGitHubCli } from "../bin/cli.js"
import { closeOpenPullRequestsAndDeleteBranchProgram } from "../bin/close-open-pull-requests-and-delete-branch.js"
import { closePassingSpecProgram } from "../bin/close-passing-spec.js"
import { runCountOpenNonDraftPullRequestsProgram } from "../bin/count-open-non-draft-pull-requests.js"
import { createDraftPullRequestProgram } from "../bin/create-draft-pull-request.js"
import { ensureIssueCommentProgram } from "../bin/ensure-issue-comment.js"
import { ensureIssueCompletedWithSummaryProgram } from "../bin/ensure-issue-completed-with-summary.js"
import { findOpenPullRequestNumberProgram } from "../bin/find-open-pr-number.js"
import { getAuthenticatedUserLoginProgram } from "../bin/get-authenticated-user-login.js"
import { getOpenPullRequestNumberProgram } from "../bin/get-open-pr-number.js"
import { getPrCheckStatusProgram } from "../bin/get-pr-check-status.js"
import { getPrLifecycleStatusProgram } from "../bin/get-pr-lifecycle-status.js"
import { getPrStatusCheckDiagnosticsProgram } from "../bin/get-pr-status-check-diagnostics.js"
import { listCiGateCatalogProgram } from "../bin/list-ci-gate-catalog.js"
import { listReadyIssuesProgram } from "../bin/list-ready-issues.js"
import { markPrReadyForReviewProgram } from "../bin/mark-pr-ready-for-review.js"
import { mergePullRequestProgram } from "../bin/merge-pull-request.js"
import { observeAutomatedReviewEvidenceProgram } from "../bin/observe-automated-review-evidence.js"
import { observeCiGateProgram } from "../bin/observe-ci-gate.js"
import { observeSpecsProgram } from "../bin/observe-specs.js"
import { publishSpecFollowUpsProgram } from "../bin/publish-spec-follow-ups.js"
import { readAutomatedReviewFeedbackProgram } from "../bin/read-automated-review-feedback.js"
import { readCiRepairRunProgram } from "../bin/read-ci-repair-run.js"
import { readSpecBaselineProgram } from "../bin/read-spec-baseline.js"
import { readSpecConversationProgram } from "../bin/read-spec-conversation.js"
import { readSpecReopenEventIdProgram } from "../bin/read-spec-reopen-event-id.js"
import { rerunFailedJobsProgram } from "../bin/rerun-failed-jobs.js"
import { rerunWorkflowRunProgram } from "../bin/rerun-workflow-run.js"
import { updateOpenDraftPullRequestCopyProgram } from "../bin/update-open-draft-pull-request-copy.js"
import { uploadUserAttachmentProgram } from "../bin/upload-user-attachment.js"
import { githubServiceBinScriptPath } from "../bin-script-path.js"
import type { GitHubService } from "./github-service.js"

/** Hidden argv token: re-enter the same executable as a GitHub helper. */
export const INTERNAL_GITHUB_HELPER_ARG =
  "--ready-for-agent-internal-github-helper"

export const GITHUB_HELPER_OPERATIONS = [
  "list-ready-issues",
  "observe-specs",
  "publish-spec-follow-ups",
  "read-spec-baseline",
  "read-spec-conversation",
  "read-spec-reopen-event-id",
  "list-ci-gate-catalog",
  "observe-ci-gate",
  "get-authenticated-user-login",
  "get-open-pr-number",
  "find-open-pr-number",
  "close-open-pull-requests-and-delete-branch",
  "count-open-non-draft-pull-requests",
  "create-draft-pull-request",
  "update-open-draft-pull-request-copy",
  "get-pr-check-status",
  "get-pr-status-check-diagnostics",
  "observe-automated-review-evidence",
  "read-automated-review-feedback",
  "get-pr-lifecycle-status",
  "mark-pr-ready-for-review",
  "merge-pull-request",
  "rerun-workflow-run",
  "read-ci-repair-run",
  "rerun-failed-jobs",
  "upload-user-attachment",
  "ensure-issue-completed-with-summary",
  "ensure-issue-comment",
  "advance-todo-issue-to-in-progress",
  "close-passing-spec",
] as const

export type GitHubHelperOperation = (typeof GITHUB_HELPER_OPERATIONS)[number]

export const isGitHubHelperOperation = (
  value: string,
): value is GitHubHelperOperation =>
  (GITHUB_HELPER_OPERATIONS as ReadonlyArray<string>).includes(value)

export const isInternalGitHubHelperMode = (
  argv: ReadonlyArray<string> = process.argv,
): boolean => argv.includes(INTERNAL_GITHUB_HELPER_ARG)

/**
 * True when this process is a compiled standalone product binary rather than
 * `bun path/to/script.ts` (or similar source execution).
 *
 * Bun's own signal decides for the running process, because a compiled binary
 * can expose a script-like embedded path in `argv[1]`. File names are inspected
 * only for an explicitly described process or when Bun is unavailable.
 */
export const isStandaloneExecutable = (
  explicitExecPath?: string,
  explicitArgv?: ReadonlyArray<string>,
  standalone?: boolean,
): boolean => {
  if (standalone !== undefined) return standalone
  if (
    explicitExecPath === undefined &&
    explicitArgv === undefined &&
    typeof Bun !== "undefined"
  ) {
    return Bun.isStandaloneExecutable
  }

  const execPath = explicitExecPath ?? process.execPath
  const argv = explicitArgv ?? process.argv
  const base = execPath.split(/[/\\]/).pop() ?? ""
  if (
    base === "bun" ||
    base === "bun.exe" ||
    base === "node" ||
    base === "node.exe"
  ) {
    return false
  }
  const maybeScript = argv[1]
  if (
    maybeScript !== undefined &&
    /\.(m?[jt]sx?|cjs|mts|cts)$/i.test(maybeScript)
  ) {
    return false
  }
  return true
}

export type GitHubHelperChildSpawn = {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

/**
 * How Keymaxxer should spawn a GitHub helper child.
 * Compiled binaries: `execPath --ready-for-agent-internal-github-helper <op> …`.
 * Source: same Bun runtime + workspace bin script + encoded args.
 */
export const resolveGitHubHelperChildSpawn = (input: {
  readonly operation: GitHubHelperOperation
  readonly args: ReadonlyArray<string>
  readonly execPath?: string
  readonly argv?: ReadonlyArray<string>
  /** Overrides standalone detection. */
  readonly standalone?: boolean
  readonly sourceConditions?: ReadonlyArray<string>
}): GitHubHelperChildSpawn => {
  const execPath = input.execPath ?? process.execPath

  if (isStandaloneExecutable(input.execPath, input.argv, input.standalone)) {
    return {
      command: execPath,
      args: [INTERNAL_GITHUB_HELPER_ARG, input.operation, ...input.args],
    }
  }

  const conditions = input.sourceConditions ?? [
    "--conditions",
    "@ready-for-agent/source",
  ]

  return {
    command: execPath,
    args: [
      ...conditions,
      githubServiceBinScriptPath(`${input.operation}.ts`),
      ...input.args,
    ],
  }
}

/** Shell-safe command string for Keymaxxer `runWithSecrets`. */
export const formatGitHubHelperShellCommand = (
  spawn: GitHubHelperChildSpawn,
): string =>
  [spawn.command, ...spawn.args].map((part) => JSON.stringify(part)).join(" ")

type FullHelperOperation = Exclude<
  GitHubHelperOperation,
  "count-open-non-draft-pull-requests"
>

const programs: Record<
  FullHelperOperation,
  (args: ReadonlyArray<string>) => Effect.Effect<void, unknown, GitHubService>
> = {
  "list-ready-issues": listReadyIssuesProgram,
  "observe-specs": observeSpecsProgram,
  "publish-spec-follow-ups": publishSpecFollowUpsProgram,
  "read-spec-baseline": readSpecBaselineProgram,
  "read-spec-conversation": readSpecConversationProgram,
  "read-spec-reopen-event-id": readSpecReopenEventIdProgram,
  "list-ci-gate-catalog": listCiGateCatalogProgram,
  "observe-ci-gate": observeCiGateProgram,
  "get-authenticated-user-login": getAuthenticatedUserLoginProgram,
  "get-open-pr-number": getOpenPullRequestNumberProgram,
  "find-open-pr-number": findOpenPullRequestNumberProgram,
  "close-open-pull-requests-and-delete-branch":
    closeOpenPullRequestsAndDeleteBranchProgram,
  "create-draft-pull-request": createDraftPullRequestProgram,
  "update-open-draft-pull-request-copy": updateOpenDraftPullRequestCopyProgram,
  "get-pr-check-status": getPrCheckStatusProgram,
  "get-pr-status-check-diagnostics": getPrStatusCheckDiagnosticsProgram,
  "observe-automated-review-evidence": observeAutomatedReviewEvidenceProgram,
  "read-automated-review-feedback": readAutomatedReviewFeedbackProgram,
  "get-pr-lifecycle-status": getPrLifecycleStatusProgram,
  "mark-pr-ready-for-review": markPrReadyForReviewProgram,
  "merge-pull-request": mergePullRequestProgram,
  "rerun-workflow-run": rerunWorkflowRunProgram,
  "read-ci-repair-run": readCiRepairRunProgram,
  "rerun-failed-jobs": rerunFailedJobsProgram,
  "upload-user-attachment": uploadUserAttachmentProgram,
  "ensure-issue-completed-with-summary": ensureIssueCompletedWithSummaryProgram,
  "ensure-issue-comment": ensureIssueCommentProgram,
  "advance-todo-issue-to-in-progress": advanceTodoIssueToInProgressProgram,
  "close-passing-spec": closePassingSpecProgram,
}

/**
 * Product-binary / harness entry body for internal GitHub helper mode.
 * Operation name is the argv token after {@link INTERNAL_GITHUB_HELPER_ARG};
 * remaining tokens are base64url-encoded helper arguments.
 */
export const runGitHubHelperProcess = (
  argv: ReadonlyArray<string> = process.argv,
): void => {
  const flagIndex = argv.indexOf(INTERNAL_GITHUB_HELPER_ARG)
  if (flagIndex < 0) {
    process.stderr.write("Missing internal GitHub helper mode flag\n")
    process.exitCode = 1
    return
  }
  const operation = argv[flagIndex + 1]
  if (operation === undefined || !isGitHubHelperOperation(operation)) {
    process.stderr.write(
      `Unknown GitHub helper operation: ${operation ?? "(missing)"}\n`,
    )
    process.exitCode = 1
    return
  }
  const args = argv.slice(flagIndex + 2)
  // Count uses the lightweight CLI body (same GraphQL contract as source mode).
  // Note: this module still top-level-imports other helper programs for non-count
  // operations, so product-binary re-entry does not get the full cold-start win
  // that source-mode `count-open-non-draft-pull-requests.ts` does.
  if (operation === "count-open-non-draft-pull-requests") {
    void runCountOpenNonDraftPullRequestsProgram(args)
    return
  }
  runGitHubCli(programs[operation](args), {
    ciRepair:
      operation === "read-ci-repair-run" || operation === "rerun-failed-jobs",
  })
}
