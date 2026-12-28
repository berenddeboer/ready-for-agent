import { Effect, FileSystem, Path } from "effect"
import { DbService, type RepositoryRecord } from "@ready-for-agent/db-service"
import { HARNESS_WORK, withCapacity } from "./capacity-gate.js"
import { CheckoutExecution } from "./checkout-execution.js"
import {
  CreateWorktreeRepositoryNotFoundError,
  GitCommandError,
  WorktreeConflictError,
} from "./create-worktree-errors.js"
import { originGitAccess } from "./forge-git-access.js"
import {
  type GitRepository,
  branchCheckedOutAt,
  comparablePath,
  gitExitCode,
  resolveWorktreeRepository,
  runGit,
} from "./git.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import { workItemBranchName, workItemWorktreePath } from "./worktree-names.js"

export const resolveRepository = (repositoryId: string) =>
  Effect.gen(function* () {
    const db = yield* DbService
    const repositories = yield* db.listRepositories
    const repository = repositories.find(({ id }) => id === repositoryId)
    if (repository === undefined) {
      return yield* new CreateWorktreeRepositoryNotFoundError({ repositoryId })
    }
    return repository
  })

const parseDefaultBranchName = (lsRemoteOutput: string): string | null => {
  const match = lsRemoteOutput.match(/^ref: refs\/heads\/([^\t\n]+)\tHEAD$/m)
  const name = match?.[1]?.trim()
  return name === undefined || name === "" ? null : name
}

const resolveStartPoint = (
  repository: GitRepository,
  forge: Pick<RepositoryRecord, "forge" | "forgeHost" | "projectPath">,
  requireRemote: boolean,
) =>
  Effect.gen(function* () {
    const access = yield* originGitAccess({
      forge: forge.forge,
      forgeHost: forge.forgeHost,
      projectPath: forge.projectPath,
      localPath: repository.localPath,
    })
    const remoteHeadRead = runGit(
      repository,
      ["ls-remote", "--symref", "origin", "HEAD"],
      access,
    )
    const remoteHead = yield* requireRemote
      ? remoteHeadRead
      : remoteHeadRead.pipe(
          Effect.catchTag("GitCommandError", () => Effect.succeed("")),
        )

    const defaultBranchName = parseDefaultBranchName(remoteHead)
    if (defaultBranchName !== null) {
      const defaultBranchRef = `refs/remotes/origin/${defaultBranchName}`
      const fetchDefault = runGit(
        repository,
        [
          "fetch",
          "origin",
          `+refs/heads/${defaultBranchName}:${defaultBranchRef}`,
        ],
        access,
      )
      yield* requireRemote
        ? fetchDefault
        : fetchDefault.pipe(
            Effect.catchTag("GitCommandError", () => Effect.void),
          )

      const remoteRefCode = yield* gitExitCode(repository, [
        "show-ref",
        "--verify",
        defaultBranchRef,
      ])
      if (remoteRefCode === 0) {
        return defaultBranchRef
      }
    }

    if (requireRemote) {
      return yield* new GitCommandError({
        message: "Could not resolve the integrated origin default branch",
        command: "git",
        args: ["ls-remote", "--symref", "origin", "HEAD"],
        exitCode: 1,
        stderr: "No origin default branch was fetched",
      })
    }

    const headCode = yield* gitExitCode(repository, [
      "rev-parse",
      "--verify",
      "HEAD",
    ])
    if (headCode === 0) {
      return "HEAD"
    }

    return yield* new GitCommandError({
      message: "Unable to resolve a start point for the worktree",
      command: "git",
      args: ["-C", repository.localPath, "rev-parse", "--verify", "HEAD"],
      exitCode: 1,
      stderr: "No origin default branch and no local HEAD",
    })
  })

/** Contents of a file at the tip of origin's default branch, if it exists. */
export const readDefaultBranchFile = (
  repository: GitRepository &
    Pick<RepositoryRecord, "forge" | "forgeHost" | "projectPath">,
  path: string,
) =>
  Effect.gen(function* () {
    const ref = yield* resolveStartPoint(repository, repository, true)
    const listed = yield* runGit(repository, ["ls-tree", ref, "--", path])
    return listed.trim() === ""
      ? null
      : yield* runGit(repository, ["show", `${ref}:${path}`])
  })

const branchExists = (repository: GitRepository, branchName: string) =>
  gitExitCode(repository, [
    "show-ref",
    "--verify",
    `refs/heads/${branchName}`,
  ]).pipe(Effect.map((code) => code === 0))

const worktreeListContains = (
  repository: GitRepository,
  worktreePath: string,
) =>
  runGit(repository, ["worktree", "list", "--porcelain"]).pipe(
    Effect.map((output) => {
      const normalized = comparablePath(worktreePath)
      return output
        .split("\n")
        .some(
          (line) =>
            line.startsWith("worktree ") &&
            comparablePath(line.slice("worktree ".length)) === normalized,
        )
    }),
  )

const ensureParentDirectory = (parentPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(parentPath, { recursive: true })
  })

const pathExists = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.exists(path)
  })

const realPath = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.realPath(path)
  })

const resolveStartingCommitOid = (worktreePath: string) =>
  runGit({ localPath: worktreePath, isBare: false }, [
    "rev-parse",
    "HEAD",
  ]).pipe(
    Effect.map((stdout) => stdout.trim()),
    Effect.flatMap((oid) => {
      if (oid === "") {
        return Effect.fail(
          new GitCommandError({
            message: "Unable to resolve starting commit OID for worktree",
            command: "git",
            args: ["-C", worktreePath, "rev-parse", "HEAD"],
            exitCode: 1,
            stderr: "Empty rev-parse output",
          }),
        )
      }
      return Effect.succeed(oid)
    }),
  )

/** Fast-forward a validator's checkout without discarding local work. */
export const refreshSpecValidationCheckout = (
  worktreePath: string,
  forge: Pick<RepositoryRecord, "forge" | "forgeHost" | "projectPath">,
) =>
  Effect.gen(function* () {
    const repository = { localPath: worktreePath, isBare: false }
    const startPoint = yield* resolveStartPoint(repository, forge, true)
    const target = (yield* runGit(repository, ["rev-parse", startPoint])).trim()
    const before = yield* resolveStartingCommitOid(worktreePath)
    if (before === target) return target

    yield* runGit(repository, [
      "merge",
      "--ff-only",
      "--no-autostash",
      "--no-overwrite-ignore",
      target,
    ])
    // `merge --ff-only` also succeeds when HEAD is ahead of the target.
    if ((yield* resolveStartingCommitOid(worktreePath)) !== target) {
      return yield* new WorktreeConflictError({
        message:
          "Spec Validation checkout does not match the integrated origin default branch",
        branchName: (yield* runGit(repository, [
          "branch",
          "--show-current",
        ])).trim(),
        worktreePath,
      })
    }
    return target
  })

export const createWorktree = (
  context: LifecycleStepContext,
  options: { readonly tmpDir?: string } = {},
) =>
  Effect.gen(function* () {
    const pathService = yield* Path.Path
    const repository = yield* resolveRepository(context.repositoryId)
    const gitRepository = yield* resolveWorktreeRepository(repository)

    const branchName = workItemBranchName({
      projectPath: repository.projectPath,
      issueNumber: context.issueNumber,
      workItemId: context.workItemId,
      origin: context.origin,
    })

    const plannedPath = workItemWorktreePath({
      localPath: gitRepository.localPath,
      isBare: repository.isBare,
      projectPath: repository.projectPath,
      issueNumber: context.issueNumber,
      workItemId: context.workItemId,
      origin: context.origin,
      tmpDir: options.tmpDir,
    })

    const execution = yield* CheckoutExecution
    const worktreePath = pathService.resolve(
      execution.worktreePath(context, plannedPath),
    )
    const parentPath = pathService.dirname(worktreePath)

    const hasBranch = yield* branchExists(gitRepository, branchName)
    const pathPresent = yield* pathExists(worktreePath)

    if (pathPresent) {
      const absoluteExisting = yield* realPath(worktreePath)
      const listed = yield* worktreeListContains(
        gitRepository,
        absoluteExisting,
      )
      if (!listed) {
        return yield* new WorktreeConflictError({
          message: `Path already exists and is not a worktree for this Repository: ${worktreePath}`,
          branchName,
          worktreePath,
        })
      }

      const correctCheckout = yield* branchCheckedOutAt(
        gitRepository,
        branchName,
        absoluteExisting,
      )
      if (!correctCheckout) {
        return yield* new WorktreeConflictError({
          message: `Existing worktree at ${worktreePath} is not checked out on branch ${branchName}`,
          branchName,
          worktreePath,
        })
      }

      const startingCommitOid =
        yield* resolveStartingCommitOid(absoluteExisting)
      return { worktreePath: absoluteExisting, startingCommitOid }
    }

    if (hasBranch) {
      return yield* new WorktreeConflictError({
        message: `Branch ${branchName} already exists without worktree at ${worktreePath}`,
        branchName,
        worktreePath,
      })
    }

    yield* ensureParentDirectory(parentPath)

    const startPoint = yield* resolveStartPoint(
      gitRepository,
      repository,
      context.origin === "spec_validation",
    )
    yield* withCapacity(
      HARNESS_WORK,
      runGit(gitRepository, [
        "worktree",
        "add",
        "--no-track",
        "-b",
        branchName,
        worktreePath,
        startPoint,
      ]),
    )

    const absolutePath = yield* realPath(worktreePath)
    const startingCommitOid = yield* resolveStartingCommitOid(absolutePath)
    return { worktreePath: absolutePath, startingCommitOid }
  })
