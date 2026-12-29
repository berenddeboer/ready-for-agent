import { Context, Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawnOwned } from "@ready-for-agent/agent-backend"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import { repositoryProcessOptions } from "./repository-process-environment.js"

/**
 * Select a dedicated worktree at creation. Its real path is persisted for
 * subsequent steps (including file reads and Agent Turns). Cleanup also needs
 * the same deterministic selection if creation failed before persistence.
 * Route every command to that checkout through `spawn`.
 */
export interface CheckoutExecutionShape {
  readonly worktreePath: (
    context: LifecycleStepContext,
    plannedPath: string,
  ) => string
  readonly spawn: typeof spawnOwned
  /** Revoke any interactive writer before Reset or local cleanup removes the checkout. */
  readonly beforeRemove?: (cwd: string) => Effect.Effect<void, Error>
}

export const localCheckoutExecution: CheckoutExecutionShape = {
  worktreePath: (_, plannedPath) => plannedPath,
  spawn: spawnOwned,
}

export const CheckoutExecution = Context.Reference<CheckoutExecutionShape>(
  "@ready-for-agent/work-item-lifecycle/CheckoutExecution",
  { defaultValue: () => localCheckoutExecution },
)

export const spawnCheckoutCommand = (
  cwd: string,
  command: string,
  args: readonly string[],
  output: "capture" | "stderr" | "ignore",
  env?: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const execution = yield* CheckoutExecution
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* execution.spawn(
      spawner,
      ChildProcess.make(command, args, {
        cwd,
        ...repositoryProcessOptions(env),
        stdin: "ignore",
        stdout: output === "capture" ? "pipe" : "ignore",
        stderr: output === "ignore" ? "ignore" : "pipe",
      }),
    )
  })

export const runGitInWorktree = (
  cwd: string,
  args: readonly string[],
  env?: Readonly<Record<string, string>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawnCheckoutCommand(
        cwd,
        "git",
        args,
        "capture",
        env,
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [
          handle.exitCode,
          Stream.decodeText(handle.stdout).pipe(Stream.mkString),
          Stream.decodeText(handle.stderr).pipe(Stream.mkString),
        ],
        { concurrency: 3 },
      )
      return {
        exitCode: Number(exitCode),
        stdout,
        stderr,
        output: [stdout, stderr]
          .map((part) => part.trim())
          .filter(Boolean)
          .join("\n"),
      }
    }),
  )
