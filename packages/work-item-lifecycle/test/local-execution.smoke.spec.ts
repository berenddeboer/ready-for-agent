import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Exit, Fiber } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  directLaunchReason,
  processCleanupNotice,
  runCliTurn,
  sanitizeInheritedEnvironment,
} from "@ready-for-agent/agent-backend"
import {
  runGitInWorktree,
  spawnCheckoutCommand,
} from "../src/lib/checkout-execution.js"
import { runOwnedWithSecrets } from "../src/lib/repository-process-environment.js"
import { afterEach, beforeEach, describe, expect, it } from "bun:test"

/**
 * Real processes on every supported OS, with whatever this host supports.
 * Set RFA_EXPECT_DIRECT_LAUNCH to prove the fallback was the one tested.
 */
const windows = process.platform === "win32"
const holdLock = join(import.meta.dir, "fixtures", "hold-lock.ts")
const smokeAgent = join(import.meta.dir, "fixtures", "smoke-agent.ts")

const run = <A, E>(
  effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
) => Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)))

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      )
    })
  })

const waitFor = async (path: string) => {
  const deadline = Date.now() + 15_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`${path} never appeared`)
    await Bun.sleep(25)
  }
}

describe("local execution", () => {
  let cwd = ""
  let ready = ""
  let port = 0
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "rfa smoke "))
    ready = join(cwd, "lock-held")
    port = await freePort()
  })
  afterEach(() =>
    rm(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  )

  /** Interrupt once the lock is held, as an operator would. */
  const interruptWhenLocked = <A, E>(
    effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  ) =>
    run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(effect)
        yield* Effect.promise(() => waitFor(ready))
        yield* Fiber.interrupt(fiber)
        return yield* Fiber.await(fiber)
      }),
    )

  const git = (...args: string[]) => run(runGitInWorktree(cwd, args))

  const agentTurn = (
    mode: "hang" | "complete",
    options: { readonly binary?: string; readonly path?: string } = {},
  ) =>
    Effect.gen(function* () {
      const env = sanitizeInheritedEnvironment()
      if (options.path !== undefined) {
        const name =
          Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH"
        env[name] = `${options.path}${delimiter}${env[name] ?? ""}`
      }
      return yield* runCliTurn({
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        backend: { id: "codex", label: "fixture" },
        binary: options.binary ?? process.execPath,
        args: [
          ...(options.binary === undefined ? [smokeAgent] : []),
          mode,
          holdLock,
          String(port),
          ready,
          'two\nlines & "quotes"',
        ],
        cwd,
        env,
        timeout: "60 seconds",
        knownSessionId: "smoke-session",
        parseLine: (line) => JSON.parse(line),
      })
    })

  it("reports how this host launches work", async () => {
    const direct =
      process.platform !== "linux" ||
      process.env.RFA_EXPECT_DIRECT_LAUNCH !== undefined
    expect((await directLaunchReason()) !== undefined).toBe(direct)
    expect((await processCleanupNotice()) !== undefined).toBe(direct)
  })

  it("cancels an agent holding a lock, then continues its session", async () => {
    const unrelated = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 100000)",
    ])
    try {
      const cancelled = await interruptWhenLocked(agentTurn("hang"))
      expect(Exit.isFailure(cancelled)).toBe(true)
      expect(await run(agentTurn("complete"))).toEqual({
        sessionId: "smoke-session",
        assistantText: 'two\nlines & "quotes"',
      })
      expect(unrelated.exitCode).toBeNull()
    } finally {
      unrelated.kill("SIGKILL")
    }
  }, 60_000)

  it("times out an agent holding a lock, then retries", async () => {
    const timedOut = await run(
      agentTurn("hang").pipe(Effect.timeout("5 seconds"), Effect.exit),
    )
    expect(Exit.isFailure(timedOut)).toBe(true)
    expect(existsSync(ready)).toBe(true)
    expect((await run(agentTurn("complete"))).sessionId).toBe("smoke-session")
  }, 60_000)

  it("cancels a Commit hook holding a lock, then commits the staged work", async () => {
    await git("init")
    await git("config", "user.email", "fixture@example.invalid")
    await git("config", "user.name", "fixture")
    await git("config", "commit.gpgsign", "false")
    await git("config", "core.hooksPath", ".hooks")
    await writeFile(join(cwd, "tracked.txt"), "keep this change\n")
    await git("add", "tracked.txt")

    const hook = join(cwd, ".hooks", "pre-commit")
    await mkdir(join(cwd, ".hooks"))
    const writeHook = async (...args: string[]) => {
      const words = [process.execPath, holdLock, String(port), ...args]
      const line = words
        .map((word) => `"${word.replaceAll("\\", "/")}"`)
        .join(" ")
      // Not the last command, so the shell stays as the parent process.
      await writeFile(hook, `#!/bin/sh\n${line}\nexit $?\n`)
      await chmod(hook, 0o755)
    }
    await writeHook(ready)
    const cancelled = await interruptWhenLocked(
      runGitInWorktree(cwd, ["commit", "-m", "first"]),
    )
    expect(Exit.isFailure(cancelled)).toBe(true)
    expect((await git("diff", "--cached", "--name-only")).stdout.trim()).toBe(
      "tracked.txt",
    )

    // Windows ends Git without letting it remove its own index lock.
    if (windows) await rm(join(cwd, ".git", "index.lock"), { force: true })
    await writeHook()
    const retried = await git("commit", "-m", "retry")
    expect(retried.output).not.toContain("EADDRINUSE")
    expect(retried.exitCode).toBe(0)
  }, 60_000)

  it("runs a package manager install", async () => {
    await writeFile(
      join(cwd, "package.json"),
      JSON.stringify({ name: "smoke", version: "1.0.0" }),
    )
    const exitCode = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const install = yield* spawnCheckoutCommand(
            cwd,
            "npm",
            ["install", "--no-audit", "--no-fund"],
            "ignore",
          )
          return Number(yield* install.exitCode)
        }),
      ),
    )
    expect(exitCode).toBe(0)
    expect(existsSync(join(cwd, "package-lock.json"))).toBe(true)
  }, 60_000)

  // Keymaxxer does not support Windows.
  it.skipIf(windows)(
    "runs a credentialed command through the sidecar",
    async () => {
      const unused = () => Effect.die("not used")
      const result = await run(
        runOwnedWithSecrets(
          {
            enabled: true,
            initialize: Effect.void,
            hasSecret: unused,
            findSecret: unused,
            findSecrets: unused,
            addSecret: unused,
            runWithSecrets: (input) =>
              Effect.promise(async () => {
                const child = Bun.spawn(["/bin/sh", "-c", input.command], {
                  env: { ...process.env, TOKEN: "secret" },
                  stdout: "pipe",
                })
                const stdout = await new Response(child.stdout).text()
                return { exitCode: await child.exited, stdout, stderr: "" }
              }),
          },
          {
            command: `printf '%s' "$TOKEN"`,
            cwd,
            secrets: ["TOKEN"],
            timeoutMs: 10_000,
          },
        ),
      )
      expect(result).toEqual({ exitCode: 0, stdout: "secret", stderr: "" })
    },
  )

  it.if(windows)("runs an agent that npm installed as a script", async () => {
    const bin = join(cwd, "bin")
    await mkdir(bin)
    await writeFile(
      join(bin, "smoke-agent.js"),
      `console.log(JSON.stringify({ sessionId: "smoke-session", text: process.argv.at(-1) }))\n`,
    )
    await writeFile(
      join(bin, "smoke-agent.cmd"),
      '@ECHO off\r\nSET dp0=%~dp0\r\n"node"  "%dp0%\\smoke-agent.js" %*\r\n',
    )
    const reply = await run(
      agentTurn("complete", { binary: "smoke-agent", path: bin }),
    )
    expect(reply.assistantText).toBe('two\nlines & "quotes"')
  })
})
