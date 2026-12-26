import { Clock, Effect, FileSystem } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import {
  type ActiveAgentBackend,
  AgentBackend,
  agentBackendLabel,
} from "@ready-for-agent/agent-backend"
import {
  AZURE_DEVOPS_PAT_ENV_VAR,
  type AzureDevOpsService,
  azureDevOpsVaultAccount,
  splitAzureDevOpsProjectPath,
} from "@ready-for-agent/azure-devops-service"
import { DbService, type RepositoryRecord } from "@ready-for-agent/db-service"
import {
  associateNativePullRequestWithIssue,
  currentNativeForgeClosingReferenceRules,
  formatUserFacingError,
  logErrorAnnotations,
  resolveForgeIssuePresentation,
} from "@ready-for-agent/forge-contract"
import {
  type GitHubService,
  type GitHubThrottledError,
  isGitHubRequestError,
  isGitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  type GitLabService,
  resolveGlabHostToken,
} from "@ready-for-agent/gitlab-service"
import {
  KeymaxxerService,
  findGitHubToken,
  githubCredentialLabel,
} from "@ready-for-agent/keymaxxer-service"
import {
  publicationCopyOptions,
  workItemOriginPolicy,
} from "@ready-for-agent/lifecycle-model"
import {
  type AgentTurnForgeAuth,
  AgentTurnForgeCredentialMissingError,
  InvalidCapturedAgentBackendError,
  agentTurnForgeCredentialGuidance,
  forgeDisplayName,
  resolveAgentTurnForgeAuth,
} from "./agent-turn-forge-auth.js"
import { CurrentStepRun, HARNESS_WORK, withCapacity } from "./capacity-gate.js"
import { CheckoutExecution, runGitInWorktree } from "./checkout-execution.js"
import {
  CreatePrCredentialError,
  type CreatePrError,
  CreatePrInvalidWorktreeContextError,
  CreatePrLookupError,
  CreatePrOpenCodeError,
  CreatePrPostconditionError,
  CreatePrSessionContextMissingError,
  CreatePrWorktreeContextMissingError,
} from "./create-pr-errors.js"
import {
  forgePullRequestMutations,
  toForgeRepository,
} from "./forge-mutation.js"
import { forgeObservation } from "./forge-observation.js"
import { issueOperationsForge } from "./issue-source-execution.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import {
  githubPullRequestUrl,
  notifyLinearPullRequest,
} from "./linear-milestones.js"
import {
  type PublicationCopy,
  buildCreatePrFallbackPromptWithCopy,
  buildRemotePushRepairPrompt,
  normalizePublicationCopy,
  publicationCopyFromCommitMessage,
} from "./publication-copy.js"
import { isRejectedByGitHub } from "./remote-pr-repair.js"
import { repairFallback } from "./repair-fallback.js"
import { SANITIZED_REPOSITORY_SHELL_PREFIX } from "./repository-process-environment.js"
import {
  DEFAULT_LIFECYCLE_MAX_DURATIONS,
  type LifecycleStepCompletion,
} from "./types.js"
import { workItemBranchName } from "./worktree-names.js"

const DIAGNOSTIC_CHAR_LIMIT = 4_000
const NATIVE_PUSH_TIMEOUT_MS = 60_000

export type CreatePrResult = {
  readonly pullRequestNumber: number
  readonly completion: LifecycleStepCompletion
  /** Canonical copy used for this Create PR (may be HEAD-seeded). */
  readonly publicationTitle: string
  readonly publicationBody: string
}

const toCreatePrResult = (
  pullRequestNumber: number,
  completion: LifecycleStepCompletion,
  copy: PublicationCopy,
): CreatePrResult => ({
  pullRequestNumber,
  completion,
  publicationTitle: copy.title,
  publicationBody: copy.body,
})

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`

const resolveWorktreePath = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = context.worktreePath
    if (worktreePath === null || worktreePath.trim() === "") {
      return yield* new CreatePrWorktreeContextMissingError({
        workItemId: context.workItemId,
        message:
          "Create PR requires a worktree path persisted by Create Worktree",
      })
    }

    const fs = yield* FileSystem.FileSystem
    const exists = yield* fs.exists(worktreePath)
    if (!exists) {
      return yield* new CreatePrInvalidWorktreeContextError({
        workItemId: context.workItemId,
        worktreePath,
        message: `Worktree path does not exist: ${worktreePath}`,
      })
    }

    const stat = yield* fs.stat(worktreePath)
    if (stat.type !== "Directory") {
      return yield* new CreatePrInvalidWorktreeContextError({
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
      new CreatePrSessionContextMissingError({
        workItemId: context.workItemId,
        message:
          "Create PR agent fallback requires a Session ID persisted by a successful Implement Step Run",
      }),
    )
  }
  return Effect.succeed(sessionId)
}

const boundDiagnostics = (text: string): string => {
  const trimmed = text.trim()
  if (trimmed.length <= DIAGNOSTIC_CHAR_LIMIT) {
    return trimmed === "" ? "(no output)" : trimmed
  }
  return `${trimmed.slice(0, DIAGNOSTIC_CHAR_LIMIT)}\n…(truncated)`
}

const errorMessage = (cause: unknown): string =>
  formatUserFacingError(cause, "Unknown error")

/**
 * @deprecated Prefer Work Item publicationTitle/Body. Kept for test fixtures that
 * still assert the pre-#546 Issue-title template shape.
 */
export const buildDeterministicPullRequestTitle = (input: {
  readonly issueNumber: number
  readonly issueTitle: string | null
}): string => {
  if (input.issueTitle === null || input.issueTitle.trim() === "") {
    return `Implement #${input.issueNumber}`
  }
  return input.issueTitle.trim()
}

/**
 * @deprecated Prefer Work Item publicationTitle/Body. Kept for test fixtures that
 * still assert the pre-#546 generic body shape.
 */
export const buildDeterministicPullRequestBody = (
  issueNumber: number,
): string =>
  [
    currentNativeForgeClosingReferenceRules.genericPlaceholderBody(issueNumber),
    "",
    currentNativeForgeClosingReferenceRules.formatLine(issueNumber),
  ].join("\n")

/**
 * Soft lookup of an open PR/MR (null when none). Transport/API failures
 * surface as CreatePrLookupError so callers can choose hard-fail vs soft-null.
 */
const findExistingOpenPr = (
  context: LifecycleStepContext,
  repository: RepositoryRecord,
  branch: string,
) =>
  Effect.gen(function* () {
    const observations = yield* forgeObservation(repository)
    const lookupKind =
      repository.forge === "gitlab" ? "merge request" : "pull request"
    return yield* observations
      .findOpenPullRequestNumber(repository, branch)
      .pipe(
        Effect.mapError((cause) =>
          isGitHubThrottledError(cause)
            ? cause
            : new CreatePrLookupError({
                repositoryId: context.repositoryId,
                message: `Failed to look up an open ${lookupKind} for ${repository.projectPath}:${branch}`,
                cause,
              }),
        ),
      )
  })

/**
 * Soft lookup: transport/API failures become null so callers can fall through
 * to create-number acceptance or agent repair without aborting the step.
 * Failures are still logged with the cause chain so "lookup broke" is not
 * silent and indistinguishable from a genuine empty result.
 */
const softFindExistingOpenPr = (
  context: LifecycleStepContext,
  repository: RepositoryRecord,
  branch: string,
) =>
  findExistingOpenPr(context, repository, branch).pipe(
    Effect.catch((error) =>
      isGitHubThrottledError(error)
        ? Effect.fail(error)
        : Effect.logWarning(
            "Soft open-PR lookup failed; treating as not found",
            {
              step: "create_pr",
              repositoryId: context.repositoryId,
              projectPath: repository.projectPath,
              branch,
              ...logErrorAnnotations(error),
            },
          ).pipe(Effect.as(null)),
    ),
  )

const resolveRequiredOpenPr = (
  context: LifecycleStepContext,
  repository: RepositoryRecord,
  branch: string,
) =>
  Effect.gen(function* () {
    const observations = yield* forgeObservation(repository)
    const lookupKind =
      repository.forge === "gitlab" ? "merge request" : "pull request"
    return yield* observations
      .getOpenPullRequestNumber(repository, branch)
      .pipe(
        Effect.mapError((cause) =>
          isGitHubThrottledError(cause)
            ? cause
            : new CreatePrLookupError({
                repositoryId: context.repositoryId,
                message: `Failed to resolve the open ${lookupKind} for ${repository.projectPath}:${branch}`,
                cause,
              }),
        ),
      )
  })

/** Keymaxxer vault account for native push, per Forge. */
const nativePushVaultAccount = (repository: RepositoryRecord): string => {
  switch (repository.forge) {
    case "gitlab":
      return `${repository.forgeHost}/${repository.projectPath}`
    case "azure-devops":
      return azureDevOpsVaultAccount(repository)
    case "github":
      return repository.projectPath
    default: {
      const _exhaustive: never = repository.forge
      return _exhaustive
    }
  }
}

/** GitHub fails closed; GitLab and Azure DevOps retain ambient fallback. */
const resolveNativePushTokenName = (repository: RepositoryRecord) =>
  Effect.gen(function* () {
    const keymaxxer = yield* KeymaxxerService
    if (keymaxxer.enabled === false) {
      return null
    }
    if (repository.forge === "github") {
      const name = yield* findGitHubToken(
        keymaxxer,
        repository.projectPath,
      ).pipe(
        Effect.mapError(
          (error) =>
            new CreatePrCredentialError({
              repositoryId: repository.id,
              message: error.message,
            }),
        ),
      )
      if (name === null)
        return yield* new CreatePrCredentialError({
          repositoryId: repository.id,
          message: `Missing Keymaxxer secret ${githubCredentialLabel(repository.projectPath)}.`,
        })
      return name
    }
    return yield* keymaxxer
      .findSecret({
        provider: repository.forge,
        account: nativePushVaultAccount(repository),
      })
      .pipe(
        Effect.catchTag("KeymaxxerError", (cause) =>
          Effect.logWarning(
            "Keymaxxer lookup failed for native push; falling back to ambient credential",
            {
              step: "create_pr",
              repositoryId: repository.id,
              projectPath: repository.projectPath,
              forge: repository.forge,
              ...logErrorAnnotations(cause),
            },
          ).pipe(Effect.as(null)),
        ),
      )
  })

const gitlabHttpsRemoteUrl = (repository: RepositoryRecord): string =>
  `https://${repository.forgeHost}/${repository.projectPath}.git`

/**
 * Azure DevOps clone URL: `https://<forge-host>/<org>/<project>/_git/<repo>`.
 * The repo segment is the Git repository's own name, which is usually but
 * not always the project name — see `splitAzureDevOpsProjectPath` doc.
 */
const azureDevOpsHttpsRemoteUrl = (repository: RepositoryRecord): string => {
  const identity = splitAzureDevOpsProjectPath(repository.projectPath)
  if (identity === null) {
    return `https://${repository.forgeHost}/${repository.projectPath}/_git/${repository.projectPath}`
  }
  const repositoryName = identity.repository ?? identity.project
  return `https://${repository.forgeHost}/${identity.organization}/${identity.project}/_git/${repositoryName}`
}

/**
 * Resolve ambient GitLab token for HTTPS push (Keymaxxer path unavailable).
 * Prefers GITLAB_TOKEN, then host-authenticated glab via shared helper.
 */
const resolveAmbientGitLabToken = (forgeHost: string) =>
  Effect.gen(function* () {
    const fromEnv = process.env.GITLAB_TOKEN?.trim()
    if (fromEnv !== undefined && fromEnv !== "") {
      return fromEnv
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* resolveGlabHostToken({ forgeHost, spawner })
  })

/**
 * Resolve ambient Azure DevOps PAT for HTTPS push (Keymaxxer path
 * unavailable). There is no `az`-CLI shellout convention in this codebase to
 * fall back to (unlike GitLab's `glab`), so the ambient env var is the only
 * source.
 */
const resolveAmbientAzureDevOpsToken = (): string | null => {
  const fromEnv = process.env[AZURE_DEVOPS_PAT_ENV_VAR]?.trim()
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : null
}

/**
 * Push to the Azure DevOps clone URL with PAT auth. Basic auth with an empty
 * username (matches the REST client convention in
 * `azure-devops-service-live.ts`). Leaves the operator's SSH origin
 * untouched (never git remote set-url).
 */
const attemptAzureDevOpsHttpsPush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
  tokenName: string | null,
) =>
  Effect.gen(function* () {
    const remoteUrl = azureDevOpsHttpsRemoteUrl(repository)
    const host = repository.forgeHost
    const refspec = `${branch}:${branch}`

    if (tokenName !== null) {
      const keymaxxer = yield* KeymaxxerService
      // Empty-username Basic auth: expand the vault secret inside the
      // Keymaxxer child, then base64. Real assignment + `&&` — not a
      // simple-command prefix assignment (same gotcha documented for the
      // GitHub and GitLab push paths).
      const command = [
        `BASIC="$(printf ':%s' "$${tokenName}" | (base64 -w0 2>/dev/null || base64 | tr -d '\\n'))"`,
        "&&",
        "git",
        "-C",
        shellQuote(worktreePath),
        "-c",
        `"http.https://${host}/.extraheader=Authorization: Basic $BASIC"`,
        "push",
        shellQuote(remoteUrl),
        shellQuote(refspec),
      ].join(" ")

      const result = yield* (yield* CheckoutExecution)
        .runWithSecrets(keymaxxer, {
          command,
          cwd: worktreePath,
          secrets: [tokenName],
          timeoutMs: NATIVE_PUSH_TIMEOUT_MS,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.succeed({
              exitCode: 1,
              stdout: "",
              stderr: `Keymaxxer runWithSecrets failed: ${errorMessage(cause)}`,
            }),
          ),
        )

      if (result.exitCode !== 0) {
        const output = [result.stdout, result.stderr]
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .join("\n")
        return {
          ok: false as const,
          diagnostics: boundDiagnostics(
            `credentialed Azure DevOps HTTPS push failed (exit ${result.exitCode})\n${output}`,
          ),
        }
      }
      return { ok: true as const }
    }

    const ambientToken = resolveAmbientAzureDevOpsToken()
    if (ambientToken === null) {
      return {
        ok: false as const,
        diagnostics: boundDiagnostics(
          `No ambient Azure DevOps token available for HTTPS push to ${remoteUrl} (set ${AZURE_DEVOPS_PAT_ENV_VAR})`,
        ),
      }
    }

    const basic = Buffer.from(`:${ambientToken}`, "utf8").toString("base64")
    const push = yield* runGitInWorktree(worktreePath, [
      "-c",
      `http.https://${host}/.extraheader=Authorization: Basic ${basic}`,
      "push",
      remoteUrl,
      refspec,
    ])
    if (push.exitCode !== 0) {
      return {
        ok: false as const,
        diagnostics: boundDiagnostics(
          `Azure DevOps HTTPS push failed (exit ${push.exitCode})\n${push.output}`,
        ),
      }
    }
    return { ok: true as const }
  })

// Return fixed descriptions only: Git or a hook can echo credential values.
const pushFailureReason = (stderr: string) => {
  if (/non-fast-forward|\[rejected\].*fetch first/i.test(stderr))
    return "The remote branch has newer commits."
  if (/hook declined|pre-push hook|hook failed/i.test(stderr))
    return "A Git hook blocked the push."
  if (
    /could not resolve host|failed to connect|connection timed out|connection reset/i.test(
      stderr,
    )
  )
    return "Git could not reach the remote."
  return "Git did not report a recognized cause."
}

/**
 * Push the Work Item branch via the harness credential path when a vault
 * secret is available (Keymaxxer runWithSecrets + HTTPS Authorization header).
 * Ambient GitHub uses plain git push to origin. Ambient GitLab and Azure
 * DevOps push over HTTPS to the Forge Host with token auth and never modify
 * origin.
 */
const attemptNativePush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
  tokenName: string | null,
) =>
  Effect.gen(function* () {
    switch (repository.forge) {
      case "gitlab":
        return yield* attemptGitLabHttpsPush(
          worktreePath,
          branch,
          repository,
          tokenName,
        )
      case "azure-devops":
        return yield* attemptAzureDevOpsHttpsPush(
          worktreePath,
          branch,
          repository,
          tokenName,
        )
      case "github":
        break
      default: {
        const _exhaustive: never = repository.forge
        return _exhaustive
      }
    }

    if (tokenName === null) {
      const push = yield* runGitInWorktree(worktreePath, [
        "push",
        "-u",
        "origin",
        branch,
      ])
      if (push.exitCode !== 0) {
        return {
          ok: false as const,
          diagnostics: boundDiagnostics(
            `git push failed (exit ${push.exitCode})\n${push.output}`,
          ),
        }
      }
      return { ok: true as const }
    }

    const keymaxxer = yield* KeymaxxerService
    // Push to the authenticated HTTPS endpoint without replacing branch
    // tracking with a literal URL or inheriting an SSH push URL from origin.
    const pushUrl = `https://${repository.forgeHost}/${repository.projectPath}.git`
    // Git over HTTPS needs Basic auth: GitHub's Git endpoint rejects Bearer.
    // Encode inside the Keymaxxer child (printf is a bash builtin) and hand Git
    // the header by variable name, so neither the token nor its encoding is ever
    // a process argument. `$${tokenName}` expands from the injected env; bash
    // does not apply prefix assignments to later words of the same command.
    // Also export GH_TOKEN/GITHUB_TOKEN for any helper that reads them.
    const command = [
      "GIT_TERMINAL_PROMPT=0",
      "GIT_ASKPASS=false",
      `GH_TOKEN="$${tokenName}"`,
      `GITHUB_TOKEN="$${tokenName}"`,
      `RFA_GIT_AUTHORIZATION="Authorization: Basic $(printf 'x-access-token:%s' "$${tokenName}" | base64 | tr -d '\\n')"`,
      SANITIZED_REPOSITORY_SHELL_PREFIX,
      "git",
      "-C",
      shellQuote(worktreePath),
      // Shut out the operator's own credentials: helpers, URL rewrites (often to
      // SSH) and headers. Only a reset as specific as the push URL clears a
      // host-scoped header.
      "-c",
      "credential.helper=",
      "-c",
      shellQuote(`url.${pushUrl}.pushInsteadOf=${pushUrl}`),
      "-c",
      shellQuote(`http.${pushUrl}.extraheader=`),
      shellQuote(
        `--config-env=http.${pushUrl}.extraheader=RFA_GIT_AUTHORIZATION`,
      ),
      "push",
      shellQuote(pushUrl),
      shellQuote(branch),
    ].join(" ")

    const result = yield* (yield* CheckoutExecution)
      .runWithSecrets(keymaxxer, {
        command,
        cwd: worktreePath,
        secrets: [tokenName],
        timeoutMs: NATIVE_PUSH_TIMEOUT_MS,
      })
      .pipe(
        Effect.mapError(
          () =>
            new CreatePrCredentialError({
              repositoryId: repository.id,
              message: `Keymaxxer could not run git push with ${githubCredentialLabel(repository.projectPath)}.`,
            }),
        ),
      )

    if (result.exitCode !== 0) {
      // Git and hooks may echo the authorization header. Never forward their output.
      if (isRejectedByGitHub(result.stderr))
        return yield* new CreatePrCredentialError({
          repositoryId: repository.id,
          message: `GitHub rejected the push using ${githubCredentialLabel(repository.projectPath)}.`,
        })
      return {
        ok: false as const,
        diagnostics: `Credentialed git push failed (exit ${result.exitCode}) for ${repository.projectPath}. ${pushFailureReason(result.stderr)}`,
      }
    }
    return { ok: true as const }
  })

/**
 * Push to https://<forge-host>/<project-path>.git with token auth. Leaves the
 * operator's SSH origin untouched (never git remote set-url).
 */
const attemptGitLabHttpsPush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
  tokenName: string | null,
) =>
  Effect.gen(function* () {
    const remoteUrl = gitlabHttpsRemoteUrl(repository)
    const host = repository.forgeHost
    const refspec = `${branch}:${branch}`

    if (tokenName !== null) {
      const keymaxxer = yield* KeymaxxerService
      // Basic auth: username oauth2, password = token (GitLab HTTPS git).
      // Expand the vault secret inside the Keymaxxer child, then base64.
      // Use a real assignment + `&&` — not a simple-command prefix assignment
      // (`BASIC=… git … $BASIC`), which bash does not apply to later-word
      // expansion (same gotcha documented for the GitHub push path above).
      const command = [
        `BASIC="$(printf 'oauth2:%s' "$${tokenName}" | (base64 -w0 2>/dev/null || base64 | tr -d '\\n'))"`,
        "&&",
        SANITIZED_REPOSITORY_SHELL_PREFIX,
        "git",
        "-C",
        shellQuote(worktreePath),
        "-c",
        `"http.https://${host}/.extraheader=Authorization: Basic $BASIC"`,
        "push",
        shellQuote(remoteUrl),
        shellQuote(refspec),
      ].join(" ")

      const result = yield* (yield* CheckoutExecution)
        .runWithSecrets(keymaxxer, {
          command,
          cwd: worktreePath,
          secrets: [tokenName],
          timeoutMs: NATIVE_PUSH_TIMEOUT_MS,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.succeed({
              exitCode: 1,
              stdout: "",
              stderr: `Keymaxxer runWithSecrets failed: ${errorMessage(cause)}`,
            }),
          ),
        )

      if (result.exitCode !== 0) {
        const output = [result.stdout, result.stderr]
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .join("\n")
        return {
          ok: false as const,
          diagnostics: boundDiagnostics(
            `credentialed GitLab HTTPS push failed (exit ${result.exitCode})\n${output}`,
          ),
        }
      }
      return { ok: true as const }
    }

    const ambientToken = yield* resolveAmbientGitLabToken(host)
    if (ambientToken === null) {
      return {
        ok: false as const,
        diagnostics: boundDiagnostics(
          `No ambient GitLab token available for HTTPS push to ${remoteUrl} (set GITLAB_TOKEN or authenticate glab for ${host})`,
        ),
      }
    }

    const basic = Buffer.from(`oauth2:${ambientToken}`, "utf8").toString(
      "base64",
    )
    const push = yield* runGitInWorktree(worktreePath, [
      "-c",
      `http.https://${host}/.extraheader=Authorization: Basic ${basic}`,
      "push",
      remoteUrl,
      refspec,
    ])
    if (push.exitCode !== 0) {
      return {
        ok: false as const,
        diagnostics: boundDiagnostics(
          `GitLab HTTPS push failed (exit ${push.exitCode})\n${push.output}`,
        ),
      }
    }
    return { ok: true as const }
  })

const attemptNativeCreateDraft = (
  repository: RepositoryRecord,
  branch: string,
  copy: PublicationCopy,
) =>
  Effect.gen(function* () {
    const mutations = yield* forgePullRequestMutations(repository)
    return yield* mutations
      .createDraftPullRequest(toForgeRepository(repository), {
        headRefName: branch,
        title: copy.title,
        body: copy.body,
      })
      .pipe(
        Effect.map((pullRequestNumber) => ({
          ok: true as const,
          pullRequestNumber,
        })),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            if (isGitHubThrottledError(cause)) return yield* cause
            if (
              isGitHubRequestError(cause) &&
              cause.credentialProjectPath !== undefined
            )
              return yield* new CreatePrCredentialError({
                repositoryId: repository.id,
                message: cause.message,
              })
            return {
              ok: false as const,
              diagnostics: boundDiagnostics(
                `createDraftPullRequest failed: ${errorMessage(cause)}`,
              ),
            }
          }),
        ),
      )
  })

/**
 * Soft-persist publication copy when Create PR seeds from HEAD (in-flight
 * upgrade). Soft-fails on SQL/update errors; unit tests either provide SqlClient
 * or skip the seed path (pre-set publication fields).
 */
const softPersistPublicationCopy = (
  workItemId: string,
  copy: PublicationCopy,
): Effect.Effect<void, never, SqlClient.SqlClient | DbService> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const db = yield* DbService
    const now = yield* Clock.currentTimeMillis
    yield* sql.unsafe(
      `UPDATE work_item
       SET publication_title = ?,
           publication_body = ?,
           updated_at = ?
       WHERE id = ?`,
      [copy.title, copy.body, now, workItemId],
    )
    const current = yield* CurrentStepRun
    if (current !== null) {
      yield* db.notifyWorkItemsChanged(current.repositoryId)
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        "Failed to persist publication copy mid-Create PR seed",
        { error, workItemId },
      ),
    ),
    Effect.asVoid,
  )

const draftCopyKind = (
  forge: RepositoryRecord["forge"],
): { readonly draft: string; readonly reuse: string } =>
  forge === "gitlab"
    ? { draft: "draft MR", reuse: "open MR" }
    : { draft: "draft PR", reuse: "open PR" }

const softReconcileDraftCopy = (
  repository: RepositoryRecord,
  branch: string,
  copy: PublicationCopy,
  pullRequestNumber: number,
) =>
  Effect.gen(function* () {
    const mutations = yield* forgePullRequestMutations(repository)
    const kind = draftCopyKind(repository.forge)
    yield* mutations
      .updateOpenDraftPullRequestCopy(toForgeRepository(repository), branch, {
        title: copy.title,
        body: copy.body,
      })
      .pipe(
        Effect.catch((cause) =>
          isGitHubThrottledError(cause)
            ? Effect.fail(cause)
            : Effect.logWarning(
                `Failed to reconcile ${kind.draft} title/body to canonical publication copy; reusing ${kind.reuse}`,
                {
                  pullRequestNumber,
                  cause,
                },
              ).pipe(Effect.as(pullRequestNumber)),
        ),
      )
  })

const resolvePublicationCopyForCreatePr = (
  context: LifecycleStepContext,
  worktreePath: string,
) =>
  Effect.gen(function* () {
    const title = context.publicationTitle?.trim() ?? ""
    const body = context.publicationBody?.trim() ?? ""
    const ciRepair = publicationCopyOptions(context.origin)
    if (title !== "" && body !== "") {
      const normalized = normalizePublicationCopy(
        { title, body },
        context.issueNumber ?? 0,
        context.issueSource,
        ciRepair,
      )
      if (normalized !== null) {
        return normalized
      }
      return { title, body } satisfies PublicationCopy
    }

    // In-flight compatibility: seed from the Work Item commit when fields are absent.
    const head = yield* runGitInWorktree(worktreePath, [
      "log",
      "-1",
      "--pretty=%B",
    ])
    if (head.exitCode === 0) {
      const seeded = publicationCopyFromCommitMessage(
        head.stdout,
        context.issueNumber ?? 0,
        context.issueSource,
        ciRepair,
      )
      if (seeded !== null) {
        yield* softPersistPublicationCopy(context.workItemId, seeded)
        return seeded
      }
    }

    return yield* new CreatePrPostconditionError({
      repositoryId: context.repositoryId,
      message:
        "Create PR requires canonical publication copy from Commit (publication_title/body). None was persisted and the head commit message could not be seeded.",
    })
  })

const resolveRepositoryRecord = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const db = yield* DbService
    const repositories = yield* db.listRepositories.pipe(
      Effect.mapError(
        (cause) =>
          new CreatePrCredentialError({
            repositoryId: context.repositoryId,
            message: "Failed to resolve the Work Item repository",
            cause,
          }),
      ),
    )
    const repository = repositories.find(
      ({ id }) => id === context.repositoryId,
    )
    if (repository === undefined) {
      return yield* new CreatePrCredentialError({
        repositoryId: context.repositoryId,
        message: `Repository ${context.repositoryId} was not found`,
      })
    }
    return repository
  })

/**
 * Independent lookup used as both the post-native soft-verify (an
 * indeterminate create must not duplicate, and a successful create is
 * confirmed rather than trusted) and the pre-fallback re-lookup. Reconciles
 * draft copy when a PR/MR identity is found.
 */
const recheckOpenPr = (
  context: LifecycleStepContext,
  repository: RepositoryRecord,
  branch: string,
  copy: PublicationCopy,
  fallbackToClaimed: number | null,
) =>
  Effect.gen(function* () {
    const found = yield* softFindExistingOpenPr(context, repository, branch)
    const pullRequestNumber = found ?? fallbackToClaimed
    if (pullRequestNumber !== null) {
      yield* softReconcileDraftCopy(repository, branch, copy, pullRequestNumber)
    }
    return pullRequestNumber
  })

/** Stop when the failure is not in the remote checkout, where the agent works. */
const rejectUnrepairableRemotely = (
  context: LifecycleStepContext,
  failure: {
    readonly during: "push" | "create"
    readonly diagnostics: string
  } | null,
) => {
  if (failure?.during === "push" && !isRejectedByGitHub(failure.diagnostics))
    return Effect.void
  return Effect.fail(
    new CreatePrPostconditionError({
      repositoryId: context.repositoryId,
      message:
        failure?.during === "push"
          ? "GitHub rejected the push from the MicroVM. Check the repository token's expiry and its Contents and Workflows access. The commit is still in the remote checkout."
          : `Could not open the pull request from the Harness host. ${failure?.diagnostics ?? "GitHub did not report one for the pushed branch."}`,
      diagnostics: failure?.diagnostics,
    }),
  )
}

/**
 * Production Create PR Lifecycle Step.
 * Looks up an existing open PR/MR for the exact Work Item branch (reconciling
 * draft title/body to canonical copy), otherwise pushes (harness credential
 * path) and creates a draft through the harness-owned Forge service with the
 * same publication copy as Commit. Continues the Implement Session only when
 * the native path does not establish the postcondition, via Repair Fallback.
 * Success requires resolving the open PR/MR identity for persistence.
 */
export const createPr = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const worktreePath = yield* resolveWorktreePath(context)
    const repository = yield* resolveRepositoryRecord(context)
    const presentation = resolveForgeIssuePresentation({
      forge: repository.forge,
      forgeHost: repository.forgeHost,
      projectPath: repository.projectPath,
      issueNumber: context.issueNumber ?? 0,
    })
    const branch = workItemBranchName({
      projectPath: repository.projectPath,
      issueNumber: context.issueNumber ?? 0,
      workItemId: context.workItemId,
      origin: context.origin,
    })
    const copy = yield* resolvePublicationCopyForCreatePr(context, worktreePath)

    // Native create claims a number on success; the independent re-check
    // trusts that claim only when its own lookup cannot yet see the PR.
    let claimedPullRequestNumber: number | null = null
    let nativeFailure: {
      readonly during: "push" | "create"
      readonly diagnostics: string
    } | null = null

    const pushAndCreateDraft = Effect.gen(function* () {
      nativeFailure = null
      // The MicroVM holds its own Git credential, so a remote push needs none
      // from this host.
      const pushTokenName = context.remote
        ? null
        : yield* resolveNativePushTokenName(repository)
      const push = yield* withCapacity(
        HARNESS_WORK,
        attemptNativePush(worktreePath, branch, repository, pushTokenName),
      )
      if (!push.ok) {
        nativeFailure = { during: "push", diagnostics: push.diagnostics }
        return { ok: false, diagnostics: push.diagnostics } as const
      }

      const created = yield* attemptNativeCreateDraft(repository, branch, copy)
      if (!created.ok) {
        nativeFailure = { during: "create", diagnostics: created.diagnostics }
        return { ok: false, diagnostics: created.diagnostics } as const
      }

      claimedPullRequestNumber = created.pullRequestNumber
      return { ok: true } as const
    })

    const outcome = yield* repairFallback<
      number,
      { readonly auth: AgentTurnForgeAuth | null; readonly sessionId: string },
      CreatePrError | GitHubThrottledError | PlatformError,
      | AzureDevOpsService
      | GitHubService
      | GitLabService
      | KeymaxxerService
      | ChildProcessSpawner.ChildProcessSpawner
      | DbService
      | SqlClient.SqlClient
      | AgentBackend
      | ActiveAgentBackend
    >({
      // Reuse an existing exact-branch open PR/MR (also covers Retry / indeterminate).
      // Hard-fail only on lookup: without a reliable answer we must not create a
      // duplicate. Draft title/body reconcile is best-effort and must not fail
      // the step when an open PR already exists.
      checkAlreadySatisfied: Effect.gen(function* () {
        const existing = yield* findExistingOpenPr(context, repository, branch)
        if (existing !== null) {
          yield* softReconcileDraftCopy(repository, branch, copy, existing)
        }
        return existing
      }),
      attemptNative: pushAndCreateDraft,
      // Soft re-lookup before agent fallback so an indeterminate create does not
      // duplicate, and so lookup transport errors still allow one repair turn.
      // Also the soft-verify for a successful create: an independent lookup,
      // not the native call's own report, falling back to the claimed number
      // only when that lookup itself cannot see the PR yet.
      checkAfterNative: () =>
        recheckOpenPr(
          context,
          repository,
          branch,
          copy,
          claimedPullRequestNumber,
        ),
      buildDiagnosticsAfterNative: (native) =>
        Effect.succeed(
          boundDiagnostics(
            native.ok
              ? "Native Create PR did not establish an open pull request for the Work Item branch"
              : native.diagnostics,
          ),
        ),
      prepareAgentFallback: Effect.gen(function* () {
        if (context.remote) {
          // A remote agent has no GitHub access: it can only repair the push.
          yield* rejectUnrepairableRemotely(context, nativeFailure)
          return { auth: null, sessionId: yield* resolveSessionId(context) }
        }
        const auth = yield* resolveAgentTurnForgeAuth(repository).pipe(
          Effect.mapError((cause) => {
            if (
              cause instanceof AgentTurnForgeCredentialMissingError ||
              cause instanceof InvalidCapturedAgentBackendError
            ) {
              return new CreatePrCredentialError({
                repositoryId: context.repositoryId,
                message: cause.message,
              })
            }
            return new CreatePrCredentialError({
              repositoryId: context.repositoryId,
              message: `Failed to resolve the repository ${forgeDisplayName(repository.forge)} credential`,
              cause,
            })
          }),
        )
        const sessionId = yield* resolveSessionId(context)
        return { auth, sessionId }
      }),
      askAgentToFinish: (diagnostics, prepared) =>
        Effect.gen(function* () {
          const timeout =
            context.maxDuration ?? DEFAULT_LIFECYCLE_MAX_DURATIONS.create_pr
          const agentBackend = yield* AgentBackend
          yield* agentBackend
            .continueTurn({
              sessionId: prepared.sessionId,
              prompt:
                prepared.auth === null
                  ? buildRemotePushRepairPrompt({ branch, diagnostics })
                  : buildCreatePrFallbackPromptWithCopy({
                      issueNumber: context.issueNumber ?? 0,
                      branch,
                      title: copy.title,
                      body: copy.body,
                      credentialGuidance: agentTurnForgeCredentialGuidance(
                        repository,
                        prepared.auth,
                        presentation.nativeCreateAccessScope,
                      ),
                      diagnostics,
                    }),
              cwd: worktreePath,
              model: context.model,
              thinkingLevel: context.thinkingLevel,
              timeout,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new CreatePrOpenCodeError({
                    message: `${agentBackendLabel(context.agentBackend)} failed to create a pull request`,
                    worktreePath,
                    sessionId: prepared.sessionId,
                    cause,
                  }),
              ),
            )
        }),
      // After fallback, soft-lookup first so a successful create with a flaky
      // required lookup still succeeds; then require the open PR identity.
      checkAfterFallback: Effect.gen(function* () {
        if (context.remote) {
          // The agent only repaired the push. Create a pull request once
          // GitHub confirms there is none yet.
          const existing = yield* findExistingOpenPr(
            context,
            repository,
            branch,
          )
          if (existing === null) yield* pushAndCreateDraft
          return yield* recheckOpenPr(
            context,
            repository,
            branch,
            copy,
            existing ?? claimedPullRequestNumber,
          )
        }
        const afterFallback = yield* softFindExistingOpenPr(
          context,
          repository,
          branch,
        )
        if (afterFallback !== null) {
          yield* softReconcileDraftCopy(repository, branch, copy, afterFallback)
          return afterFallback
        }

        const required = yield* Effect.result(
          resolveRequiredOpenPr(context, repository, branch),
        )
        if (required._tag === "Success") {
          yield* softReconcileDraftCopy(
            repository,
            branch,
            copy,
            required.success,
          )
          return required.success
        }

        if (isGitHubThrottledError(required.failure)) {
          return yield* required.failure
        }

        return null
      }),
      buildDiagnosticsAfterFallback: (diagnosticsAfterNative) =>
        Effect.sync(() => nativeFailure?.diagnostics ?? diagnosticsAfterNative),
      onPersistentFailure: (diagnostics) =>
        new CreatePrPostconditionError({
          repositoryId: context.repositoryId,
          message: `No open pull request found for ${repository.projectPath}:${branch} after native attempt and agent fallback`,
          diagnostics,
        }),
    })

    const mutations = yield* forgePullRequestMutations(repository)
    const issueForge = issueOperationsForge(
      context.issueSource,
      repository.forge,
    )
    if (
      issueForge === "azure-devops" &&
      workItemOriginPolicy(context.origin).associatesPullRequestWithIssue
    ) {
      yield* associateNativePullRequestWithIssue({
        mutations,
        repository: toForgeRepository(repository),
        pullRequestNumber: outcome.value,
        issueNumber: context.issueNumber ?? 0,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new CreatePrPostconditionError({
              repositoryId: context.repositoryId,
              message: `Failed to associate Azure Boards Issue #${context.issueNumber ?? 0} with pull request ${outcome.value}`,
              diagnostics: boundDiagnostics(errorMessage(cause)),
            }),
        ),
      )
    }

    if (repository.forge === "github") {
      yield* notifyLinearPullRequest({
        issueSource: context.issueSource,
        workItemId: context.workItemId,
        pullRequestUrl: githubPullRequestUrl({
          forgeHost: repository.forgeHost,
          projectPath: repository.projectPath,
          pullRequestNumber: outcome.value,
        }),
      })
    }

    return toCreatePrResult(outcome.value, outcome.completion, copy)
  })
