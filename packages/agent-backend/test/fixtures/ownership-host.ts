import { BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { spawnOwned } from "../../src/lib/invocation-ownership.js"

// Runs one command in each of the given worktrees until it is killed.
const worktrees = process.argv.slice(2)
if (worktrees.length === 0) throw new Error("fixture cwd is required")
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      for (const cwd of worktrees)
        yield* spawnOwned(
          spawner,
          ChildProcess.make("/bin/sh", ["-c", "python3 worker.py; sleep 100"], {
            cwd,
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: "100 millis",
          }),
        )
      yield* Effect.never
    }),
  ).pipe(Effect.provide(BunServices.layer)),
)
