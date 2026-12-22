import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, Layer, type Layer as LayerType } from "effect"
import {
  AzureDevOpsService,
  type AzureDevOpsServiceShape,
} from "@ready-for-agent/azure-devops-service"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
  GitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  GitLabService,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import {
  KeymaxxerService,
  type KeymaxxerServiceShape,
} from "@ready-for-agent/keymaxxer-service"
import {
  CheckoutExecution,
  createWorktree,
  localCheckoutExecution,
  localCleanup,
  makeWorkItemId,
  removeWorktree,
  workItemBranchName,
  workItemWorktreePath,
} from "../src/index.js"
import { describe, expect, it, setDefaultTimeout } from "bun:test"

// Real git + worktree-remove shims under nx parallel CI load can exceed the
// default 5s (Directory-not-empty retry cases create a bare repo and worktree).
setDefaultTimeout(15_000)

const PlatformLayer = BunServices.layer

const stubKeymaxxer = (
  overrides: Partial<KeymaxxerServiceShape> = {},
): Layer.Layer<KeymaxxerService> =>
  Layer.succeed(KeymaxxerService, {
    initialize: Effect.void,
    hasSecret: () => Effect.succeed(true),
    findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
    findSecrets: () => Effect.succeed([]),
    addSecret: () => Effect.succeed(true),
    runWithSecrets: () =>
      Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" }),
    ...overrides,
  })

const stubGitLab = (
  overrides: Partial<GitLabServiceShape> = {},
): Layer.Layer<GitLabService> =>
  Layer.succeed(GitLabService, {
    verifyProject: (repository) => Effect.succeed(repository),
    getAuthenticatedUserLogin: () => Effect.succeed("operator"),
    listReadyIssues: () => Effect.succeed([]),
    hasCredentials: () => Effect.succeed(true),
    hasAmbientCredentials: () => Effect.succeed(true),
    getOpenPullRequestNumber: () => Effect.succeed(1),
    findOpenPullRequestNumber: () => Effect.succeed(null),
    createDraftPullRequest: () => Effect.succeed(1),
    updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
    countOpenNonDraftPullRequests: () => Effect.succeed(0),
    getPullRequestCheckStatus: () =>
      Effect.succeed({
        _tag: "succeeded",
        terminalChecks: [],
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
      }),
    getPrStatusCheckDiagnostics: () => Effect.succeed([]),
    markPullRequestReadyForReview: () => Effect.void,
    getPullRequestLifecycleStatus: () =>
      Effect.succeed({ _tag: "open" as const }),
    mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
    ensureIssueCompletedWithSummary: () => Effect.void,
    closeOpenPullRequestsForBranch: () => Effect.void,
    deleteBranch: () => Effect.void,
    listCiGateCatalog: () => Effect.succeed([]),
    observeCiGate: () =>
      Effect.succeed({ defaultBranch: "main", observations: [] }),
    ...overrides,
  } satisfies GitLabServiceShape)

const stubAzureDevOps = (
  overrides: Partial<AzureDevOpsServiceShape> = {},
): Layer.Layer<AzureDevOpsService> =>
  Layer.succeed(AzureDevOpsService, {
    verifyProject: (repository) => Effect.succeed(repository),
    getAuthenticatedUserLogin: () => Effect.succeed("operator"),
    listReadyIssues: () => Effect.succeed([]),
    listCiGateCatalog: () => Effect.succeed([]),
    observeCiGate: () =>
      Effect.succeed({ defaultBranch: "refs/heads/main", observations: [] }),
    hasCredentials: () => Effect.succeed(true),
    hasAmbientCredentials: () => Effect.succeed(true),
    getOpenPullRequestNumber: () => Effect.succeed(1),
    findOpenPullRequestNumber: () => Effect.succeed(null),
    createDraftPullRequest: () => Effect.succeed(1),
    ensurePullRequestLinkedToIssue: () => Effect.void,
    updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
    countOpenNonDraftPullRequests: () => Effect.succeed(0),
    getPullRequestCheckStatus: () =>
      Effect.succeed({
        _tag: "succeeded",
        terminalChecks: [],
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
      }),
    getPrStatusCheckDiagnostics: () => Effect.succeed([]),
    markPullRequestReadyForReview: () => Effect.void,
    getPullRequestLifecycleStatus: () =>
      Effect.succeed({ _tag: "open" as const }),
    mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
    ensureIssueCompletedWithSummary: () => Effect.void,
    closeOpenPullRequestsForBranch: () => Effect.void,
    deleteBranch: () => Effect.void,
    ...overrides,
  } satisfies AzureDevOpsServiceShape)

const stubGitHub = (
  overrides: Partial<GitHubServiceShape> = {},
): Layer.Layer<GitHubService> =>
  Layer.succeed(GitHubService, {
    observeSpecs: () => Effect.die("not used"),
    publishSpecFollowUps: () => Effect.die("not used"),
    getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
    listReadyIssues: () => Effect.succeed([]),
    getOpenPullRequestNumber: () => Effect.succeed(1),
    findOpenPullRequestNumber: () => Effect.succeed(null),
    closeOpenPullRequestsAndDeleteBranch: () => Effect.void,
    countOpenNonDraftPullRequests: () => Effect.succeed(0),
    createDraftPullRequest: () => Effect.succeed(1),
    updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
    getPullRequestCheckStatus: () =>
      Effect.succeed({
        _tag: "succeeded",
        terminalChecks: [],
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
      }),
    getPrStatusCheckDiagnostics: () => Effect.succeed([]),
    observeAutomatedReviewEvidence: () =>
      Effect.succeed({
        _tag: "ambiguous" as const,
        reason: "Automated review evidence observation is not configured",
      }),
    getPullRequestLifecycleStatus: () => Effect.succeed({ _tag: "open" }),
    markPullRequestReadyForReview: () => Effect.void,
    mergePullRequest: () => Effect.succeed({ _tag: "merged" }),
    rerunWorkflowRun: () => Effect.void,
    uploadUserAttachment: () =>
      Effect.succeed(
        "https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001",
      ),
    ensureIssueCompletedWithSummary: () => Effect.void,
    listCiGateCatalog: () => Effect.succeed([]),
    observeCiGate: () =>
      Effect.succeed({ defaultBranch: "main", observations: [] }),
    ...overrides,
  } satisfies GitHubServiceShape)

/**
 * FileSystem layer that fails residual `remove` for a sticky path so Local
 * cleanup's residual postcondition can be forced after retries.
 * - `noop`: pretends success while leaving the path (path recreated race).
 * - `throw`: fails like ENOTEMPTY/EBUSY while a concurrent writer holds the tree.
 */
const stickyResidualRemoveLayer = (
  stickyPath: string,
  attempts: { count: number },
  mode: "noop" | "throw" = "noop",
): Layer.Layer<FileSystem.FileSystem, never, FileSystem.FileSystem> =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const base = yield* FileSystem.FileSystem
      const normalizedSticky = stickyPath.replace(/[/\\]+$/, "")
      return {
        ...base,
        remove: (
          path: string,
          options?: { readonly recursive?: boolean; readonly force?: boolean },
        ) => {
          const normalized = path.replace(/[/\\]+$/, "")
          if (
            normalized === normalizedSticky ||
            normalized.startsWith(`${normalizedSticky}/`)
          ) {
            attempts.count += 1
            if (mode === "throw") {
              return Effect.fail(
                new Error(`EBUSY: directory busy: ${path}`),
              ) as ReturnType<typeof base.remove>
            }
            return Effect.void
          }
          return base.remove(path, options)
        },
      }
    }),
  )

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | LayerType.Layer.Success<typeof PlatformLayer>
    | LayerType.Layer.Success<typeof DbServiceLive>
    | KeymaxxerService
    | GitLabService
    | GitHubService
    | AzureDevOpsService
  >,
  keymaxxerLayer: Layer.Layer<KeymaxxerService> = stubKeymaxxer(),
  gitlabLayer: Layer.Layer<GitLabService> = stubGitLab(),
  fileSystemOverlay?: Layer.Layer<
    FileSystem.FileSystem,
    never,
    FileSystem.FileSystem
  >,
  githubLayer: Layer.Layer<GitHubService> = stubGitHub(),
  azureDevOpsLayer: Layer.Layer<AzureDevOpsService> = stubAzureDevOps(),
): Promise<A> => {
  const withServices = effect.pipe(
    Effect.provide(DbServiceLive),
    Effect.provide(DatabaseTest),
    Effect.provide(keymaxxerLayer),
    Effect.provide(gitlabLayer),
    Effect.provide(githubLayer),
    Effect.provide(azureDevOpsLayer),
  )
  const withPlatform =
    fileSystemOverlay === undefined
      ? withServices.pipe(Effect.provide(PlatformLayer))
      : withServices.pipe(
          Effect.provide(fileSystemOverlay),
          Effect.provide(PlatformLayer),
        )
  return Effect.runPromise(withPlatform)
}

const git = async (cwd: string, args: ReadonlyArray<string>) => {
  const proc = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}`,
    )
  }
  return stdout.trim()
}

const initBareRepository = async (root: string) => {
  const source = join(root, "source")
  const bare = join(root, "widgets.git")
  await mkdir(source, { recursive: true })
  await git(source, ["init", "-b", "main"])
  await git(source, ["config", "user.email", "test@example.com"])
  await git(source, ["config", "user.name", "Test"])
  await writeFile(join(source, "README.md"), "# widgets\n")
  await git(source, ["add", "README.md"])
  await git(source, ["commit", "--no-verify", "-m", "initial"])
  await git(root, ["clone", "--bare", source, bare])
  return bare
}

const realGitPath = async (): Promise<string> => {
  const proc = Bun.spawn(["sh", "-c", "command -v git"], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ])
  if (exitCode !== 0 || stdout.trim() === "") {
    throw new Error("could not resolve real git for PATH shim")
  }
  return stdout.trim()
}

/**
 * Install a `git` shim first on PATH that fails the first N
 * `worktree remove --force` calls with "Directory not empty", then delegates
 * to the real git. Returns restore + attempt counter helpers.
 *
 * The shim fails *before* invoking real Git, so registration remains present
 * and a second `worktree remove` is still a valid Git command.
 */
const installWorktreeRemoveFailShim = async (
  root: string,
  options: { readonly failTimes: number },
) => {
  const realGit = await realGitPath()
  const binDir = join(root, "git-shim-bin")
  const stateFile = join(root, "git-shim-remove-attempts")
  await mkdir(binDir, { recursive: true })
  await writeFile(stateFile, "0")
  const shimPath = join(binDir, "git")
  const shim = `#!/usr/bin/env bash
set -euo pipefail
REAL_GIT=${JSON.stringify(realGit)}
STATE=${JSON.stringify(stateFile)}
FAIL_TIMES=${String(options.failTimes)}
is_force_remove=0
prev=""
for arg in "$@"; do
  if [[ "$prev" == "worktree" && "$arg" == "remove" ]]; then
    is_force_remove=1
  fi
  if [[ "$arg" == "--force" && "$is_force_remove" -eq 1 ]]; then
    count=$(cat "$STATE")
    next=$((count + 1))
    echo "$next" > "$STATE"
    if [[ "$count" -lt "$FAIL_TIMES" ]]; then
      path="\${@: -1}"
      echo "error: failed to delete '$path': Directory not empty" >&2
      exit 255
    fi
    break
  fi
  prev="$arg"
done
exec "$REAL_GIT" "$@"
`
  await writeFile(shimPath, shim)
  await chmod(shimPath, 0o755)
  const previousPath = process.env.PATH ?? ""
  process.env.PATH = `${binDir}:${previousPath}`
  return {
    removeAttempts: async () =>
      Number.parseInt(await readFile(stateFile, "utf8"), 10),
    restore: () => {
      process.env.PATH = previousPath
    },
  }
}

/**
 * Model the production partial-removal race: Git unregisters the worktree
 * (and deletes its files), a concurrent writer leaves residual `.nx` content,
 * and Git then reports "Directory not empty". A second `worktree remove` is
 * invalid once registration is gone ("not a working tree").
 */
const installPartialWorktreeRemoveShim = async (root: string) => {
  const realGit = await realGitPath()
  const binDir = join(root, "git-shim-partial-bin")
  const stateFile = join(root, "git-shim-partial-remove-attempts")
  await mkdir(binDir, { recursive: true })
  await writeFile(stateFile, "0")
  const shimPath = join(binDir, "git")
  const shim = `#!/usr/bin/env bash
set -euo pipefail
REAL_GIT=${JSON.stringify(realGit)}
STATE=${JSON.stringify(stateFile)}
is_force_remove=0
prev=""
for arg in "$@"; do
  if [[ "$prev" == "worktree" && "$arg" == "remove" ]]; then
    is_force_remove=1
  fi
  if [[ "$arg" == "--force" && "$is_force_remove" -eq 1 ]]; then
    count=$(cat "$STATE")
    next=$((count + 1))
    echo "$next" > "$STATE"
    path="\${@: -1}"
    if [[ "$count" -eq 0 ]]; then
      # Real Git removes registration (and the tree); then leave residual files.
      "$REAL_GIT" "$@"
      mkdir -p "$path/.nx/workspace-data"
      echo "residual" > "$path/.nx/workspace-data/nx_files.nxt"
      echo "error: failed to delete '$path': Directory not empty" >&2
      exit 255
    fi
    # Further force-removes must not be required; delegate so a mistaken
    # retry surfaces as "not a working tree".
    break
  fi
  prev="$arg"
done
exec "$REAL_GIT" "$@"
`
  await writeFile(shimPath, shim)
  await chmod(shimPath, 0o755)
  const previousPath = process.env.PATH ?? ""
  process.env.PATH = `${binDir}:${previousPath}`
  return {
    removeAttempts: async () =>
      Number.parseInt(await readFile(stateFile, "utf8"), 10),
    restore: () => {
      process.env.PATH = previousPath
    },
  }
}

const baseContext = (input: {
  readonly workItemId: string
  readonly repositoryId: string
  readonly issueNumber?: number
}) =>
  ({
    workItemId: input.workItemId,
    repositoryId: input.repositoryId,
    issueNumber: input.issueNumber ?? 42,
    issueTitle: null,
    agentBackend: "opencode",
    model: "opencode/test",
    thinkingLevel: "low",
    reviewModel: "opencode/test",
    reviewThinkingLevel: "low",
    worktreePath: null,
    startingCommitOid: null,
    completionSummary: null,
    publicationTitle: null,
    publicationBody: null,
    sessionId: null,
  }) as const

describe("removeWorktree", () => {
  it("cleans up GitLab remote MRs and branch via GitLabService", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-gitlab-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      let keymaxxerCalls = 0
      const closedBranches: string[] = []
      const deletedBranches: string[] = []

      const { path, branch } = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = {
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,
            publicationTitle: null,
            publicationBody: null,
            sessionId: null,
          } as const
          const created = yield* createWorktree(context)
          yield* removeWorktree({
            ...context,
            worktreePath: created.worktreePath,
          })
          return {
            path: created.worktreePath,
            branch: workItemBranchName({
              projectPath: "project/widgets",
              issueNumber: 42,
              workItemId,
            }),
          }
        }),
        stubKeymaxxer({
          findSecret: () => {
            keymaxxerCalls += 1
            return Effect.succeed("GITHUB_TOKEN_PROJECT_WIDGETS")
          },
          runWithSecrets: () => {
            keymaxxerCalls += 1
            return Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" })
          },
        }),
        stubGitLab({
          closeOpenPullRequestsForBranch: (_repository, headRefName) =>
            Effect.sync(() => {
              closedBranches.push(headRefName)
            }),
          deleteBranch: (_repository, branchName) =>
            Effect.sync(() => {
              deletedBranches.push(branchName)
            }),
        }),
      )

      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)
      expect(await git(bare, ["branch", "--list", branch])).toBe("")
      expect(closedBranches).toEqual([branch])
      expect(deletedBranches).toEqual([branch])
      expect(keymaxxerCalls).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("cleans up Azure DevOps remote PRs and branch via AzureDevOpsService", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-azure-devops-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      const closedBranches: string[] = []
      const deletedBranches: string[] = []
      let githubCalls = 0

      const { path, branch } = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = {
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,
            publicationTitle: null,
            publicationBody: null,
            sessionId: null,
          } as const
          const created = yield* createWorktree(context)
          yield* removeWorktree({
            ...context,
            worktreePath: created.worktreePath,
          })
          return {
            path: created.worktreePath,
            branch: workItemBranchName({
              projectPath: "acme/widgets",
              issueNumber: 42,
              workItemId,
            }),
          }
        }),
        stubKeymaxxer(),
        stubGitLab(),
        undefined,
        stubGitHub({
          closeOpenPullRequestsAndDeleteBranch: () => {
            githubCalls += 1
            return Effect.void
          },
        }),
        stubAzureDevOps({
          closeOpenPullRequestsForBranch: (_repository, headRefName) =>
            Effect.sync(() => {
              closedBranches.push(headRefName)
            }),
          deleteBranch: (_repository, branchName) =>
            Effect.sync(() => {
              deletedBranches.push(branchName)
            }),
        }),
      )

      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)
      expect(await git(bare, ["branch", "--list", branch])).toBe("")
      expect(closedBranches).toEqual([branch])
      expect(deletedBranches).toEqual([branch])
      expect(githubCalls).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps the checkout until its interactive writer is released", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-busy-worktree-"))
    try {
      const bare = await initBareRepository(root)
      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = baseContext({
            workItemId: makeWorkItemId(),
            repositoryId: repository.id,
          })
          const created = yield* createWorktree(context)
          const checkout = { ...context, ...created }
          const fs = yield* FileSystem.FileSystem
          const paths: string[] = []
          const blocking = {
            ...localCheckoutExecution,
            beforeRemove: (cwd: string) =>
              Effect.sync(() => {
                paths.push(cwd)
              }).pipe(
                Effect.andThen(Effect.fail(new Error("Writer still active"))),
              ),
          }
          for (const cleanup of [
            removeWorktree(checkout),
            localCleanup(checkout),
          ]) {
            const error = yield* cleanup.pipe(
              Effect.provideService(CheckoutExecution, blocking),
              Effect.flip,
            )
            expect(error._tag).toBe("WorktreeConflictError")
            expect(yield* fs.exists(created.worktreePath)).toBe(true)
          }
          expect(paths).toEqual([created.worktreePath, created.worktreePath])
          yield* localCleanup(checkout)
          expect(yield* fs.exists(created.worktreePath)).toBe(false)
        }),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports a missing bare repository and preserves the checkout for retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-missing-bare-"))
    try {
      const bare = await initBareRepository(root)
      const moved = join(root, "moved.git")
      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = baseContext({
            workItemId: makeWorkItemId(),
            repositoryId: repository.id,
          })
          const created = yield* createWorktree(context)
          const cleanup = localCleanup({ ...context, ...created })
          yield* Effect.promise(() => rename(bare, moved))
          const failure = yield* cleanup.pipe(Effect.flip)
          expect(failure.message).toContain(bare)
          const fs = yield* FileSystem.FileSystem
          expect(
            yield* fs.readFileString(join(created.worktreePath, "README.md")),
          ).toBe("# widgets\n")
          yield* Effect.promise(() => rename(moved, bare))
          yield* cleanup
          expect(yield* fs.exists(created.worktreePath)).toBe(false)
        }),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("recovers a selected path derived from a bare repository wrapper", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-wrapper-"))
    try {
      const bare = await initBareRepository(root)
      const project = join(root, "wrapper")
      await mkdir(project)
      await git(project, ["clone", "--bare", bare, ".bare"])
      await writeFile(join(project, ".git"), "gitdir: ./.bare\n")
      const path = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: project,
            isBare: true,
          })
          const context = baseContext({
            workItemId: makeWorkItemId(),
            repositoryId: repository.id,
          })
          const created = yield* createWorktree(context)
          yield* localCleanup(context)
          return created.worktreePath
        }).pipe(
          Effect.provideService(CheckoutExecution, {
            ...localCheckoutExecution,
            worktreePath: (_, planned) => `${planned}-selected`,
          }),
        ),
      )
      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)
      expect(
        await git(project, ["worktree", "list", "--porcelain"]),
      ).not.toContain(path)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    "present",
    "missing",
    "unregistered with residual files",
    "residual files without branch",
  ])(
    "recovers an unrecorded checkout under a symlinked parent: %s",
    async (state) => {
      const root = await mkdtemp(join(tmpdir(), "rfa-recover-link-"))
      try {
        const bare = await initBareRepository(root)
        const parent = join(root, "linked")
        const realParent = join(root, "real")
        await mkdir(realParent)
        await symlink(realParent, parent, "dir")
        const selected = join(parent, "selected")
        const workItemId = makeWorkItemId()
        await run(
          Effect.gen(function* () {
            const db = yield* DbService
            const repository = yield* db.addRepository({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
              localPath: bare,
              isBare: true,
            })
            const context = baseContext({
              workItemId,
              repositoryId: repository.id,
            })
            const created = yield* createWorktree(context)
            // Simulate interruption before the returned real path is persisted.
            if (state === "missing") {
              yield* Effect.promise(() => rm(selected, { recursive: true }))
            }
            if (
              state === "unregistered with residual files" ||
              state === "residual files without branch"
            ) {
              const marker = join(selected, "residual")
              yield* Effect.promise(async () => {
                const branch = await git(selected, ["branch", "--show-current"])
                await git(bare, [
                  "worktree",
                  "remove",
                  "--force",
                  created.worktreePath,
                ])
                if (state === "residual files without branch") {
                  await git(bare, ["branch", "-D", branch])
                }
                await mkdir(selected)
                await writeFile(marker, "keep")
              })
              const error = yield* localCleanup(context).pipe(Effect.flip)
              expect(error._tag).toBe("WorktreeConflictError")
              if (error._tag === "WorktreeConflictError") {
                expect(error.worktreePath).toBe(created.worktreePath)
                expect(error.branchName).toContain(workItemId)
              }
              expect(error.message).toContain(created.worktreePath)
              expect(
                yield* Effect.promise(() => readFile(marker, "utf8")),
              ).toBe("keep")
              yield* Effect.promise(() => rm(selected, { recursive: true }))
            }
            yield* localCleanup(context)
          }).pipe(
            Effect.provideService(CheckoutExecution, {
              ...localCheckoutExecution,
              worktreePath: () => selected,
            }),
          ),
        )
        expect(await Bun.file(join(selected, "README.md")).exists()).toBe(false)
        expect(await git(bare, ["branch", "--list", `*${workItemId}`])).toBe("")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.each(["unrelated directory", "another branch"])(
    "preserves a rejected custom checkout containing %s on cleanup",
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), "rfa-rejected-"))
      try {
        const bare = await initBareRepository(root)
        const selected = join(root, "selected")
        if (kind === "another branch") {
          await git(bare, ["worktree", "add", "-b", "other", selected, "HEAD"])
        } else {
          await mkdir(selected)
        }
        const marker = join(selected, "untracked.txt")
        await writeFile(marker, "keep")
        await run(
          Effect.gen(function* () {
            const db = yield* DbService
            const repository = yield* db.addRepository({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
              localPath: bare,
              isBare: true,
            })
            const context = baseContext({
              workItemId: makeWorkItemId(),
              repositoryId: repository.id,
            })
            const conflict = yield* createWorktree(context).pipe(Effect.flip)
            expect(conflict._tag).toBe("WorktreeConflictError")
            if (kind === "unrelated directory") {
              // Indistinguishable from residual files after an interrupted cleanup.
              const error = yield* localCleanup(context).pipe(Effect.flip)
              expect(error.message).toContain("Cannot verify ownership")
            } else {
              yield* localCleanup(context)
            }
          }).pipe(
            Effect.provideService(CheckoutExecution, {
              ...localCheckoutExecution,
              worktreePath: () => selected,
            }),
          ),
        )
        expect(await readFile(marker, "utf8")).toBe("keep")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("locally removes the worktree and branch without remote cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-local-cleanup-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      let remoteCalls = 0

      const { path, branch } = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = {
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          } as const

          const created = yield* createWorktree(context)
          const path = created.worktreePath
          yield* localCleanup({ ...context, worktreePath: path })
          return {
            path,
            branch: workItemBranchName({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
              issueNumber: 42,
              workItemId,
            }),
          }
        }),
        stubKeymaxxer({
          runWithSecrets: () => {
            remoteCalls += 1
            return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
          },
        }),
      )

      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)
      expect(await git(bare, ["branch", "--list", branch])).toBe("")
      expect(remoteCalls).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("removes the worktree directory and deletes the Work Item branch", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const { path, branch } = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          const context = {
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          } as const

          const created = yield* createWorktree(context)
          yield* removeWorktree(context)
          return {
            path: created.worktreePath,
            branch: workItemBranchName({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
              issueNumber: 42,
              workItemId,
            }),
          }
        }),
      )

      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)

      const branches = await git(bare, ["branch", "--list", branch])
      expect(branches).toBe("")

      const worktrees = await git(bare, ["worktree", "list", "--porcelain"])
      expect(worktrees.includes(path)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("is a no-op when the worktree and branch are already gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-absent-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          yield* removeWorktree({
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          })
        }),
      )

      const planned = workItemWorktreePath({
        localPath: bare,
        isBare: true,
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
        issueNumber: 42,
        workItemId,
      })
      expect(await Bun.file(join(planned, "README.md")).exists()).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("removes a worktree when only the path is known from context", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-path-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const path = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          const context = {
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          } as const

          const created = yield* createWorktree(context)
          yield* removeWorktree({
            ...context,
            worktreePath: created.worktreePath,
          })
          return created.worktreePath
        }),
      )

      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports Git's diagnostic when a locked worktree cannot be removed", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-locked-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const error = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = baseContext({
            workItemId,
            repositoryId: repository.id,
          })

          const created = yield* createWorktree(context)
          yield* Effect.promise(() =>
            git(bare, ["worktree", "lock", created.worktreePath]),
          )
          return yield* localCleanup(context).pipe(Effect.flip)
        }),
      )

      expect(error._tag).toBe("GitCommandError")
      expect(error.message).toContain("locked working tree")
      if (error._tag === "GitCommandError") {
        expect(error.stderr).toContain("locked working tree")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("retries worktree remove once after Directory not empty and succeeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-retry-ok-"))
    const shim = await installWorktreeRemoveFailShim(root, { failTimes: 1 })
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const { path, branch } = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = baseContext({
            workItemId,
            repositoryId: repository.id,
          })
          const created = yield* createWorktree(context)
          yield* localCleanup({
            ...context,
            worktreePath: created.worktreePath,
          })
          return {
            path: created.worktreePath,
            branch: workItemBranchName({
              projectPath: "acme/widgets",
              issueNumber: 42,
              workItemId,
            }),
          }
        }),
      )

      expect(await Bun.file(join(path, "README.md")).exists()).toBe(false)
      expect(await git(bare, ["branch", "--list", branch])).toBe("")
      // First remove failed (shim), second remove succeeded (real git).
      expect(await shim.removeAttempts()).toBe(2)
    } finally {
      shim.restore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("fails Local cleanup when Directory not empty persists after one retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-retry-fail-"))
    const shim = await installWorktreeRemoveFailShim(root, { failTimes: 2 })
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const error = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = baseContext({
            workItemId,
            repositoryId: repository.id,
          })
          const created = yield* createWorktree(context)
          return yield* localCleanup({
            ...context,
            worktreePath: created.worktreePath,
          }).pipe(Effect.flip)
        }),
      )

      expect(error._tag).toBe("GitCommandError")
      expect(error.message.toLowerCase()).toContain("directory not empty")
      if (error._tag === "GitCommandError") {
        expect(error.stderr.toLowerCase()).toContain("directory not empty")
      }
      // Exactly one automatic retry: two force-remove attempts total.
      expect(await shim.removeAttempts()).toBe(2)
    } finally {
      shim.restore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("recovers when Git unregisters the worktree but leaves residual .nx files", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-partial-"))
    const shim = await installPartialWorktreeRemoveShim(root)
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const { path, branch } = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          const context = baseContext({
            workItemId,
            repositoryId: repository.id,
          })
          const created = yield* createWorktree(context)
          yield* localCleanup({
            ...context,
            worktreePath: created.worktreePath,
          })
          return {
            path: created.worktreePath,
            branch: workItemBranchName({
              projectPath: "acme/widgets",
              issueNumber: 42,
              workItemId,
            }),
          }
        }),
      )

      // Residual directory fully removed in the same Step Run.
      expect(
        await Bun.file(join(path, ".nx/workspace-data/nx_files.nxt")).exists(),
      ).toBe(false)
      expect(await Bun.file(path).exists()).toBe(false)
      expect(await git(bare, ["branch", "--list", branch])).toBe("")
      const worktrees = await git(bare, ["worktree", "list", "--porcelain"])
      expect(worktrees.includes(path)).toBe(false)
      // Must not re-issue worktree remove after registration is gone.
      expect(await shim.removeAttempts()).toBe(1)
    } finally {
      shim.restore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("fails Local cleanup when residual directory survives recursive remove retries", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-residual-stuck-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      const residualPath = workItemWorktreePath({
        localPath: bare,
        isBare: true,
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
        issueNumber: 42,
        workItemId,
      })
      await mkdir(join(residualPath, ".nx/workspace-data"), { recursive: true })
      await writeFile(
        join(residualPath, ".nx/workspace-data/nx_files.nxt"),
        "sticky\n",
      )
      const attempts = { count: 0 }

      const error = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          return yield* localCleanup(
            baseContext({
              workItemId,
              repositoryId: repository.id,
            }),
          ).pipe(Effect.flip)
        }),
        stubKeymaxxer(),
        stubGitLab(),
        stickyResidualRemoveLayer(residualPath, attempts),
      )

      expect(error._tag).toBe("GitCommandError")
      expect(error.message).toContain("Residual worktree directory remains")
      if (error._tag === "GitCommandError") {
        expect(error.command).toBe("rm")
        expect(error.args).toEqual(["-rf", residualPath])
        expect(error.stderr).toContain(
          "path still exists after recursive remove",
        )
      }
      // First residual remove + one automatic retry.
      expect(attempts.count).toBe(2)
      // Residual intentionally left for the postcondition failure.
      expect(
        await Bun.file(
          join(residualPath, ".nx/workspace-data/nx_files.nxt"),
        ).exists(),
      ).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("retries residual remove when the first filesystem remove throws", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-residual-throw-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      const residualPath = workItemWorktreePath({
        localPath: bare,
        isBare: true,
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
        issueNumber: 42,
        workItemId,
      })
      await mkdir(join(residualPath, ".nx/workspace-data"), { recursive: true })
      await writeFile(
        join(residualPath, ".nx/workspace-data/nx_files.nxt"),
        "busy\n",
      )
      const attempts = { count: 0 }

      const error = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })
          return yield* localCleanup(
            baseContext({
              workItemId,
              repositoryId: repository.id,
            }),
          ).pipe(Effect.flip)
        }),
        stubKeymaxxer(),
        stubGitLab(),
        stickyResidualRemoveLayer(residualPath, attempts, "throw"),
      )

      expect(error._tag).toBe("GitCommandError")
      expect(error.message).toContain("Residual worktree directory remains")
      if (error._tag === "GitCommandError") {
        expect(error.command).toBe("rm")
        expect(error.stderr).toContain(
          "path still exists after recursive remove",
        )
      }
      // First remove throws, sleep, second remove throws, then residual fails.
      expect(attempts.count).toBe(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("closes an open remote PR for the Work Item branch and drops the remote branch", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-remote-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      const branch = workItemBranchName({
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
        issueNumber: 42,
        workItemId,
      })
      const cleanups: Array<{
        readonly projectPath: string
        readonly branchName: string
      }> = []
      let keymaxxerCalls = 0

      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          const context = {
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          } as const

          yield* createWorktree(context)
          yield* removeWorktree(context)
        }),
        stubKeymaxxer({
          findSecret: () => {
            keymaxxerCalls += 1
            return Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS")
          },
          runWithSecrets: () => {
            keymaxxerCalls += 1
            return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
          },
        }),
        stubGitLab(),
        undefined,
        stubGitHub({
          closeOpenPullRequestsAndDeleteBranch: (repository, branchName) =>
            Effect.sync(() => {
              cleanups.push({
                projectPath: repository.projectPath,
                branchName,
              })
            }),
        }),
      )

      expect(cleanups).toEqual([
        { projectPath: "acme/widgets", branchName: branch },
      ])
      expect(keymaxxerCalls).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("succeeds when no open PR or remote branch exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-remote-absent-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()
      let cleanupCalls = 0

      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          yield* removeWorktree({
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          })
        }),
        stubKeymaxxer(),
        stubGitLab(),
        undefined,
        stubGitHub({
          closeOpenPullRequestsAndDeleteBranch: () =>
            Effect.sync(() => {
              cleanupCalls += 1
            }),
        }),
      )

      expect(cleanupCalls).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("preserves native GitHub throttling for the Reset caller", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-no-cred-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const error = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          return yield* removeWorktree({
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          }).pipe(Effect.flip)
        }),
        stubKeymaxxer(),
        stubGitLab(),
        undefined,
        stubGitHub({
          closeOpenPullRequestsAndDeleteBranch: () =>
            Effect.fail(
              new GitHubThrottledError({
                retryAt: Date.now() + 60_000,
                usedFallback: false,
              }),
            ),
        }),
      )

      expect(error).toBeInstanceOf(GitHubThrottledError)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("preserves native GitHub request errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "rfa-rm-wt-remote-fail-"))
    try {
      const bare = await initBareRepository(root)
      const workItemId = makeWorkItemId()

      const error = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
            localPath: bare,
            isBare: true,
          })

          return yield* removeWorktree({
            workItemId,
            repositoryId: repository.id,
            issueNumber: 42,
            issueTitle: null,
            agentBackend: "opencode",
            model: "opencode/test",
            thinkingLevel: "low",
            reviewModel: "opencode/test",
            reviewThinkingLevel: "low",
            worktreePath: null,
            startingCommitOid: null,
            completionSummary: null,

            publicationTitle: null,

            publicationBody: null,
            sessionId: null,
          }).pipe(Effect.flip)
        }),
        stubKeymaxxer(),
        stubGitLab(),
        undefined,
        stubGitHub({
          closeOpenPullRequestsAndDeleteBranch: () =>
            Effect.fail(
              new GitHubRequestError({ message: "network unavailable" }),
            ),
        }),
      )

      expect(error).toBeInstanceOf(GitHubRequestError)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
