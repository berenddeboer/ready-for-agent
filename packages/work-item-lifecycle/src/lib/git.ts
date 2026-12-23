import { Effect } from "effect"
import { runGitInWorktree, spawnCheckoutCommand } from "./checkout-execution.js"
import { GitCommandError } from "./create-worktree-errors.js"

export type GitRepository = {
  readonly localPath: string
  readonly isBare: boolean
}

const repositoryPrefix = (repository: GitRepository): readonly string[] => [
  "-C",
  repository.localPath,
]

export const runGit = (
  repository: GitRepository,
  args: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const fullArgs = [...repositoryPrefix(repository), ...args]
    const result = yield* runGitInWorktree(repository.localPath, fullArgs)
    if (result.exitCode !== 0) {
      const diagnostic = result.stderr.trim()
      return yield* new GitCommandError({
        message:
          diagnostic === ""
            ? `git ${args.join(" ")} failed with exit ${result.exitCode}`
            : `git ${args.join(" ")} failed with exit ${result.exitCode}: ${diagnostic}`,
        command: "git",
        args: fullArgs,
        cwd: repository.localPath,
        exitCode: result.exitCode,
        stderr: result.stderr.trim(),
      })
    }

    return result.stdout
  })

// A bare repository can be configured via a wrapper whose .git points to
// .bare. Creation and recovery must plan relative to the same Git directory.
export const resolveWorktreeRepository = (repository: GitRepository) =>
  Effect.gen(function* () {
    const localPath = repository.isBare
      ? (yield* runGit(repository, ["rev-parse", "--absolute-git-dir"])).trim()
      : repository.localPath
    return { localPath, isBare: repository.isBare }
  })

export const gitExitCode = (
  repository: GitRepository,
  args: ReadonlyArray<string>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fullArgs = [...repositoryPrefix(repository), ...args]
      const handle = yield* spawnCheckoutCommand(
        repository.localPath,
        "git",
        fullArgs,
        "ignore",
      )
      return Number(yield* handle.exitCode)
    }),
  )

/** Git prints Windows paths with forward slashes. */
export const comparablePath = (path: string, platform = process.platform) => {
  const trimmed = path.replace(/[/\\]+$/, "")
  return platform === "win32" ? trimmed.replaceAll("\\", "/") : trimmed
}

export const branchCheckedOutAt = (
  repository: GitRepository,
  branchName: string,
  worktreePath: string,
) =>
  runGit(repository, ["worktree", "list", "--porcelain"]).pipe(
    Effect.map((output) => {
      const normalized = comparablePath(worktreePath)
      const blocks = output.split("\n\n")
      return blocks.some((block) => {
        const lines = block.split("\n")
        const pathLine = lines.find((line) => line.startsWith("worktree "))
        const branchLine = lines.find((line) => line.startsWith("branch "))
        if (pathLine === undefined || branchLine === undefined) {
          return false
        }
        const path = comparablePath(pathLine.slice("worktree ".length))
        const branch = branchLine.slice("branch ".length)
        return (
          path === normalized &&
          (branch === `refs/heads/${branchName}` || branch === branchName)
        )
      })
    }),
  )
