import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Deferred, Duration, Effect, Exit, Fiber } from "effect"
import { PlatformError, systemError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  AgentBackendExitError,
  AgentBackendNotInstalledError,
  AgentBackendSessionIdMissingError,
  AgentBackendStartupTimeoutError,
  AgentBackendTimeoutError,
  DEFAULT_STARTUP_TIMEOUT,
  collectChildStderrTail,
  runCliCapture,
  runCliTurn,
  sanitizeInheritedEnvironment,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

const TEST_BACKEND = { id: "claude" as const, label: "Claude Code" }

const withExecutable = async <A>(
  body: string,
  use: (path: string) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp(join(tmpdir(), "agent-backend-cli-"))
  const path = join(directory, "fake-cli")
  try {
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, 0o700)
    return await use(path)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const withSpawner = <A, E>(
  use: (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* use(spawner)
  }).pipe(Effect.provide(BunServices.layer))

const parseSimpleLine = (line: string) => {
  try {
    const parsed = JSON.parse(line) as {
      sessionID?: string
      text?: string
      errorClassification?:
        | "retryable_provider_error"
        | "length_limit_truncation"
      errorMessage?: string
    }
    return {
      ...(typeof parsed.sessionID === "string"
        ? { sessionId: parsed.sessionID }
        : {}),
      ...(typeof parsed.text === "string" ? { text: parsed.text } : {}),
      ...(parsed.errorClassification !== undefined
        ? { errorClassification: parsed.errorClassification }
        : {}),
      ...(typeof parsed.errorMessage === "string"
        ? { errorMessage: parsed.errorMessage }
        : {}),
    }
  } catch {
    return {}
  }
}

describe("sanitizeInheritedEnvironment", () => {
  it("strips Forge token variables and keeps others", () => {
    expect(
      sanitizeInheritedEnvironment({
        PATH: "/usr/bin",
        GH_TOKEN: "secret",
        GITHUB_TOKEN: "secret2",
        GITHUB_TOKEN_WORK: "secret3",
        GITLAB_TOKEN: "secret4",
        GITLAB_TOKEN_WORK: "secret5",
        OPENAI_API_KEY: "keep",
        EMPTY: undefined,
      }),
    ).toEqual({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "keep",
    })
  })
})

describe("runCliCapture", () => {
  it("uses supplied cwd and environment", async () => {
    await withExecutable(
      [
        'printf "cwd=%s\\n" "$(pwd)"',
        'printf "marker=%s\\n" "$CLI_MARKER"',
        'printf "gh=%s\\n" "$' + "{GH_TOKEN-}" + '"',
      ].join("\n"),
      async (binary) => {
        const directory = await mkdtemp(join(tmpdir(), "agent-backend-cwd-"))
        try {
          const result = await Effect.runPromise(
            withSpawner((spawner) =>
              runCliCapture({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: directory,
                env: {
                  ...sanitizeInheritedEnvironment(),
                  CLI_MARKER: "present",
                },
                timeout: Duration.seconds(2),
              }),
            ),
          )
          expect(result.exitCode).toBe(0)
          expect(result.stdout).toContain(`cwd=${directory}`)
          expect(result.stdout).toContain("marker=present")
          expect(result.stdout).toContain("gh=\n")
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      },
    )
  })

  it("maps a silent nonzero readiness probe to AgentBackendExitError with a backend fallback", async () => {
    await withExecutable("exit 9", async (binary) => {
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliCapture({
            spawner,
            backend: TEST_BACKEND,
            binary,
            args: [],
            cwd: process.cwd(),
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(2),
          }).pipe(Effect.flip),
        ),
      )
      expect(error).toEqual(
        AgentBackendExitError.new({
          exitCode: 9,
          cwd: process.cwd(),
          message: "Claude Code failed with exit code 9",
        }),
      )
    })
  })

  it("populates AgentBackendExitError from captured CLI output", async () => {
    await withExecutable(
      ["echo 'permission denied: cannot write cache'", "exit 3"].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.exitCode).toBe(3)
          expect(error.message).toContain(
            "permission denied: cannot write cache",
          )
        }
      },
    )
  })

  it("returns stdout when allowNonZeroExit is set", async () => {
    await withExecutable(
      ["echo 'Not logged in'", "exit 1"].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              allowNonZeroExit: true,
            }),
          ),
        )
        expect(result.exitCode).toBe(1)
        expect(result.stdout).toContain("Not logged in")
        expect(result.stderr).toBe("")
      },
    )
  })

  it("captures stderr when captureStderr is set", async () => {
    await withExecutable(
      ["echo 'Logged in using ChatGPT' 1>&2", "exit 0"].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              captureStderr: true,
            }),
          ),
        )
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("")
        expect(result.stderr).toContain("Logged in using ChatGPT")
      },
    )
  })

  it("puts a stderr-only inspection failure on AgentBackendExitError", async () => {
    await withExecutable(
      [
        "printf 'Error: Configuration is invalid at /home/vscode/.config/opencode/opencode.jsonc\\n' >&2",
        "printf '↳ Expected object | undefined, got [ … ] skills\\n' >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            message:
              "Error: Configuration is invalid at /home/vscode/.config/opencode/opencode.jsonc\n↳ Expected object | undefined, got [ … ] skills",
          }),
        )
      },
    )
  })

  it("bounds retained inspection stderr when a chatty probe is allowed to exit non-zero", async () => {
    await withExecutable(
      [
        "printf 'prefix-marker' >&2",
        "printf '%05000d' 0 >&2",
        "printf 'tail-marker' >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
              allowNonZeroExit: true,
            }),
          ),
        )
        expect(result.exitCode).toBe(1)
        expect(result.stderr).toContain("tail-marker")
        expect(result.stderr).not.toContain("prefix-marker")
        expect(result.stderr.length).toBeLessThanOrEqual(4_000)
      },
    )
  })

  it("completes an inspection that floods stderr and keeps the diagnostic tail", async () => {
    await withExecutable(
      [
        "printf 'prefix-marker' >&2",
        "printf '%05000d' 0 >&2",
        "printf 'tail-marker' >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.message).toContain("tail-marker")
          expect(error.message).not.toContain("prefix-marker")
          expect(error.message.length).toBeLessThanOrEqual(500)
        }
      },
    )
  })

  it("sanitizes inspection stderr before it becomes the exit message", async () => {
    const secret = "ghp_this_must_never_appear_in_exit_message"
    const esc = String.fromCharCode(0x1b)
    await withExecutable(
      [
        `printf '${esc}[31mconfig invalid with ${secret}${esc}[0m\\n' >&2`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.message).not.toContain(secret)
          expect(error.message).not.toMatch(/ghp_[A-Za-z0-9]+/)
          expect(error.message).toContain("[redacted]")
          expect(error.message.includes(`${esc}[`)).toBe(false)
          expect(error.message).toContain("config invalid")
        }
      },
    )
  })

  it("keeps a large stdout catalog complete while draining stderr", async () => {
    await withExecutable(
      [
        "printf '%070000d' 0",
        "printf 'end-of-catalog'",
        "printf 'noise' >&2",
        "exit 0",
      ].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
            }),
          ),
        )
        expect(result.exitCode).toBe(0)
        expect(result.stdout.length).toBe(70_000 + "end-of-catalog".length)
        expect(result.stdout.endsWith("end-of-catalog")).toBe(true)
        expect(result.stderr).toContain("noise")
      },
    )
  })
})

describe("runCliTurn", () => {
  it("collects ordered assistant text and session id", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_a","text":"first"}'`,
        `printf '%s\\n' '{"text":"second"}'`,
      ].join("\n"),
      async (binary) => {
        await expect(
          Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.seconds(2),
                parseLine: parseSimpleLine,
              }),
            ),
          ),
        ).resolves.toEqual({
          sessionId: "ses_a",
          assistantText: "first\nsecond",
        })
      },
    )
  })

  it("notifies onSessionId before process exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_early"}'`,
        "sleep 0.4",
        `printf '%s\\n' '{"text":"done"}'`,
      ].join("\n"),
      async (binary) => {
        const observed = await Effect.runPromise(
          withSpawner((spawner) =>
            Effect.gen(function* () {
              const deferred = yield* Deferred.make<string>()
              const fiber = yield* Effect.forkChild(
                runCliTurn({
                  spawner,
                  backend: TEST_BACKEND,
                  binary,
                  args: [],
                  cwd: process.cwd(),
                  env: sanitizeInheritedEnvironment(),
                  timeout: Duration.seconds(5),
                  parseLine: parseSimpleLine,
                  onSessionId: (sessionId) =>
                    Deferred.succeed(deferred, sessionId).pipe(Effect.asVoid),
                }),
              )
              const earlySessionId = yield* Deferred.await(deferred)
              const stillRunning = fiber.pollUnsafe() === undefined
              const result = yield* Fiber.await(fiber)
              return { earlySessionId, stillRunning, result }
            }),
          ),
        )
        expect(observed.earlySessionId).toBe("ses_early")
        expect(observed.stillRunning).toBe(true)
        expect(Exit.isSuccess(observed.result)).toBe(true)
      },
    )
  })

  it("carries an observed error classification on a non-zero exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_retry","errorClassification":"retryable_provider_error"}'`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_retry",
            classification: "retryable_provider_error",
            message: "Claude Code failed with exit code 1",
          }),
        )
      },
    )
  })

  it("carries an observed error message on a non-zero exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_reason","errorMessage":"model overloaded"}'`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_reason",
            message: "model overloaded",
          }),
        )
      },
    )
  })

  it("omits classification on a non-zero exit with no observed error event", async () => {
    await withExecutable(
      [`printf '%s\\n' '{"sessionID":"ses_plain"}'`, "exit 1"].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_plain",
            message: "Claude Code failed with exit code 1",
          }),
        )
      },
    )
  })

  it("maps missing session id after success", async () => {
    await withExecutable(`printf '%s\\n' '{"text":"only"}'`, async (binary) => {
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliTurn({
            spawner,
            backend: TEST_BACKEND,
            binary,
            args: [],
            cwd: process.cwd(),
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(2),
            parseLine: parseSimpleLine,
          }).pipe(Effect.flip),
        ),
      )
      expect(error).toEqual(
        new AgentBackendSessionIdMissingError({ cwd: process.cwd() }),
      )
    })
  })

  it("retains observed session on timeout", async () => {
    await withExecutable(
      [`printf '%s\\n' '{"sessionID":"ses_timeout"}'`, "sleep 10"].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.millis(200),
              parseLine: parseSimpleLine,
              forceKillAfter: Duration.millis(100),
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          new AgentBackendTimeoutError({
            cwd: process.cwd(),
            timeoutMs: 200,
            sessionId: "ses_timeout",
          }),
        )
      },
    )
  })

  it("terminates the process tree on timeout", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "agent-backend-tree-"))
    const childAlive = join(markerDir, "child-alive")
    const grandPidFile = join(markerDir, "grand.pid")
    try {
      await withExecutable(
        [
          // Record grandchild pid before the session line so the assert is hard.
          `( while true; do touch "${childAlive}"; sleep 0.05; done ) &`,
          `echo $! > "${grandPidFile}"`,
          `while [ ! -s "${grandPidFile}" ]; do sleep 0.01; done`,
          `printf '%s\\n' '{"sessionID":"ses_tree"}'`,
          "wait",
        ].join("\n"),
        async (binary) => {
          await Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.millis(300),
                parseLine: parseSimpleLine,
                forceKillAfter: Duration.millis(100),
              }).pipe(Effect.flip),
            ),
          )
          await Bun.sleep(400)
          const stillTouched = await Bun.file(childAlive)
            .stat()
            .then((s) => Date.now() - s.mtime.getTime() < 200)
            .catch(() => false)
          expect(stillTouched).toBe(false)

          const grandPid = Number(
            (
              await Bun.file(grandPidFile)
                .text()
                .catch(() => "")
            ).trim(),
          )
          expect(Number.isFinite(grandPid) && grandPid > 0).toBe(true)
          expect(isPidAlive(grandPid)).toBe(false)
        },
      )
    } finally {
      await rm(markerDir, { recursive: true, force: true })
    }
  })

  it("terminates setsid grandchildren on timeout", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "agent-backend-setsid-"))
    const childAlive = join(markerDir, "child-alive")
    const grandPidFile = join(markerDir, "grand.pid")
    try {
      await withExecutable(
        [
          // Leave the process group (like some agent CLIs) so group-only kill
          // is insufficient; tree kill via PPID must still reap the child.
          `setsid sh -c 'echo $$ > "${grandPidFile}"; while true; do touch "${childAlive}"; sleep 0.05; done' &`,
          `while [ ! -s "${grandPidFile}" ]; do sleep 0.01; done`,
          `printf '%s\\n' '{"sessionID":"ses_setsid"}'`,
          "sleep 100",
        ].join("\n"),
        async (binary) => {
          await Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.millis(400),
                parseLine: parseSimpleLine,
                forceKillAfter: Duration.millis(100),
              }).pipe(Effect.flip),
            ),
          )
          await Bun.sleep(300)
          const grandPid = Number(
            (
              await Bun.file(grandPidFile)
                .text()
                .catch(() => "")
            ).trim(),
          )
          expect(Number.isFinite(grandPid) && grandPid > 0).toBe(true)
          expect(isPidAlive(grandPid)).toBe(false)
          const stillTouched = await Bun.file(childAlive)
            .stat()
            .then((s) => Date.now() - s.mtime.getTime() < 200)
            .catch(() => false)
          expect(stillTouched).toBe(false)
        },
      )
    } finally {
      await rm(markerDir, { recursive: true, force: true })
    }
  })

  it("terminates the process tree on finalizeText", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "agent-backend-finalize-"))
    const replies: unknown[] = []
    const childAlive = join(markerDir, "child-alive")
    const grandPidFile = join(markerDir, "grand.pid")
    try {
      await withExecutable(
        [
          // Spawn the setsid grandchild first so it exists before finalize kills.
          `setsid sh -c 'echo $$ > "${grandPidFile}"; while true; do touch "${childAlive}"; sleep 0.05; done' &`,
          `while [ ! -s "${grandPidFile}" ]; do sleep 0.01; done`,
          `printf '%s\\n' '{"sessionID":"ses_fin","finalize":"done"}'`,
          "sleep 100",
        ].join("\n"),
        async (binary) => {
          const result = await Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.seconds(5),
                forceKillAfter: Duration.millis(100),
                onTerminalReply: (reply) =>
                  Effect.promise(async () => {
                    const pid = Number(await Bun.file(grandPidFile).text())
                    expect(isPidAlive(pid)).toBe(true)
                    replies.push(reply)
                  }),
                parseLine: (line) => {
                  try {
                    const parsed = JSON.parse(line) as {
                      sessionID?: string
                      finalize?: string
                    }
                    if (
                      typeof parsed.sessionID === "string" &&
                      typeof parsed.finalize === "string"
                    ) {
                      return {
                        sessionId: parsed.sessionID,
                        finalizeText: parsed.finalize,
                      }
                    }
                    return parseSimpleLine(line)
                  } catch {
                    return {}
                  }
                },
              }),
            ),
          )
          expect(result).toEqual({
            sessionId: "ses_fin",
            assistantText: "done",
          })
          expect(replies).toEqual([result])
          await Bun.sleep(300)
          const grandPid = Number(
            (
              await Bun.file(grandPidFile)
                .text()
                .catch(() => "")
            ).trim(),
          )
          expect(Number.isFinite(grandPid) && grandPid > 0).toBe(true)
          expect(isPidAlive(grandPid)).toBe(false)
        },
      )
    } finally {
      await rm(markerDir, { recursive: true, force: true })
    }
  })

  it("uses a 90-second production startup window by default", () => {
    expect(Duration.toMillis(DEFAULT_STARTUP_TIMEOUT)).toBe(90_000)
  })

  it("fails within the startup window when the CLI emits nothing", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "agent-backend-startup-"))
    const grandPidFile = join(markerDir, "grand.pid")
    try {
      await withExecutable(
        [
          // Silent hang after spawning a descendant: the failure mode the
          // startup window exists for (bad auth, broken config, crash).
          `setsid sh -c 'echo $$ > "${grandPidFile}"; sleep 100' &`,
          `while [ ! -s "${grandPidFile}" ]; do sleep 0.01; done`,
          "sleep 100",
        ].join("\n"),
        async (binary) => {
          const startedAt = Date.now()
          const error = await Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.seconds(30),
                startupTimeout: Duration.millis(300),
                forceKillAfter: Duration.millis(100),
                knownSessionId: "ses_startup",
                parseLine: parseSimpleLine,
              }).pipe(Effect.flip),
            ),
          )
          const elapsed = Date.now() - startedAt

          expect(error).toEqual(
            new AgentBackendStartupTimeoutError({
              cwd: process.cwd(),
              startupTimeoutMs: 300,
              sessionId: "ses_startup",
            }),
          )
          // Startup window, not the 30 second turn timeout.
          expect(elapsed).toBeLessThan(5_000)

          const grandPid = Number(
            (
              await Bun.file(grandPidFile)
                .text()
                .catch(() => "")
            ).trim(),
          )
          expect(Number.isFinite(grandPid) && grandPid > 0).toBe(true)
          expect(isPidAlive(grandPid)).toBe(false)
        },
      )
    } finally {
      await rm(markerDir, { recursive: true, force: true })
    }
  })

  it("omits the session id when a silent CLI has no known session", async () => {
    await withExecutable("sleep 100", async (binary) => {
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliTurn({
            spawner,
            backend: TEST_BACKEND,
            binary,
            args: [],
            cwd: process.cwd(),
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(30),
            startupTimeout: Duration.millis(200),
            forceKillAfter: Duration.millis(100),
            parseLine: parseSimpleLine,
          }).pipe(Effect.flip),
        ),
      )
      expect(error).toEqual(
        new AgentBackendStartupTimeoutError({
          cwd: process.cwd(),
          startupTimeoutMs: 200,
        }),
      )
    })
  })

  it("reports a backend fallback when a silent CLI exits before the startup window", async () => {
    await withExecutable("exit 7", async (binary) => {
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliTurn({
            spawner,
            backend: TEST_BACKEND,
            binary,
            args: [],
            cwd: process.cwd(),
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(5),
            startupTimeout: Duration.seconds(5),
            parseLine: parseSimpleLine,
          }).pipe(Effect.flip),
        ),
      )
      expect(error).toEqual(
        AgentBackendExitError.new({
          exitCode: 7,
          cwd: process.cwd(),
          message: "Claude Code failed with exit code 7",
        }),
      )
    })
  })

  it("disarms the startup window once the CLI emits output", async () => {
    await withExecutable(
      [
        // Output arrives inside the startup window, then a long silence like a
        // legitimate build or test-suite tool call. Only the turn timeout applies.
        `printf '%s\\n' '{"sessionID":"ses_quiet"}'`,
        "sleep 100",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.millis(600),
              startupTimeout: Duration.millis(200),
              forceKillAfter: Duration.millis(100),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          new AgentBackendTimeoutError({
            cwd: process.cwd(),
            timeoutMs: 600,
            sessionId: "ses_quiet",
          }),
        )
      },
    )
  })

  it("completes a slow turn whose first output beats the startup window", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_slow"}'`,
        "sleep 0.5",
        `printf '%s\\n' '{"text":"late"}'`,
      ].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
              startupTimeout: Duration.millis(250),
              parseLine: parseSimpleLine,
            }),
          ),
        )
        expect(result).toEqual({
          sessionId: "ses_slow",
          assistantText: "late",
        })
      },
    )
  })

  it("disarms the startup window when observeStartup succeeds before first stdout", async () => {
    // OpenCode-like: outer stream stays silent past the startup window while a
    // backend side channel reports the turn has begun (task subagent active).
    await withExecutable(
      [
        "sleep 0.45",
        `printf '%s\\n' '{"sessionID":"ses_side","text":"from-child"}'`,
      ].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
              startupTimeout: Duration.millis(200),
              forceKillAfter: Duration.millis(100),
              parseLine: parseSimpleLine,
              observeStartup: Effect.sleep(Duration.millis(50)),
            }),
          ),
        )
        expect(result).toEqual({
          sessionId: "ses_side",
          assistantText: "from-child",
        })
      },
    )
  })

  it("still fails within the startup window when observeStartup never completes", async () => {
    await withExecutable("sleep 100", async (binary) => {
      const startedAt = Date.now()
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliTurn({
            spawner,
            backend: TEST_BACKEND,
            binary,
            args: [],
            cwd: process.cwd(),
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(30),
            startupTimeout: Duration.millis(200),
            forceKillAfter: Duration.millis(100),
            parseLine: parseSimpleLine,
            // Never reports activity: silent CLI must still fail fast.
            observeStartup: Effect.never,
          }).pipe(Effect.flip),
        ),
      )
      const elapsed = Date.now() - startedAt
      expect(error).toEqual(
        new AgentBackendStartupTimeoutError({
          cwd: process.cwd(),
          startupTimeoutMs: 200,
        }),
      )
      expect(elapsed).toBeLessThan(5_000)
    })
  })

  it("ignores observeStartup failures and still uses stdout to disarm", async () => {
    await withExecutable(
      [`printf '%s\\n' '{"sessionID":"ses_probe_fail","text":"ok"}'`].join(
        "\n",
      ),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              startupTimeout: Duration.millis(300),
              parseLine: parseSimpleLine,
              observeStartup: Effect.fail(new Error("probe broken")),
            }),
          ),
        )
        expect(result).toEqual({
          sessionId: "ses_probe_fail",
          assistantText: "ok",
        })
      },
    )
  })

  it("stops observeStartup once stdout disarms the startup window", async () => {
    let probeTicks = 0
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_probe_stop","text":"ok"}'`,
        // Keep the turn alive so a leaked probe would keep ticking.
        "sleep 0.4",
      ].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
              startupTimeout: Duration.seconds(5),
              forceKillAfter: Duration.millis(100),
              parseLine: parseSimpleLine,
              observeStartup: Effect.gen(function* () {
                for (;;) {
                  probeTicks += 1
                  yield* Effect.sleep(Duration.millis(50))
                }
              }),
            }),
          ),
        )
        expect(result).toEqual({
          sessionId: "ses_probe_stop",
          assistantText: "ok",
        })
        // Probe should be interrupted shortly after first stdout; a full-turn
        // leak over ~400ms would land many more 50ms ticks.
        expect(probeTicks).toBeLessThan(6)
      },
    )
  })

  it("returns cleanly when the CLI exits on its own", async () => {
    await withExecutable(
      [`printf '%s\\n' '{"sessionID":"ses_clean","text":"ok"}'`].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }),
          ),
        )
        expect(result).toEqual({
          sessionId: "ses_clean",
          assistantText: "ok",
        })
      },
    )
  })

  it("puts a stderr-only failure reason on AgentBackendExitError", async () => {
    await withExecutable(
      [
        "printf 'Error: Token has expired and refresh failed\\n' >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            message: "Error: Token has expired and refresh failed",
          }),
        )
      },
    )
  })

  it("prefers an adapter-supplied reason over the stderr tail", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"sessionID":"ses_reason","errorMessage":"model overloaded"}'`,
        "printf 'raw stderr should lose\\n' >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_reason",
            message: "model overloaded",
          }),
        )
      },
    )
  })

  it("completes a CLI that floods stderr and keeps only the most recent tail", async () => {
    await withExecutable(
      [
        "printf 'prefix-marker' >&2",
        "printf '%05000d' 0 >&2",
        "printf 'tail-marker' >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(5),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.message).toContain("tail-marker")
          expect(error.message).not.toContain("prefix-marker")
          expect(error.message.length).toBeLessThanOrEqual(500)
        }
      },
    )
  })

  it("bounds the stderr fold to the last 4000 characters", async () => {
    await withExecutable(
      [
        "printf 'prefix-marker' >&2",
        "printf '%05000d' 0 >&2",
        "printf 'tail-marker' >&2",
      ].join("\n"),
      async (binary) => {
        const fold = await Effect.runPromise(
          withSpawner((spawner) =>
            Effect.scoped(
              Effect.gen(function* () {
                const handle = yield* spawner.spawn(
                  ChildProcess.make(binary, [], {
                    cwd: process.cwd(),
                    stdin: "ignore",
                    stderr: "pipe",
                  }),
                )
                const [tail] = yield* Effect.all(
                  [collectChildStderrTail(handle), handle.exitCode],
                  { concurrency: 2 },
                )
                return tail
              }),
            ),
          ),
        )
        expect(fold).toContain("tail-marker")
        expect(fold).not.toContain("prefix-marker")
        expect(fold.length).toBeLessThanOrEqual(4_000)
      },
    )
  })

  it("sanitizes the stderr tail before it becomes the exit message", async () => {
    const secret = "ghp_this_must_never_appear_in_exit_message"
    const esc = String.fromCharCode(0x1b)
    await withExecutable(
      [
        `printf '${esc}[31mauth failed with ${secret}${esc}[0m\\n' >&2`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.message).not.toContain(secret)
          expect(error.message).not.toMatch(/ghp_[A-Za-z0-9]+/)
          expect(error.message).toContain("[redacted]")
          expect(error.message.includes(`${esc}[`)).toBe(false)
          expect(error.message).toContain("auth failed")
        }
      },
    )
  })

  it("redacts a stderr token that would be split by the message-length cut", async () => {
    const secret = "ghp_this_must_never_appear_in_exit_message"
    await withExecutable(
      [
        "printf '%0100d ' 0 >&2",
        `printf '${secret}' >&2`,
        "printf ' %0470d' 1 >&2",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliTurn({
              spawner,
              backend: TEST_BACKEND,
              binary,
              args: [],
              cwd: process.cwd(),
              env: sanitizeInheritedEnvironment(),
              timeout: Duration.seconds(2),
              parseLine: parseSimpleLine,
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.message).toContain("[redacted]")
          expect(error.message).not.toContain(secret)
          expect(error.message).not.toMatch(/ghp_[A-Za-z0-9_]+/)
          expect(error.message.includes("this_must_never")).toBe(false)
        }
      },
    )
  })

  it("does not delay finalize tree-kill when stderr keeps flowing", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "agent-backend-stderr-fin-"))
    const childAlive = join(markerDir, "child-alive")
    const grandPidFile = join(markerDir, "grand.pid")
    try {
      await withExecutable(
        [
          `setsid sh -c 'echo $$ > "${grandPidFile}"; while true; do printf "noise\\n" >&2; touch "${childAlive}"; sleep 0.05; done' &`,
          `while [ ! -s "${grandPidFile}" ]; do sleep 0.01; done`,
          `printf '%s\\n' '{"sessionID":"ses_fin_err","finalize":"done"}'`,
          "sleep 100",
        ].join("\n"),
        async (binary) => {
          const startedAt = Date.now()
          const result = await Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.seconds(10),
                forceKillAfter: Duration.millis(100),
                parseLine: (line) => {
                  try {
                    const parsed = JSON.parse(line) as {
                      sessionID?: string
                      finalize?: string
                    }
                    if (
                      typeof parsed.sessionID === "string" &&
                      typeof parsed.finalize === "string"
                    ) {
                      return {
                        sessionId: parsed.sessionID,
                        finalizeText: parsed.finalize,
                      }
                    }
                    return parseSimpleLine(line)
                  } catch {
                    return {}
                  }
                },
              }),
            ),
          )
          const elapsed = Date.now() - startedAt

          expect(result).toEqual({
            sessionId: "ses_fin_err",
            assistantText: "done",
          })
          expect(elapsed).toBeLessThan(2_000)

          await Bun.sleep(300)
          const grandPid = Number(
            (
              await Bun.file(grandPidFile)
                .text()
                .catch(() => "")
            ).trim(),
          )
          expect(Number.isFinite(grandPid) && grandPid > 0).toBe(true)
          expect(isPidAlive(grandPid)).toBe(false)
        },
      )
    } finally {
      await rm(markerDir, { recursive: true, force: true })
    }
  })

  it("still hits the startup watchdog when the CLI writes only to stderr", async () => {
    const markerDir = await mkdtemp(join(tmpdir(), "agent-backend-stderr-wd-"))
    const grandPidFile = join(markerDir, "grand.pid")
    try {
      await withExecutable(
        [
          `setsid sh -c 'echo $$ > "${grandPidFile}"; while true; do printf "auth noise\\n" >&2; sleep 0.05; done' &`,
          `while [ ! -s "${grandPidFile}" ]; do sleep 0.01; done`,
          "sleep 100",
        ].join("\n"),
        async (binary) => {
          const startedAt = Date.now()
          const error = await Effect.runPromise(
            withSpawner((spawner) =>
              runCliTurn({
                spawner,
                backend: TEST_BACKEND,
                binary,
                args: [],
                cwd: process.cwd(),
                env: sanitizeInheritedEnvironment(),
                timeout: Duration.seconds(30),
                startupTimeout: Duration.millis(300),
                forceKillAfter: Duration.millis(100),
                parseLine: parseSimpleLine,
              }).pipe(Effect.flip),
            ),
          )
          const elapsed = Date.now() - startedAt

          expect(error).toEqual(
            new AgentBackendStartupTimeoutError({
              cwd: process.cwd(),
              startupTimeoutMs: 300,
            }),
          )
          expect(elapsed).toBeLessThan(5_000)

          const grandPid = Number(
            (
              await Bun.file(grandPidFile)
                .text()
                .catch(() => "")
            ).trim(),
          )
          expect(Number.isFinite(grandPid) && grandPid > 0).toBe(true)
          expect(isPidAlive(grandPid)).toBe(false)
        },
      )
    } finally {
      await rm(markerDir, { recursive: true, force: true })
    }
  })
})

const enoentPlatformError = systemError({
  _tag: "NotFound",
  module: "ChildProcess",
  method: "spawn",
  description: "ChildProcess.spawn (claude -p --output-format stream-json ...)",
  cause: Object.assign(new Error('Executable not found in $PATH: "claude"'), {
    code: "ENOENT",
  }),
})

const eaccesPlatformError = systemError({
  _tag: "PermissionDenied",
  module: "ChildProcess",
  method: "spawn",
  description: "ChildProcess.spawn (claude)",
  cause: Object.assign(new Error("permission denied"), { code: "EACCES" }),
})

const failingSpawner = (error: ReturnType<typeof systemError>) =>
  ChildProcessSpawner.make(() => Effect.fail(error))

// Inject spawn failures only after executable preflight succeeds, independently
// of which agent CLIs are installed on the test host.
const spawnFailureBinary = process.execPath

describe("runCliCapture spawn not-found", () => {
  for (const searchPath of [false, true]) {
    it(`preserves real executable permission errors via ${searchPath ? "PATH" : "absolute path"}`, async () => {
      await withExecutable("exit 0", async (binary) => {
        await chmod(binary, 0o600)
        const error = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary: searchPath ? "fake-cli" : binary,
              args: [],
              cwd: process.cwd(),
              env: {
                PATH: `${dirname(binary)}:${join(dirname(binary), "absent")}`,
              },
              timeout: Duration.seconds(2),
            }).pipe(Effect.flip),
          ),
        )
        expect(error).toBeInstanceOf(PlatformError)
        if (!(error instanceof PlatformError))
          throw new Error("Expected executable permission failure")
        expect(error.reason._tag).toBe("PermissionDenied")
        expect(error.cause).toMatchObject({ code: "EACCES" })
        expect(error.message).toContain(binary)
      })
    })
  }

  it("continues PATH search past a non-executable candidate", async () => {
    await withExecutable("exit 99", async (denied) => {
      await chmod(denied, 0o600)
      await withExecutable("printf resolved", async (binary) => {
        const result = await Effect.runPromise(
          withSpawner((spawner) =>
            runCliCapture({
              spawner,
              backend: TEST_BACKEND,
              binary: "fake-cli",
              args: [],
              cwd: process.cwd(),
              env: { PATH: `${dirname(denied)}:${dirname(binary)}` },
              timeout: Duration.seconds(2),
            }),
          ),
        )
        expect(result.stdout).toBe("resolved")
      })
    })
  })

  it("rejects an executable path that is a directory", async () => {
    await withExecutable("exit 0", async (binary) => {
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliCapture({
            spawner,
            backend: TEST_BACKEND,
            binary: dirname(binary),
            args: [],
            cwd: process.cwd(),
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(2),
          }).pipe(Effect.flip),
        ),
      )
      expect(error).toBeInstanceOf(PlatformError)
      if (!(error instanceof PlatformError))
        throw new Error("Expected executable file-type failure")
      expect(error.reason._tag).toBe("PermissionDenied")
      expect(error.message).toContain("not a regular file")
    })
  })

  it("maps an ENOENT spawn failure to AgentBackendNotInstalledError", async () => {
    const error = await Effect.runPromise(
      runCliCapture({
        spawner: failingSpawner(enoentPlatformError),
        backend: TEST_BACKEND,
        binary: spawnFailureBinary,
        args: [],
        cwd: process.cwd(),
        env: sanitizeInheritedEnvironment(),
        timeout: Duration.seconds(2),
      }).pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(AgentBackendNotInstalledError)
    if (error instanceof AgentBackendNotInstalledError) {
      expect(error.binary).toBe(spawnFailureBinary)
      expect(error.backend).toEqual(TEST_BACKEND)
      expect(error.message).toContain(
        `Claude Code CLI "${spawnFailureBinary}" was not found on the Harness PATH.`,
      )
      expect(error.message).toContain(`\`command -v ${spawnFailureBinary}\``)
      expect(error.message).toContain("restart the Harness")
    }
  })

  it("leaves a non-ENOENT spawn PlatformError unclassified", async () => {
    const error = await Effect.runPromise(
      runCliCapture({
        spawner: failingSpawner(eaccesPlatformError),
        backend: TEST_BACKEND,
        binary: spawnFailureBinary,
        args: [],
        cwd: process.cwd(),
        env: sanitizeInheritedEnvironment(),
        timeout: Duration.seconds(2),
      }).pipe(Effect.flip),
    )
    expect(error).not.toBeInstanceOf(AgentBackendNotInstalledError)
    expect(error).toBe(eaccesPlatformError)
  })

  it("leaves a missing cwd as PlatformError, not a missing CLI", async () => {
    await withExecutable("exit 0", async (binary) => {
      const missingCwd = join(
        tmpdir(),
        `agent-backend-missing-cwd-${Date.now()}`,
      )
      const error = await Effect.runPromise(
        withSpawner((spawner) =>
          runCliCapture({
            spawner,
            backend: TEST_BACKEND,
            binary,
            args: [],
            cwd: missingCwd,
            env: sanitizeInheritedEnvironment(),
            timeout: Duration.seconds(2),
          }).pipe(Effect.flip),
        ),
      )
      expect(error).not.toBeInstanceOf(AgentBackendNotInstalledError)
      expect((error as { _tag?: string })._tag).toBe("PlatformError")
    })
  })
})

describe("runCliTurn spawn not-found", () => {
  it("maps an ENOENT spawn failure to AgentBackendNotInstalledError", async () => {
    const error = await Effect.runPromise(
      runCliTurn({
        spawner: failingSpawner(enoentPlatformError),
        backend: TEST_BACKEND,
        binary: spawnFailureBinary,
        args: [],
        cwd: process.cwd(),
        env: sanitizeInheritedEnvironment(),
        timeout: Duration.seconds(2),
        parseLine: parseSimpleLine,
      }).pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(AgentBackendNotInstalledError)
    if (error instanceof AgentBackendNotInstalledError) {
      expect(error.message).toContain(
        `Claude Code CLI "${spawnFailureBinary}" was not found on the Harness PATH.`,
      )
    }
  })
})

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
