import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { type Duration, Effect, Layer } from "effect"
import {
  AgentBackend,
  AgentBackendExitError,
  AgentBackendSessionIdMissingError,
  AgentBackendTimeoutError,
} from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import type { LifecycleStepContext } from "../src/index.js"
import {
  CheckoutExecution,
  PreCommitInvalidWorktreeContextError,
  PreCommitOpenCodeError,
  PreCommitSessionContextMissingError,
  PreCommitWorktreeContextMissingError,
  assessChanges,
  createWorktree,
  localCheckoutExecution,
  localCleanup,
  makeWorkItemId,
  preCommit,
  workItemWorktreePath,
} from "../src/index.js"
import { withOpenCodeHandoffReplay } from "./open-code-handoff-replay.js"
import { describe, expect, it } from "bun:test"

const PlatformLayer = BunServices.layer

const baseContext = (
  worktreePath: string | null,
  overrides: Partial<LifecycleStepContext> = {},
): LifecycleStepContext => ({
  workItemId: makeWorkItemId(),
  repositoryId: "repo-test",
  issueNumber: 90,
  issueTitle: null,
  agentBackend: "opencode",
  model: "opencode/test-model",
  thinkingLevel: "high",
  reviewModel: "opencode/test-model",
  reviewThinkingLevel: "high",
  worktreePath,
  startingCommitOid: null,
  completionSummary: null,

  publicationTitle: null,

  publicationBody: null,
  sessionId: "ses_pre_commit",
  ...overrides,
})

const stubOpencode = (impl: {
  readonly startTurn?: (input: {
    readonly prompt: string
    readonly cwd: string
    readonly model: string
    readonly thinkingLevel: string
    readonly timeout?: Duration.Input
  }) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
  readonly continueTurn?: (input: {
    readonly sessionId: string
    readonly prompt: string
    readonly cwd: string
    readonly model: string
    readonly thinkingLevel: string
    readonly timeout?: Duration.Input
  }) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
}) =>
  Layer.succeed(
    AgentBackend,
    AgentBackend.of({
      startTurn: (input) =>
        impl.startTurn?.(input) ??
        Effect.succeed({
          sessionId: "ses_start_should_not_run",
          assistantText: "",
        }),
      continueTurn: (input) =>
        impl.continueTurn?.(input) ??
        Effect.succeed({
          sessionId: "ses_pre_commit_default",
          assistantText: "",
        }),
      inspect: () =>
        Effect.succeed({
          backend: { id: "opencode" as const, label: "OpenCode" },
          models: [],
        }),
    }),
  )

const run = <A, E>(
  effect: Effect.Effect<A, E, AgentBackend>,
  opencodeLayer: Layer.Layer<AgentBackend, never, never> = stubOpencode({}),
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(Effect.provide(opencodeLayer), Effect.provide(PlatformLayer)),
  )

const initGitRepo = async (root: string) => {
  const runGit = async (...args: string[]) => {
    const proc = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      stdout: "ignore",
      stderr: "pipe",
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text()
      throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
    }
  }
  await runGit("init")
  await runGit("config", "user.email", "test@example.com")
  await runGit("config", "user.name", "Test")
  await runGit("commit", "--no-verify", "--allow-empty", "-m", "init")
}

const withTempGit = async (assert: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-pre-commit-"))
  try {
    await initGitRepo(root)
    await assert(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const writeHook = async (root: string, body: string) => {
  await mkdir(join(root, ".git", "hooks"), { recursive: true })
  await writeFile(join(root, ".git", "hooks", "pre-commit"), body, {
    mode: 0o755,
  })
}

describe("preCommit", () => {
  it("creates, stages, runs hooks and cleans up only in the selected checkout", () =>
    withTempGit(async (source) => {
      const root = await mkdtemp(join(tmpdir(), "rfa-selected-"))
      try {
        const selected = join(root, "selected")
        const context = baseContext(null)
        const other = workItemWorktreePath({
          ...context,
          localPath: source,
          isBare: false,
          projectPath: "acme/widgets",
          tmpDir: root,
        })
        await mkdir(other, { recursive: true })
        await initGitRepo(other)
        await writeFile(join(other, "untouched.txt"), "untracked")
        await writeHook(
          source,
          "#!/bin/sh\ngit diff --cached --name-only > hook.log\n",
        )
        await Effect.runPromise(
          Effect.gen(function* () {
            const db = yield* DbService
            const repository = yield* db.addRepository({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
              localPath: source,
              isBare: false,
            })
            const input = { ...context, repositoryId: repository.id }
            const created = yield* createWorktree(input, { tmpDir: root })
            expect(created.worktreePath).toBe(selected)
            const step = { ...input, ...created }
            yield* Effect.promise(() =>
              writeFile(join(selected, "change.txt"), "new"),
            )
            expect(yield* assessChanges(step)).toEqual({ _tag: "changes" })
            yield* preCommit(step)
            expect(
              yield* Effect.promise(() =>
                readFile(join(selected, "hook.log"), "utf8"),
              ),
            ).toBe("change.txt\n")
            // A restart may restore the default selector. Only the recorded
            // checkout belongs to this Work Item.
            yield* localCleanup(step, { tmpDir: root }).pipe(
              Effect.provideService(CheckoutExecution, localCheckoutExecution),
            )
          }).pipe(
            Effect.provideService(CheckoutExecution, {
              ...localCheckoutExecution,
              worktreePath: (_, planned) => {
                expect(planned).toBe(other)
                return selected
              },
            }),
            Effect.provide(stubOpencode({})),
            Effect.provide(DbServiceLive),
            Effect.provide(DatabaseTest),
            Effect.provide(PlatformLayer),
          ),
        )
        expect(await stat(selected).catch(() => null)).toBeNull()
        expect(await readFile(join(other, "untouched.txt"), "utf8")).toBe(
          "untracked",
        )
        const status = Bun.spawnSync(["git", "status", "--porcelain"], {
          cwd: other,
        })
        expect(status.exitCode).toBe(0)
        expect(status.stdout.toString()).toBe("?? untouched.txt\n")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }))

  it("rejects missing worktree context", async () => {
    const error = await run(preCommit(baseContext(null)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(PreCommitWorktreeContextMissingError)
  })

  it("rejects a worktree path that does not exist", async () => {
    const missing = join(tmpdir(), "rfa-pre-commit-missing-worktree")
    const error = await run(preCommit(baseContext(missing)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(PreCommitInvalidWorktreeContextError)
  })

  it("rejects missing Session context", () =>
    withTempGit(async (root) => {
      const error = await run(
        preCommit(baseContext(root, { sessionId: null })).pipe(Effect.flip),
      )
      expect(error).toBeInstanceOf(PreCommitSessionContextMissingError)
    }))

  it("succeeds when the pre-commit hook is missing without calling OpenCode", () =>
    withTempGit(async (root) => {
      let continues = 0
      await writeFile(join(root, "change.txt"), "hello\n")
      await run(
        preCommit(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            continues += 1
            return Effect.succeed({
              sessionId: "ses_unused",
              assistantText: "",
            })
          },
        }),
      )
      expect(continues).toBe(0)
    }))

  it("succeeds when the pre-commit hook exits 0 without calling OpenCode", () =>
    withTempGit(async (root) => {
      let continues = 0
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "hello\n")
      await run(
        preCommit(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            continues += 1
            return Effect.succeed({
              sessionId: "ses_unused",
              assistantText: "",
            })
          },
        }),
      )
      expect(continues).toBe(0)
    }))

  it("does not expose Harness-owned environment to repository hooks", () =>
    withTempGit(async (root) => {
      const databasePath = join(root, "harness.db")
      const observedEnvironmentPath = join(root, ".pre-commit-environment")
      await writeFile(databasePath, "live harness data\n")
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -eo pipefail",
          'printf "%s" "$RFA_PRE_COMMIT_TEST_VALUE" > ".pre-commit-environment"',
          'if [[ -n "$SQLITE_DATABASE_PATH" ]]; then',
          '  rm -f "$SQLITE_DATABASE_PATH" "$SQLITE_DATABASE_PATH-shm" "$SQLITE_DATABASE_PATH-wal"',
          "fi",
          "",
        ].join("\n"),
      )

      const originalDatabasePath = process.env["SQLITE_DATABASE_PATH"]
      const originalTestValue = process.env["RFA_PRE_COMMIT_TEST_VALUE"]
      process.env["SQLITE_DATABASE_PATH"] = databasePath
      process.env["RFA_PRE_COMMIT_TEST_VALUE"] = "preserved"
      try {
        await run(preCommit(baseContext(root)))
        expect(await readFile(databasePath, "utf8")).toBe("live harness data\n")
        expect(await readFile(observedEnvironmentPath, "utf8")).toBe(
          "preserved",
        )
      } finally {
        if (originalDatabasePath === undefined) {
          delete process.env["SQLITE_DATABASE_PATH"]
        } else {
          process.env["SQLITE_DATABASE_PATH"] = originalDatabasePath
        }
        if (originalTestValue === undefined) {
          delete process.env["RFA_PRE_COMMIT_TEST_VALUE"]
        } else {
          process.env["RFA_PRE_COMMIT_TEST_VALUE"] = originalTestValue
        }
      }
    }))

  const marker = "READY_FOR_AGENT_RESULT: DECISION_NEEDED"
  const question = "Allow the permission change? Options: allow or deny."
  const replayRepair = (repairReplies: string[]) =>
    withOpenCodeHandoffReplay(
      {
        sessionId: "ses_pre_commit",
        reply: [],
        backgroundReplies: [],
        repairReplies,
      },
      async ({ cwd, layer, prompts }) => {
        await initGitRepo(cwd)
        await writeHook(
          cwd,
          "#!/bin/sh\necho check >> checks\ntest -f fixed || { touch fixed; exit 1; }\n",
        )
        const result = await run(
          preCommit(baseContext(cwd)).pipe(Effect.result),
          layer,
        )
        expect(await prompts()).toHaveLength(1)
        return { result, checks: await readFile(join(cwd, "checks"), "utf8") }
      },
    )

  it("parks once for the current permission request even after the delegated recheck passes", async () => {
    const running = `Recheck running.\n${question}`
    const cleanup = `Cleanup complete.\n${question}`
    const passed = `Hook passed.\n${question}`
    const { result, checks } = await replayRepair(
      [running, cleanup, passed].map((request) => `${request}\n${marker}`),
    )
    expect(checks).toBe("check\n")
    expect(result).toMatchObject({
      success: {
        _tag: "decision_needed",
        request: [passed, cleanup, running].join("\n\nEarlier request:\n"),
      },
    })
  })

  it("preserves conflicting requests and does not infer approval from a later success", async () => {
    const { result } = await replayRepair([
      `Allow access?\n${marker}`,
      `Revoke access?\n${marker}`,
      "Passed.",
    ])
    expect(result).toMatchObject({
      success: {
        _tag: "decision_needed",
        request: expect.stringMatching(/Revoke access\?[\s\S]*Allow access\?/),
      },
    })
  })

  it.each([
    marker,
    `Ask\n${marker}\n${marker}`,
    `Ask\nREADY_FOR_AGENT_RESULT: CHANGES\n${marker}`,
    `Ask\n${marker}\nextra`,
  ])("rejects a malformed individual repair reply: %s", async (bad) => {
    const { result } = await replayRepair([
      `${question}\n${marker}`,
      bad,
      `${question}\n${marker}`,
    ])
    expect(result).toMatchObject({
      failure: expect.any(PreCommitOpenCodeError),
    })
  })

  it("rechecks normally when only unrelated replies or tool output request decisions", async () => {
    const { result, checks } = await replayRepair([
      "Running.",
      "Cleaned up.",
      "Hook passed.",
    ])
    expect(result._tag).toBe("Success")
    expect(checks).toBe("check\ncheck\n")
  })

  it("asks OpenCode to fix then re-runs until the hook succeeds", () =>
    withTempGit(async (root) => {
      const diagnostic = "format failed: needs fix"
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'if [ -f ".pre-commit-fixed" ]; then',
          "  exit 0",
          "fi",
          `printf '%s\\n' '${diagnostic}' >&2`,
          "exit 1",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "hello\n")

      const prompts: string[] = []
      await run(
        preCommit(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            prompts.push(input.prompt)
            expect(input.sessionId).toBe("ses_pre_commit")
            expect(input.cwd).toBe(root)
            expect(input.model).toBe("opencode/test-model")
            expect(input.thinkingLevel).toBe("high")
            return Effect.promise(async () => {
              await writeFile(join(root, ".pre-commit-fixed"), "ok\n")
              return {
                sessionId: input.sessionId,
                assistantText: "fixed",
              }
            })
          },
        }),
      )

      expect(prompts).toHaveLength(1)
      expect(prompts[0]).not.toContain(diagnostic)
      expect(prompts[0]).toContain("pre-commit")
      expect(prompts[0]).toMatch(/sub-agent/i)
      expect(prompts[0]).toMatch(/summary/i)
      expect(prompts[0]).toMatch(/fix|Diagnose/i)
      expect(prompts[0]).toMatch(/Full hook output is at: /)
    }))

  it("writes hook output to a log and keeps raw hook logs out of the OpenCode prompt", () =>
    withTempGit(async (root) => {
      const head = "HEAD_MARKER_SHOULD_NOT_BE_IN_PROMPT"
      const tail = "TAIL_MARKER_SHOULD_NOT_BE_IN_PROMPT"
      const filler = "x".repeat(20_000)
      const diagnostic = `${head}\n${filler}\n${tail}`
      await writeFile(join(root, ".hook-diagnostic"), diagnostic)
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'if [ -f ".pre-commit-fixed" ]; then',
          "  exit 0",
          "fi",
          'cat ".hook-diagnostic" >&2',
          "exit 1",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "hello\n")

      let prompt = ""
      let logPath = ""
      let logContents = ""
      let logMode = 0
      await run(
        preCommit(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            prompt = input.prompt
            const match = input.prompt.match(/Full hook output is at: (.+)$/m)
            logPath = match?.[1]?.trim() ?? ""
            return Effect.promise(async () => {
              logContents = await readFile(logPath, "utf8")
              logMode = (await stat(logPath)).mode & 0o777
              await writeFile(join(root, ".pre-commit-fixed"), "ok\n")
              return {
                sessionId: input.sessionId,
                assistantText: "fixed",
              }
            })
          },
        }),
      )

      expect(prompt).not.toContain(head)
      expect(prompt).not.toContain(tail)
      expect(prompt).toMatch(/sub-agent/i)
      expect(logPath.length).toBeGreaterThan(0)
      expect(logContents).toContain(head)
      expect(logContents).toContain(tail)
      expect(logMode).toBe(0o600)
      await expect(access(logPath)).rejects.toThrow()
    }))

  it("succeeds when the diagnostic consumer removes the temporary log directory", () =>
    withTempGit(async (root) => {
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          'if [ -f ".pre-commit-fixed" ]; then',
          "  exit 0",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "hello\n")

      await run(
        preCommit(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            const match = input.prompt.match(/Full hook output is at: (.+)$/m)
            const logPath = match?.[1]?.trim() ?? ""
            return Effect.promise(async () => {
              await rm(dirname(logPath), { recursive: true })
              await writeFile(join(root, ".pre-commit-fixed"), "ok\n")
              return {
                sessionId: input.sessionId,
                assistantText: "fixed",
              }
            })
          },
        }),
      )
    }))

  it("asks OpenCode again when the hook still fails after a fix attempt", () =>
    withTempGit(async (root) => {
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'attempts_file=".pre-commit-attempts"',
          "n=0",
          'if [ -f "$attempts_file" ]; then',
          '  n=$(cat "$attempts_file")',
          "fi",
          "n=$((n + 1))",
          'printf "%s" "$n" > "$attempts_file"',
          'if [ "$n" -ge 3 ]; then',
          "  exit 0",
          "fi",
          'printf "still failing attempt %s\\n" "$n" >&2',
          "exit 1",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "hello\n")

      let continues = 0
      await run(
        preCommit(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            continues += 1
            return Effect.succeed({
              sessionId: "ses_pre_commit",
              assistantText: "",
            })
          },
        }),
      )
      // Hook fails on attempts 1 and 2, succeeds on 3 → two OpenCode fixes.
      expect(continues).toBe(2)
    }))

  it("fails with OpenCode error when fix continue fails", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\necho boom >&2\nexit 1\n")
      await writeFile(join(root, "change.txt"), "hello\n")
      const error = await run(
        preCommit(baseContext(root)).pipe(Effect.flip),
        stubOpencode({
          continueTurn: () =>
            Effect.fail(
              AgentBackendExitError.new({
                exitCode: 2,
                cwd: root,
                sessionId: "ses_pre_commit",
                message: "OpenCode failed with exit code 2",
              }),
            ),
        }),
      )
      expect(error).toBeInstanceOf(PreCommitOpenCodeError)
      expect((error as PreCommitOpenCodeError).sessionId).toBe("ses_pre_commit")
      expect((error as PreCommitOpenCodeError).worktreePath).toBe(root)
    }))

  it("maps OpenCode timeout and missing session to PreCommitOpenCodeError", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 1\n")
      await writeFile(join(root, "change.txt"), "hello\n")

      for (const cause of [
        new AgentBackendTimeoutError({
          cwd: root,
          timeoutMs: 1,
          sessionId: "ses_pre_commit",
        }),
        new AgentBackendSessionIdMissingError({ cwd: root }),
      ]) {
        const error = await run(
          preCommit(baseContext(root)).pipe(Effect.flip),
          stubOpencode({
            continueTurn: () => Effect.fail(cause),
          }),
        )
        expect(error).toBeInstanceOf(PreCommitOpenCodeError)
      }
    }))

  it("stages untracked files before running the hook", () =>
    withTempGit(async (root) => {
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'if ! git diff --cached --name-only | grep -qx "change.txt"; then',
          '  echo "change.txt not staged" >&2',
          "  exit 2",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "staged-by-pre-commit\n")
      await run(preCommit(baseContext(root)))
    }))
})
