import { Clock, Effect, FileSystem } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import { AgentBackend, agentBackendLabel } from "@ready-for-agent/agent-backend"
import {
  AZURE_DEVOPS_PAT_ENV_VAR,
  type AzureDevOpsService,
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
  isGitHubAuthenticationError,
  isGitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  type GitLabService,
  resolveGlabHostToken,
} from "@ready-for-agent/gitlab-service"
import {
  publicationCopyOptions,
  workItemOriginPolicy,
} from "@ready-for-agent/lifecycle-model"
import { agentTurnForgeCredentialGuidance } from "./agent-turn-forge-auth.js"
import { CurrentStepRun, HARNESS_WORK, withCapacity } from "./capacity-gate.js"
import { runGitInWorktree } from "./checkout-execution.js"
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
  type ForgeGitAccess,
  forgeGitAuthorization,
  githubRejectionRemedy,
  originGitAccess,
} from "./forge-git-access.js"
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
import { repairFallback } from "./repair-fallback.js"
import {
  DEFAULT_LIFECYCLE_MAX_DURATIONS,
  type LifecycleStepCompletion,
} from "./types.js"
import { workItemBranchName } from "./worktree-names.js"

const DIAGNOSTIC_CHAR_LIMIT = 4_000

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
 * Resolve the operator's GitLab token for HTTPS push.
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
 * Resolve the operator's Azure DevOps PAT for HTTPS push. There is no `az`-CLI
 * shellout convention in this codebase to fall back to (unlike GitLab's
 * `glab`), so the environment variable is the only source.
 */
const resolveAmbientAzureDevOpsToken = (): string | null => {
  const fromEnv = process.env[AZURE_DEVOPS_PAT_ENV_VAR]?.trim()
  return fromEnv !== undefined && fromEnv !== "" ? fromEnv : null
}

/**
 * Push to a Forge's clone URL with token auth, leaving the operator's SSH
 * origin untouched (never git remote set-url).
 */
const pushToCloneUrl = (
  worktreePath: string,
  branch: string,
  remoteUrl: string,
  forgeLabel: string,
  access: ForgeGitAccess,
) =>
  Effect.gen(function* () {
    const push = yield* runGitInWorktree(
      worktreePath,
      [...access.args, "push", remoteUrl, `${branch}:${branch}`],
      access.env,
    )
    if (push.exitCode === 0) return { ok: true as const }
    return {
      ok: false as const,
      diagnostics: boundDiagnostics(
        `${forgeLabel} HTTPS push failed (exit ${push.exitCode})\n${access.redact(push.output)}`,
      ),
    }
  })

/** Basic auth with an empty username, as in `azure-devops-service-live.ts`. */
const attemptAzureDevOpsHttpsPush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
) =>
  Effect.gen(function* () {
    const remoteUrl = azureDevOpsHttpsRemoteUrl(repository)
    const token = resolveAmbientAzureDevOpsToken()
    if (token === null) {
      return {
        ok: false as const,
        diagnostics: `No Azure DevOps token available for HTTPS push to ${remoteUrl} (set ${AZURE_DEVOPS_PAT_ENV_VAR})`,
      }
    }
    return yield* pushToCloneUrl(
      worktreePath,
      branch,
      remoteUrl,
      "Azure DevOps",
      forgeGitAuthorization(`https://${repository.forgeHost}/`, "", token),
    )
  })

/** Basic auth: username oauth2, password = token (GitLab HTTPS git). */
const attemptGitLabHttpsPush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
) =>
  Effect.gen(function* () {
    const remoteUrl = gitlabHttpsRemoteUrl(repository)
    const host = repository.forgeHost
    const token = yield* resolveAmbientGitLabToken(host)
    if (token === null) {
      return {
        ok: false as const,
        diagnostics: `No GitLab token available for HTTPS push to ${remoteUrl} (set GITLAB_TOKEN or run glab auth login --hostname ${host})`,
      }
    }
    return yield* pushToCloneUrl(
      worktreePath,
      branch,
      remoteUrl,
      "GitLab",
      forgeGitAuthorization(`https://${host}/`, "oauth2", token),
    )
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

/** Push to origin with the operator's GitHub CLI login. */
const attemptGitHubPush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
) =>
  Effect.gen(function* () {
    const access = yield* originGitAccess({
      forge: repository.forge,
      forgeHost: repository.forgeHost,
      projectPath: repository.projectPath,
      localPath: worktreePath,
    }).pipe(
      Effect.catchTag("GitHubRequestError", ({ message }) =>
        Effect.fail(
          new CreatePrCredentialError({ repositoryId: repository.id, message }),
        ),
      ),
    )
    const push = yield* runGitInWorktree(
      worktreePath,
      [...access.args, "push", "-u", "origin", branch],
      access.env,
    )
    if (push.exitCode === 0) return { ok: true as const }
    if (access.args.length === 0)
      return {
        ok: false as const,
        diagnostics: boundDiagnostics(
          `git push failed (exit ${push.exitCode})\n${push.output}`,
        ),
      }
    const remedy = githubRejectionRemedy(push.stderr)
    if (remedy !== null)
      return yield* new CreatePrCredentialError({
        repositoryId: repository.id,
        message: `GitHub rejected the push to ${repository.projectPath} with your GitHub CLI login. ${remedy}`,
      })
    return {
      ok: false as const,
      diagnostics: `git push failed (exit ${push.exitCode}) for ${repository.projectPath}. ${pushFailureReason(push.stderr)}`,
    }
  })

/** The MicroVM holds the operator's login, so its own origin needs nothing. */
const attemptRemotePush = (worktreePath: string, branch: string) =>
  Effect.gen(function* () {
    const push = yield* runGitInWorktree(worktreePath, [
      "push",
      "-u",
      "origin",
      branch,
    ])
    if (push.exitCode === 0) return { ok: true as const }
    return {
      ok: false as const,
      diagnostics: boundDiagnostics(
        `git push failed (exit ${push.exitCode})\n${push.output}`,
      ),
    }
  })

const attemptNativePush = (
  worktreePath: string,
  branch: string,
  repository: RepositoryRecord,
) => {
  switch (repository.forge) {
    case "gitlab":
      return attemptGitLabHttpsPush(worktreePath, branch, repository)
    case "azure-devops":
      return attemptAzureDevOpsHttpsPush(worktreePath, branch, repository)
    case "github":
      return attemptGitHubPush(worktreePath, branch, repository)
    default: {
      const _exhaustive: never = repository.forge
      return _exhaustive
    }
  }
}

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
            if (isGitHubAuthenticationError(cause) && cause instanceof Error)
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
  const remedy =
    failure?.during === "push"
      ? githubRejectionRemedy(failure.diagnostics)
      : null
  if (failure?.during === "push" && remedy === null) return Effect.void
  return Effect.fail(
    new CreatePrPostconditionError({
      repositoryId: context.repositoryId,
      message:
        failure?.during === "push"
          ? `GitHub rejected the push from the MicroVM with your GitHub CLI login. ${remedy} Then Retry. The commit is still in the remote checkout.`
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
      const push = yield* withCapacity(
        HARNESS_WORK,
        context.remote
          ? attemptRemotePush(worktreePath, branch)
          : attemptNativePush(worktreePath, branch, repository),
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
      { readonly sessionId: string },
      CreatePrError | GitHubThrottledError | PlatformError,
      | AzureDevOpsService
      | GitHubService
      | GitLabService
      | ChildProcessSpawner.ChildProcessSpawner
      | DbService
      | SqlClient.SqlClient
      | AgentBackend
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
          // A remote agent is only asked to repair the push; the Harness publishes.
          yield* rejectUnrepairableRemotely(context, nativeFailure)
        }
        return { sessionId: yield* resolveSessionId(context) }
      }),
      askAgentToFinish: (diagnostics, prepared) =>
        Effect.gen(function* () {
          const timeout =
            context.maxDuration ?? DEFAULT_LIFECYCLE_MAX_DURATIONS.create_pr
          const agentBackend = yield* AgentBackend
          yield* agentBackend
            .continueTurn({
              sessionId: prepared.sessionId,
              prompt: context.remote
                ? buildRemotePushRepairPrompt({ branch, diagnostics })
                : buildCreatePrFallbackPromptWithCopy({
                    issueNumber: context.issueNumber ?? 0,
                    branch,
                    title: copy.title,
                    body: copy.body,
                    credentialGuidance: agentTurnForgeCredentialGuidance(
                      repository,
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
