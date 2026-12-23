import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Sink, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ApplicationConfig } from "./application-config.ts"
import { StartHarness } from "./start-harness.ts"

const startWith = (standalone: boolean) =>
  Effect.gen(function* () {
    const checkoutLookups: string[] = []
    const commands: string[][] = []
    const embeddedStarts: string[] = []

    const fileSystem = FileSystem.layerNoop({
      exists: (path) =>
        Effect.sync(() => {
          checkoutLookups.push(path)
          return true
        }),
    })
    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("expected standard command")
          }
          commands.push([command.command, ...command.args.map(String)])
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          })
        }),
      ),
    )
    const config = Layer.succeed(ApplicationConfig, {
      graphqlUrl: "http://127.0.0.1:6056/graphql",
      databasePath: ":memory:",
      browserEnv: { NO_BROWSER: "true", PORT: undefined, HOST: undefined },
      platform: "linux",
    })

    yield* Effect.gen(function* () {
      const harness = yield* StartHarness
      yield* harness.start({ noOpen: true })
    }).pipe(
      Effect.provide(
        StartHarness.layerWith({
          standalone,
          bootStandalone: async ({ databasePath }) => {
            embeddedStarts.push(databasePath)
          },
        }).pipe(
          Layer.provide(
            Layer.mergeAll(fileSystem, spawner, config, Path.layer),
          ),
        ),
      ),
    )

    return { checkoutLookups, commands, embeddedStarts }
  })

describe("StartHarness", () => {
  it.effect(
    "starts the embedded Harness when standalone despite a script-like entry path",
    () =>
      Effect.gen(function* () {
        // This suite itself runs from a .ts entry, like the embedded path.
        const result = yield* startWith(true)

        expect(result.embeddedStarts).toEqual([":memory:"])
        expect(result.checkoutLookups).toEqual([])
        expect(result.commands).toEqual([])
      }),
  )

  it.effect("starts the development Harness from a source checkout", () =>
    Effect.gen(function* () {
      const result = yield* startWith(false)

      expect(result.embeddedStarts).toEqual([])
      expect(result.checkoutLookups.length).toBeGreaterThan(0)
      expect(result.commands).toEqual([["bun", "nx", "run", "harness:dev"]])
    }),
  )
})
