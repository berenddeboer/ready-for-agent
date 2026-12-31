import { mkdtempSync, rmSync } from "node:fs"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Deferred, Effect, Exit, Fiber, Layer, Logger } from "effect"
import {
  AgentBackend,
  AgentBackendConfigError,
  AgentBackendExitError,
  AgentBackendNotInstalledError,
  AgentBackendStartupTimeoutError,
  AgentBackendTimeoutError,
  type OnSessionId,
  PROMPT_ARGV_BYTE_LIMIT,
  type PendingImplementStop,
} from "@ready-for-agent/agent-backend"
import { Opencode } from "../src/index.js"
import { OPENCODE_CATALOG_EMPTY_MESSAGE } from "../src/lib/parse-model-catalog.js"
import { serveCatalog } from "./catalog-server-fixture.js"
import { promptReplyCases, statusCheckPrompt } from "./prompt-reply-fixture.js"
import { Database } from "bun:sqlite"
import { describe, expect, it } from "bun:test"

const withExecutable = async <A>(
  body: string,
  use: (path: string) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-effect-test-"))
  const path = join(directory, "opencode")
  try {
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, 0o700)
    return await use(path)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const catalogJson = (data: ReadonlyArray<unknown>): string =>
  JSON.stringify({
    location: { directory: "/work/repo" },
    data,
  })

const readyPlugins = `case "$*" in */api/plugin) echo '{"data":[{"id":"opencode.config.provider","state":{"status":"active"}}]}'; exit 0 ;; esac`
const serveModelCatalog = (json: string): string =>
  [
    'if [ "$1" = "models" ]; then',
    "  echo 'ERROR Unrecognized flag: --verbose in command opencode models' >&2",
    "  exit 1",
    "fi",
    serveCatalog,
    readyPlugins,
    'if [ "$1" = "api" ] && [ "$7" = "/api/model" ]; then',
    "  cat <<'EOF'",
    json,
    "EOF",
    "  exit 0",
    "fi",
    "exit 1",
  ].join("\n")

const startTurn = (
  binary: string,
  timeout: string,
  onSessionId?: OnSessionId,
  prompt = "test",
  thinkingLevel: string | null = "test",
) =>
  Effect.gen(function* () {
    const backend = yield* AgentBackend
    return yield* backend.startTurn({
      cwd: process.cwd(),
      prompt,
      model: "test/model",
      thinkingLevel,
      timeout,
      ...(onSessionId !== undefined ? { onSessionId } : {}),
    })
  }).pipe(
    Effect.provide(
      Opencode.layer({
        binary,
      }).pipe(Layer.provide(BunServices.layer)),
    ),
  )

describe("Opencode AgentBackend adapter", () => {
  it.each([
    [
      "not submitted",
      `echo '{"info":{"id":"ses_saved"},"messages":[]}'`,
      "unsubmitted",
    ],
    [
      "lost session",
      'echo "Session not found: ses_saved" >&2; exit 1',
      "missing",
    ],
    [
      "other session",
      'echo "Session not found: ses_other" >&2; exit 1',
      "blocked",
    ],
    ["temporary failure", 'echo "Database locked" >&2; exit 1', "blocked"],
    ["invalid JSON", "echo invalid", "blocked"],
    [
      "wrong history",
      `echo '{"info":{"id":"ses_other"},"messages":[]}'`,
      "blocked",
    ],
    [
      "malformed user",
      `echo '{"info":{"id":"ses_saved"},"messages":[{"type":"user"}]}'`,
      "blocked",
    ],
  ] as const)(
    "recovers a stopped standalone Implement turn: %s",
    async (_, body, expected) => {
      await withExecutable(body, async (binary) => {
        const recovery = Effect.runPromise(
          Effect.gen(function* () {
            const backend = yield* AgentBackend
            if (!backend.recoverImplementTurn)
              throw new Error("Missing recovery")
            return yield* backend.recoverImplementTurn({
              cwd: process.cwd(),
              sessionId: "ses_saved",
              invocation: { unit: "stopped", cgroupPath: "/fixture" },
              promptDigest: "next-prompt",
            })
          }).pipe(
            Effect.provide(Opencode.layer({ binary })),
            Effect.provide(BunServices.layer),
          ),
        )
        if (expected === "blocked") {
          await expect(recovery).rejects.toThrow(AgentBackendConfigError)
        } else {
          await expect(recovery).resolves.toBe(expected)
        }
      })
    },
  )

  it("gives Agent Turns the operator's Forge tokens", async () => {
    await withExecutable(
      [
        '[ "$GITHUB_TOKEN" = github-token ] || exit 8',
        '[ "$GITLAB_TOKEN" = gitlab-token ] || exit 9',
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_forge_tokens"}'`,
      ].join("\n"),
      async (binary) => {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const backend = yield* AgentBackend
            return yield* backend.startTurn({
              cwd: process.cwd(),
              prompt: "test",
              model: "test/model",
              thinkingLevel: "test",
              timeout: "2 seconds",
            })
          }).pipe(
            Effect.provide(
              Opencode.layer({
                binary,
                environment: {
                  GITHUB_TOKEN: "github-token",
                  GITLAB_TOKEN: "gitlab-token",
                },
              }).pipe(Layer.provide(BunServices.layer)),
            ),
          ),
        )

        expect(result.sessionId).toBe("ses_forge_tokens")
      },
    )
  })

  it("collects structured output from a scoped child process", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_test"}'`,
        `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"first"}}'`,
        `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"second"}}'`,
      ].join("\n"),
      async (binary) => {
        await expect(
          Effect.runPromise(startTurn(binary, "2 seconds")),
        ).resolves.toEqual({
          sessionId: "ses_test",
          assistantText: "first\nsecond",
        })
      },
    )
  })

  it.each(promptReplyCases)(
    "scopes CLI output: $name",
    async ({ messages, expected }) => {
      const sessionId = "ses_status_check"
      const assistantHistory = JSON.stringify(messages).slice(1, -1)
      await withExecutable(
        [
          `printf '%s\\n' "$1" >> "$0.calls"`,
          'if [ "$1" = "run" ]; then',
          '  cat > "$0.prompt"',
          `  printf '%s\\n' '{"type":"step_start","sessionID":"${sessionId}"}'`,
          "  exit 0",
          "fi",
          '[ "$1" = "session" ] && [ "$2" = "export" ] || exit 1',
          'IFS= read -r reference < "$0.prompt"',
          `printf '{"info":{"id":"%s"},"messages":[{"type":"user","text":"%s%s"},%s]}\\n' \\`,
          `  '${sessionId}' "$reference" '\\n\\n${statusCheckPrompt}' '${assistantHistory}'`,
        ].join("\n"),
        async (binary) => {
          const outcome = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.continueTurn({
                sessionId,
                cwd: process.cwd(),
                prompt: statusCheckPrompt,
                model: "fixture/model",
                thinkingLevel: null,
                timeout: "2 seconds",
                replyToPromptOnly: true,
              })
            }).pipe(
              Effect.provide(Opencode.layer({ binary })),
              Effect.provide(BunServices.layer),
              Effect.result,
            ),
          )
          expect(await readFile(`${binary}.calls`, "utf8")).toBe(
            "run\nsession\n",
          )
          expect(outcome).toMatchObject(
            "_tag" in expected ? { failure: expected } : { success: expected },
          )
        },
      )
    },
  )

  it.each([
    ["timeout", "echo private transcript; exec sleep 30"],
    ["export_failed", "echo private transcript >&2; exit 1"],
    ["malformed_export", "echo private transcript"],
    [
      "no_eligible_history",
      `echo '{"info":{"id":"ses_pr"},"messages":[{"type":"user","text":"private transcript"}]}'`,
    ],
  ])(
    "sends full instructions and logs why history was not reused: %s",
    async (reason, historyExport) => {
      const logs: unknown[] = []
      await withExecutable(
        [
          'if [ "$1" = "run" ]; then',
          '  cat > "$0.prompt"',
          `  printf '%s\\n' '{"type":"step_start","sessionID":"ses_pr"}'`,
          "  exit 0",
          "fi",
          `[ -f "$0.prompt" ] || { ${historyExport}; exit; }`,
          "exit 1",
        ].join("\n"),
        async (binary) => {
          await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.continueTurn({
                sessionId: "ses_pr",
                cwd: process.cwd(),
                prompt: "Full instructions",
                promptFromHistory: () => "Compact instructions",
                model: "fixture/model",
                thinkingLevel: null,
                timeout: "10 seconds",
                replyToPromptOnly: true,
              })
            }).pipe(
              Effect.provide(
                Opencode.layer({
                  binary,
                  // Only the timeout case may reach its budget.
                  ...(reason === "timeout"
                    ? { historyTimeout: "200 millis" }
                    : {}),
                }),
              ),
              Effect.provide(BunServices.layer),
              Effect.provide(
                Logger.layer([
                  Logger.make(({ message }) => {
                    logs.push(message)
                  }),
                ]),
              ),
              // The fixture has no reply to export after the run.
              Effect.result,
            ),
          )
          const submitted = await readFile(`${binary}.prompt`, "utf8")
          expect(submitted).toContain("Full instructions")
          expect(submitted).not.toContain("Compact instructions")
        },
      )
      expect(logs).toContainEqual([
        "OpenCode session history not reused; sending full instructions",
        { sessionId: "ses_pr", reason },
      ])
      expect(JSON.stringify(logs)).not.toContain("private transcript")
    },
  )

  it("sends multi-line prompts through stdin without changing their structure", async () => {
    const prompt = "first\nsecond"
    await withExecutable(
      [
        "input=$(cat)",
        "expected=$(printf 'first\\nsecond')",
        '[ "$input" = "$expected" ] || exit 9',
        `printf '%s\n' '{"type":"step_start","sessionID":"ses_stdin"}'`,
      ].join("\n"),
      async (binary) => {
        await expect(
          Effect.runPromise(startTurn(binary, "2 seconds", undefined, prompt)),
        ).resolves.toEqual({
          sessionId: "ses_stdin",
          assistantText: "",
        })
      },
    )
  })

  it("sends a large single-line prompt through stdin instead of argv", async () => {
    // Single-line and past the argv byte limit: on argv this spawn fails with
    // an opaque platform error rather than reaching the CLI at all.
    const prompt = `Fix ${"x".repeat(PROMPT_ARGV_BYTE_LIMIT)}`
    await withExecutable(
      [
        "input=$(cat)",
        `[ \${#input} -eq ${prompt.length} ] || exit 9`,
        'case "$input" in "Fix x"*) ;; *) exit 10 ;; esac',
        'case " $* " in *" -- "*) exit 11 ;; esac',
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_large"}'`,
      ].join("\n"),
      async (binary) => {
        await expect(
          Effect.runPromise(startTurn(binary, "10 seconds", undefined, prompt)),
        ).resolves.toEqual({
          sessionId: "ses_large",
          assistantText: "",
        })
      },
    )
  })

  it("runs V2 start, resume, and review without obsolete flags", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opencode-v2-run-"))
    const logPath = join(cwd, "invocations")
    try {
      await withExecutable(
        [
          'printf "%s\\n" "$PWD" >> "$INVOCATION_LOG"',
          'printf "%s\\n" "$*" >> "$INVOCATION_LOG"',
          'case " $* " in',
          '  *" --dir "*|*" --variant "*|*" --command "*) echo "obsolete flag" >&2; exit 2 ;;',
          "esac",
          'case " $* " in',
          '  *"/model "*) exit 0 ;;',
          "esac",
          'case " $* " in',
          '  *"/command "*)',
          '    printf \'%s\\n\' \'{"type":"step_start","sessionID":"ses_review"}\'',
          '    printf \'%s\\n\' \'{"type":"tool_use","sessionID":"ses_review","part":{"type":"tool","tool":"task","state":{"status":"completed","input":{"command":"review"},"output":"<task_result>READY_FOR_AGENT_RESULT: REVIEW_CLEAN</task_result>"}}}\'',
          "    exit 0 ;;",
          "esac",
          'case " $* " in',
          '  *" -m test/model#high "*|*" -m test/model "*) ;;',
          '  *) echo "missing model reference: $*" >&2; exit 3 ;;',
          "esac",
          'if [ "$1" = "run" ]; then',
          '  printf \'%s\\n\' \'{"type":"step_start","sessionID":"ses_v2"}\'',
          '  printf \'%s\\n\' \'{"type":"text","part":{"type":"text","text":"ok"}}\'',
          "  exit 0",
          "fi",
          "exit 4",
        ].join("\n"),
        async (binary) => {
          const layer = Opencode.layer({
            binary,
            environment: {
              INVOCATION_LOG: logPath,
              PWD: "/harness/not-the-work-item",
            },
          }).pipe(Layer.provide(BunServices.layer))
          const started = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.startTurn({
                cwd,
                prompt: "fix the bug",
                model: "test/model",
                thinkingLevel: "high",
                timeout: "2 seconds",
              })
            }).pipe(Effect.provide(layer)),
          )
          const continued = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.continueTurn({
                cwd,
                sessionId: started.sessionId,
                prompt: "continue",
                model: "test/model",
                thinkingLevel: null,
                timeout: "2 seconds",
              })
            }).pipe(Effect.provide(layer)),
          )
          const reviewed = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.continueTurn({
                cwd,
                sessionId: started.sessionId,
                prompt: "Review uncommitted worktree changes.",
                model: "test/model",
                thinkingLevel: "high",
                command: "/review",
                timeout: "2 seconds",
              })
            }).pipe(Effect.provide(layer)),
          )

          expect(started).toEqual({
            sessionId: "ses_v2",
            assistantText: "ok",
          })
          expect(continued.sessionId).toBe("ses_v2")
          expect(reviewed).toEqual({
            sessionId: "ses_review",
            assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
          })
          const log = await Bun.file(logPath).text()
          expect(log).not.toContain("--dir")
          expect(log).not.toContain("--variant")
          expect(log).not.toContain("--command")
          expect(log).toContain("test/model#high")
          expect(log).toContain("/api/session/ses_v2/command")
          expect(
            log.split("\n").filter((line) => line === cwd).length,
          ).toBeGreaterThan(0)
          expect(log).not.toContain("/harness/not-the-work-item")
        },
      )
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it("refuses an oversized Agent Command before starting OpenCode", async () => {
    await withExecutable("echo spawned >&2; exit 9", async (binary) => {
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.continueTurn({
            cwd: process.cwd(),
            sessionId: "ses_review",
            prompt: "x".repeat(PROMPT_ARGV_BYTE_LIMIT + 1),
            model: "test/model",
            thinkingLevel: "high",
            command: "/review",
            timeout: "2 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary,
            }).pipe(Layer.provide(BunServices.layer)),
          ),
          Effect.flip,
        ),
      )

      expect(error).toBeInstanceOf(AgentBackendConfigError)
      expect(error.message).toContain("was not started")
      expect(error.message).toContain("--data")
    })
  })

  it("omits --variant when thinkingLevel is null", async () => {
    await withExecutable(
      [
        'printf "%s\\n" "$*" > /tmp/opencode-args-$$.txt 2>/dev/null || true',
        'case " $* " in *" --variant "*) exit 11 ;; esac',
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_default"}'`,
      ].join("\n"),
      async (binary) => {
        await expect(
          Effect.runPromise(
            startTurn(binary, "2 seconds", undefined, "test", null),
          ),
        ).resolves.toEqual({
          sessionId: "ses_default",
          assistantText: "",
        })
      },
    )
  })

  it("returns a typed exit error with the observed session", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_failed"}'`,
        "exit 7",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          startTurn(binary, "2 seconds").pipe(Effect.flip),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 7,
            cwd: process.cwd(),
            sessionId: "ses_failed",
            message: "OpenCode failed with exit code 7",
          }),
        )
      },
    )
  })

  it("classifies a retryable provider error observed before a non-zero exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_retry"}'`,
        `printf '%s\\n' '{"type":"error","sessionID":"ses_retry","error":{"name":"APIError","data":{"message":"Overloaded","statusCode":503,"isRetryable":true}}}'`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          startTurn(binary, "2 seconds").pipe(Effect.flip),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_retry",
            classification: "retryable_provider_error",
            message: "OpenCode failed with exit code 1",
          }),
        )
      },
    )
  })

  it("classifies a length-limit truncation observed before a non-zero exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_length"}'`,
        `printf '%s\\n' '{"type":"error","sessionID":"ses_length","error":{"name":"MessageOutputLengthError","data":{}}}'`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          startTurn(binary, "2 seconds").pipe(Effect.flip),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_length",
            classification: "length_limit_truncation",
            message: "OpenCode failed with exit code 1",
          }),
        )
      },
    )
  })

  it("classifies a provider auth error observed before a non-zero exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_auth"}'`,
        `printf '%s\\n' '{"type":"error","sessionID":"ses_auth","error":{"name":"ProviderAuthError","data":{"providerID":"anthropic","message":"Not authenticated"}}}'`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          startTurn(binary, "2 seconds").pipe(Effect.flip),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_auth",
            classification: "terminal_auth_error",
            message: "OpenCode failed with exit code 1",
          }),
        )
      },
    )
  })

  it("falls back to a generic exit error for an unrecognized error payload", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_unknown"}'`,
        `printf '%s\\n' '{"type":"error","sessionID":"ses_unknown","error":{"name":"UnknownError","data":{"message":"Unexpected server error."}}}'`,
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          startTurn(binary, "2 seconds").pipe(Effect.flip),
        )
        expect(error).toEqual(
          AgentBackendExitError.new({
            exitCode: 1,
            cwd: process.cwd(),
            sessionId: "ses_unknown",
            message: "OpenCode failed with exit code 1",
          }),
        )
      },
    )
  })

  it("retains an observed session in the typed timeout error", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_timeout"}'`,
        "sleep 10",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          startTurn(binary, "200 millis").pipe(Effect.flip),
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

  it("notifies onSessionId with the first streamed sessionID before process exit", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_early"}'`,
        "sleep 0.4",
        `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"done"}}'`,
      ].join("\n"),
      async (binary) => {
        const observed = await Effect.runPromise(
          Effect.gen(function* () {
            const deferred = yield* Deferred.make<string>()
            const fiber = yield* Effect.forkChild(
              startTurn(binary, "5 seconds", (sessionId) =>
                Deferred.succeed(deferred, sessionId).pipe(Effect.asVoid),
              ),
            )
            const earlySessionId = yield* Deferred.await(deferred)
            const stillRunning = fiber.pollUnsafe() === undefined
            const result = yield* Fiber.await(fiber)
            return { earlySessionId, stillRunning, result }
          }),
        )

        expect(observed.earlySessionId).toBe("ses_early")
        expect(observed.stillRunning).toBe(true)
        expect(Exit.isSuccess(observed.result)).toBe(true)
        if (Exit.isSuccess(observed.result)) {
          expect(observed.result.value.sessionId).toBe("ses_early")
        }
      },
    )
  })

  it("re-asserts the configured Agent Model after startTurn reports a Session ID", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "opencode-start-model-"))
    const dbPath = join(fixtureDir, "opencode.db")
    const db = new Database(dbPath)
    db.exec(`
      CREATE TABLE session (
        id text PRIMARY KEY,
        model text,
        time_created integer NOT NULL,
        time_updated integer NOT NULL
      )
    `)
    db.query(
      `INSERT INTO session (id, model, time_created, time_updated) VALUES (?, ?, ?, ?)`,
    ).run(
      "ses_first",
      JSON.stringify({
        id: "gpt-5.6-sol",
        providerID: "azure",
        variant: null,
      }),
      Date.now(),
      Date.now(),
    )
    db.close()

    try {
      await withExecutable(
        [
          `printf '%s\\n' '{"type":"step_start","sessionID":"ses_first"}'`,
          "sleep 0.4",
          `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"done"}}'`,
        ].join("\n"),
        async (binary) => {
          await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.startTurn({
                cwd: process.cwd(),
                prompt: "test",
                model: "amazon-bedrock/au.anthropic.claude-sonnet-5",
                thinkingLevel: "high",
                timeout: "5 seconds",
              })
            }).pipe(
              Effect.provide(
                Opencode.layer({
                  binary,
                  // Production first Build does not inject a DB path; the
                  // observer must locate OpenCode's session store via rules
                  // (OPENCODE_DB / data dir), not only a startup-probe cache.
                  environment: { OPENCODE_DB: dbPath },
                }).pipe(Layer.provide(BunServices.layer)),
              ),
            ),
          )

          const live = new Database(dbPath, { readonly: true })
          const row = live
            .query(`SELECT model FROM session WHERE id = ?`)
            .get("ses_first") as { readonly model: string }
          live.close()
          expect(JSON.parse(row.model)).toEqual({
            id: "au.anthropic.claude-sonnet-5",
            providerID: "amazon-bedrock",
            variant: "high",
          })
        },
      )
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true })
    }
  })

  it("returns the /review child task result and ignores resumed parent text", async () => {
    const childText = [
      "## Review Findings",
      "- Medium: nullable thinking level treated as required",
      "",
      "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
    ].join("\n")
    const toolUse = JSON.stringify({
      type: "tool_use",
      sessionID: "ses_parent",
      part: {
        type: "tool",
        tool: "task",
        state: {
          status: "completed",
          input: {
            prompt: "Review uncommitted worktree changes.",
            description: "review changes",
            subagent_type: "build",
            command: "review",
          },
          output: `<task id="ses_review_child" state="completed">\n<task_result>\n${childText}\n</task_result>\n</task>`,
        },
      },
    })
    const parentFixed = JSON.stringify({
      type: "text",
      part: {
        type: "text",
        text: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
      },
    })

    const directory = await mkdtemp(join(tmpdir(), "opencode-review-cmd-"))
    const markerPath = join(directory, "parent-edited")
    const binaryPath = join(directory, "opencode")
    try {
      await writeFile(
        binaryPath,
        [
          "#!/bin/sh",
          'case " $* " in *"/model "*) exit 0 ;; esac',
          `printf '%s\\n' '{"type":"step_start","sessionID":"ses_parent"}'`,
          `printf '%s\\n' '${toolUse.replace(/'/g, `'\\''`)}'`,
          // Parent resume would apply findings; kill must stop this before edits.
          "sleep 5",
          `printf '%s\\n' '${parentFixed.replace(/'/g, `'\\''`)}'`,
          `echo parent-edited > "${markerPath}"`,
          "",
        ].join("\n"),
      )
      await chmod(binaryPath, 0o700)

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.continueTurn({
            sessionId: "ses_parent",
            cwd: process.cwd(),
            prompt: "Review uncommitted worktree changes.",
            model: "test/model",
            thinkingLevel: "test",
            command: "/review",
            timeout: "3 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary: binaryPath,
            }).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )

      expect(result.sessionId).toBe("ses_parent")
      expect(result.assistantText).toBe(childText)
      expect(result.assistantText).toContain(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
      )
      expect(result.assistantText).not.toContain(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
      )
      await Bun.sleep(200)
      expect(await Bun.file(markerPath).exists()).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("returns the command task result when the process exits immediately after the nested task", async () => {
    const childText = "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
    const toolUse = JSON.stringify({
      type: "tool_use",
      sessionID: "ses_parent",
      part: {
        type: "tool",
        tool: "task",
        state: {
          status: "completed",
          input: { command: "review" },
          output: `<task_result>\n${childText}\n</task_result>`,
        },
      },
    })
    const directory = await mkdtemp(join(tmpdir(), "opencode-review-cmd-"))
    const binaryPath = join(directory, "opencode")
    try {
      await writeFile(
        binaryPath,
        [
          "#!/bin/sh",
          'case " $* " in *"/model "*) exit 0 ;; esac',
          `printf '%s\\n' '{"type":"step_start","sessionID":"ses_parent"}'`,
          `printf '%s\\n' '${toolUse.replace(/'/g, `'\\''`)}'`,
          "exit 0",
          "",
        ].join("\n"),
      )
      await chmod(binaryPath, 0o700)

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.continueTurn({
            sessionId: "ses_parent",
            cwd: process.cwd(),
            prompt: "Review uncommitted worktree changes.",
            model: "test/model",
            thinkingLevel: "test",
            command: "/review",
            timeout: "3 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary: binaryPath,
            }).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )

      expect(result).toEqual({
        sessionId: "ses_parent",
        assistantText: childText,
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("completes a /review turn when parent JSONL is silent past startup while a task subagent is active", async () => {
    // Regression for #852: OpenCode persists the nested review task immediately
    // but the outer JSONL stream stays quiet until the child finishes. The
    // startup window must not treat that as a hang.
    const childText = "READY_FOR_AGENT_RESULT: REVIEW_CLEAN"
    const toolUse = JSON.stringify({
      type: "tool_use",
      sessionID: "ses_review_parent",
      part: {
        type: "tool",
        tool: "task",
        state: {
          status: "completed",
          input: { command: "review" },
          output: `<task_result>\n${childText}\n</task_result>`,
        },
      },
    })

    const directory = await mkdtemp(join(tmpdir(), "opencode-review-silent-"))
    const binaryPath = join(directory, "opencode")
    try {
      await writeFile(
        binaryPath,
        [
          "#!/bin/sh",
          'case " $* " in *"/model "*) exit 0 ;; esac',
          // Parent stream silent past the startup window, then emits the
          // nested task result — matching real OpenCode /review behaviour.
          // Window is deliberately wider than poll/seed slack to avoid flakes.
          "sleep 0.8",
          `printf '%s\\n' '${toolUse.replace(/'/g, `'\\''`)}'`,
          "exit 0",
          "",
        ].join("\n"),
      )
      await chmod(binaryPath, 0o700)

      // Child-session activity appears shortly after spawn so the V2 startup
      // probe disarms the watchdog while parent stdout is still silent.
      let startupActive = false
      const seedChild = async () => {
        await Bun.sleep(40)
        startupActive = true
      }
      void seedChild()

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.continueTurn({
            sessionId: "ses_review_parent",
            cwd: process.cwd(),
            prompt: "Review uncommitted worktree changes.",
            model: "test/model",
            thinkingLevel: "test",
            command: "/review",
            timeout: "5 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary: binaryPath,
              startupActivityProbe: () => startupActive,
              // Past seed (40ms) and default poll (100ms); before parent stdout.
              startupTimeout: "500 millis",
            }).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )

      expect(result).toEqual({
        sessionId: "ses_review_parent",
        assistantText: childText,
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("still fails startup when a known session has no task subagent activity", async () => {
    await withExecutable(
      [
        'case " $* " in',
        '  *"/model "*|*"/interrupt"*) exit 0 ;;',
        '  *"/session/active"*) echo \'{"data":{}}\'; exit 0 ;;',
        "esac",
        "sleep 100",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          Effect.gen(function* () {
            const backend = yield* AgentBackend
            return yield* backend.continueTurn({
              sessionId: "ses_hang_parent",
              cwd: process.cwd(),
              prompt: "Review uncommitted worktree changes.",
              model: "test/model",
              thinkingLevel: "test",
              command: "/review",
              timeout: "30 seconds",
            })
          }).pipe(
            Effect.provide(
              Opencode.layer({
                binary,
                startupActivityProbe: () => false,
                startupTimeout: "200 millis",
              }).pipe(Layer.provide(BunServices.layer)),
            ),
            Effect.flip,
          ),
        )
        expect(error).toEqual(
          new AgentBackendStartupTimeoutError({
            cwd: process.cwd(),
            startupTimeoutMs: 200,
            sessionId: "ses_hang_parent",
            model: "test/model",
            attemptCount: 2,
          }),
        )
      },
    )
  })

  it.each([
    ["trackTurnStop", true],
    ["trackImplementStop", false],
  ] as const)(
    "after a configured server restarts, %s accepts its idle replacement: %p",
    async (tracker, accepted) => {
      const directory = await mkdtemp(join(tmpdir(), "opencode-restart-"))
      const pid = join(directory, "pid")
      const active = join(directory, "active")
      await writeFile(pid, "101")
      try {
        await withExecutable(
          [
            'case " $* " in',
            `  *"/api/info "*) [ -f "${pid}" ] && echo "{\\"pid\\":$(cat "${pid}")}" && exit 0 ;;`,
            `  *"/session/active "*) [ -f "${active}" ] && cat "${active}" && exit 0 ;;`,
            `  " run "*) rm "${pid}" ;;`,
            "esac",
            "exit 1",
          ].join("\n"),
          async (binary) => {
            const use = <A>(
              baseUrl: string,
              run: (
                backend: AgentBackend["Service"],
              ) => Effect.Effect<A, unknown>,
            ) =>
              Effect.runPromise(
                Effect.flatMap(AgentBackend, run).pipe(
                  Effect.provide(
                    Opencode.layer({ binary, server: { baseUrl } }).pipe(
                      Layer.provide(BunServices.layer),
                    ),
                  ),
                ),
              )
            const url = "http://127.0.0.1:4999"
            let saved: PendingImplementStop | undefined
            const turn = await use(url, (backend) =>
              backend
                .startTurn({
                  cwd: process.cwd(),
                  prompt: "Review the worktree.",
                  model: "test/model",
                  thinkingLevel: null,
                  [tracker]: {
                    started: (target: PendingImplementStop) =>
                      Effect.sync(() => {
                        saved = target
                      }),
                    stopped: () => Effect.die("the stop was not confirmed"),
                  },
                })
                .pipe(Effect.exit),
            )
            expect(Exit.isFailure(turn)).toBe(true)
            if (saved === undefined) throw new Error("Missing saved stop")
            const target = saved
            const verify = (baseUrl: string, forRetry: boolean) =>
              use(baseUrl, (backend) =>
                backend.verifyImplementStopped === undefined
                  ? Effect.die("Missing stop verification")
                  : backend
                      .verifyImplementStopped({
                        ...target,
                        cwd: process.cwd(),
                        forRetry,
                      })
                      .pipe(Effect.exit, Effect.map(Exit.isSuccess)),
              )

            await writeFile(pid, "202")
            // Retry and Reset both wait for the session on the replacement.
            await writeFile(
              active,
              JSON.stringify({ data: { [target.sessionId]: {} } }),
            )
            expect(await verify(url, true)).toBe(false)
            await writeFile(active, '{"data":{}}')
            expect(await verify(url, true)).toBe(accepted)
            expect(await verify(url, false)).toBe(accepted)
            // Another address says nothing about the original server.
            expect(await verify("http://127.0.0.1:4998", true)).toBe(false)
          },
        )
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
    20_000,
  )

  it("retries a silent known-Session continuation once and returns the second result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-retry-"))
    const counterFile = join(directory, "count")
    await writeFile(counterFile, "0")
    try {
      await withExecutable(
        [
          `count=$(($(cat "${counterFile}") + 1))`,
          `echo "$count" > "${counterFile}"`,
          `if [ "$count" -eq 1 ]; then sleep 100; fi`,
          `printf '%s\\n' '{"type":"step_start","sessionID":"ses_retry_parent"}'`,
          `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"recovered"}}'`,
        ].join("\n"),
        async (binary) => {
          const result = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.continueTurn({
                sessionId: "ses_retry_parent",
                cwd: process.cwd(),
                prompt: "Apply the findings.",
                model: "test/model",
                thinkingLevel: "test",
                timeout: "5 seconds",
              })
            }).pipe(
              Effect.provide(
                Opencode.layer({
                  binary,
                  startupActivityProbe: () => false,
                  startupTimeout: "200 millis",
                }).pipe(Layer.provide(BunServices.layer)),
              ),
            ),
          )
          expect(result).toEqual({
            sessionId: "ses_retry_parent",
            assistantText: "recovered",
          })
          expect((await Bun.file(counterFile).text()).trim()).toBe("2")
        },
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("does not retry a silent first turn without a durable Session ID", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-start-noretry-"))
    const counterFile = join(directory, "count")
    await writeFile(counterFile, "0")
    try {
      await withExecutable(
        [
          `count=$(($(cat "${counterFile}") + 1))`,
          `echo "$count" > "${counterFile}"`,
          "sleep 100",
        ].join("\n"),
        async (binary) => {
          const startedAt = Date.now()
          const error = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.startTurn({
                cwd: process.cwd(),
                prompt: "Implement the issue.",
                model: "test/model",
                thinkingLevel: "test",
                timeout: "30 seconds",
              })
            }).pipe(
              Effect.provide(
                Opencode.layer({
                  binary,
                  startupTimeout: "200 millis",
                }).pipe(Layer.provide(BunServices.layer)),
              ),
              Effect.flip,
            ),
          )
          const elapsed = Date.now() - startedAt
          expect(error).toEqual(
            new AgentBackendStartupTimeoutError({
              cwd: process.cwd(),
              startupTimeoutMs: 200,
            }),
          )
          expect((await Bun.file(counterFile).text()).trim()).toBe("1")
          expect(elapsed).toBeLessThan(2_000)
        },
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("does not fail the run when onSessionId fails", async () => {
    await withExecutable(
      [
        `printf '%s\\n' '{"type":"step_start","sessionID":"ses_observer_fail"}'`,
        `printf '%s\\n' '{"type":"text","part":{"type":"text","text":"ok"}}'`,
      ].join("\n"),
      async (binary) => {
        await expect(
          Effect.runPromise(
            startTurn(binary, "2 seconds", () =>
              Effect.fail(new Error("observer boom") as never),
            ),
          ),
        ).resolves.toEqual({
          sessionId: "ses_observer_fail",
          assistantText: "ok",
        })
      },
    )
  })

  it("inspects V2 models when models --verbose is rejected", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "opencode-inspect-cwd-"))
    const invocationPath = join(cwd, "invocation")
    try {
      await withExecutable(
        [
          `printf '%s\\n' "$*" > ${JSON.stringify(invocationPath)}`,
          'pwd > "$PWD_FILE"',
          serveModelCatalog(
            catalogJson([
              {
                id: "grok-4.5",
                modelID: "grok-4.5",
                providerID: "xai",
                name: "Grok 4.5",
                enabled: true,
                variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
              },
              {
                id: "accounts/fireworks/models/deepseek-v4p1-flash",
                modelID: "accounts/fireworks/models/deepseek-v4p1-flash",
                providerID: "fireworks-ai",
                name: "DeepSeek V4.1 Flash",
                enabled: true,
                variants: [{ id: "low" }, { id: "high" }],
              },
              {
                id: "gpt-6.1-sol-ultrafast",
                modelID: "gpt-6.1-sol",
                providerID: "openai",
                name: "GPT-6.1 Sol Ultrafast",
                enabled: true,
                variants: [{ id: "max" }],
              },
              {
                id: "hidden",
                modelID: "hidden",
                providerID: "xai",
                name: "Hidden",
                enabled: false,
                variants: [{ id: "low" }],
              },
              {
                id: "empty-variants",
                modelID: "empty-variants",
                providerID: "xai",
                name: "",
                enabled: true,
                variants: [],
              },
            ]),
          ),
        ].join("\n"),
        async (binary) => {
          const result = await Effect.runPromise(
            Effect.gen(function* () {
              const backend = yield* AgentBackend
              return yield* backend.inspect({
                cwd,
                timeout: "2 seconds",
              })
            }).pipe(
              Effect.provide(
                Opencode.layer({
                  binary,
                  environment: {
                    XDG_CONFIG_HOME: cwd,
                    PWD_FILE: join(cwd, "pwd"),
                  },
                }).pipe(Layer.provide(BunServices.layer)),
              ),
            ),
          )

          expect(await Bun.file(invocationPath).text()).toContain(
            `--header x-opencode-directory:${encodeURIComponent(cwd)} get /api/model\n`,
          )
          expect((await Bun.file(join(cwd, "pwd")).text()).trim()).toBe(cwd)
          expect(result.backend).toEqual({
            id: "opencode",
            label: "OpenCode",
          })
          expect(result.models).toEqual([
            {
              id: "xai/grok-4.5",
              name: "Grok 4.5",
              thinkingLevels: ["low", "medium", "high"],
            },
            {
              id: "fireworks-ai/accounts/fireworks/models/deepseek-v4p1-flash",
              name: "DeepSeek V4.1 Flash",
              thinkingLevels: ["low", "high"],
            },
            {
              id: "openai/gpt-6.1-sol-ultrafast",
              name: "GPT-6.1 Sol Ultrafast",
              thinkingLevels: ["max"],
            },
            {
              id: "xai/empty-variants",
              thinkingLevels: [],
            },
          ])
        },
      )
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it("captures a V2 catalog larger than 64KB", async () => {
    const padding = "x".repeat(1200)
    const data = Array.from({ length: 55 }, (_, index) => ({
      id: `model-${index}`,
      modelID: `model-${index}`,
      providerID: "opencode",
      name: `Model ${index}`,
      enabled: true,
      variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      padding,
    }))
    data.push({
      id: "grok-4.5",
      modelID: "grok-4.5",
      providerID: "xai",
      name: "Grok 4.5",
      enabled: true,
      variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      padding,
    })
    const fullStdout = catalogJson(data)
    expect(Buffer.byteLength(fullStdout, "utf8")).toBeGreaterThan(64 * 1024)

    const directory = await mkdtemp(join(tmpdir(), "opencode-effect-test-"))
    const fixturePath = join(directory, "models.json")
    const binaryPath = join(directory, "opencode")
    try {
      await writeFile(fixturePath, fullStdout)
      await writeFile(
        binaryPath,
        [
          "#!/bin/sh",
          'if [ "$1" = "models" ]; then',
          "  echo 'ERROR Unrecognized flag: --verbose in command opencode models' >&2",
          "  exit 1",
          "fi",
          serveCatalog,
          readyPlugins,
          'if [ "$1" = "api" ] && [ "$7" = "/api/model" ]; then',
          `  cat ${JSON.stringify(fixturePath)}`,
          "  exit 0",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
      )
      await chmod(binaryPath, 0o700)

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.inspect({
            cwd: process.cwd(),
            timeout: "5 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary: binaryPath,
              environment: { ...process.env, XDG_CONFIG_HOME: directory },
            }).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )

      expect(result.models).toHaveLength(56)
      expect(
        result.models.find((entry) => entry.id === "xai/grok-4.5"),
      ).toEqual({
        id: "xai/grok-4.5",
        name: "Grok 4.5",
        thinkingLevels: ["low", "medium", "high"],
      })
      expect(result.models[0]).toEqual({
        id: "opencode/model-0",
        name: "Model 0",
        thinkingLevels: ["low", "medium", "high"],
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("preserves PATH and restart guidance when the OpenCode CLI is missing", async () => {
    const binary = join(tmpdir(), `opencode-missing-${Date.now()}`)
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const backend = yield* AgentBackend
        return yield* backend.inspect({ cwd: process.cwd() })
      }).pipe(
        Effect.provide(
          Opencode.layer({ binary }).pipe(Layer.provide(BunServices.layer)),
        ),
        Effect.flip,
      ),
    )
    expect(error).toBeInstanceOf(AgentBackendNotInstalledError)
    if (error instanceof AgentBackendNotInstalledError) {
      expect(error.binary).toBe(binary)
      expect(error.message).toContain("was not found on the Harness PATH")
      expect(error.message).toContain("restart the Harness")
    }
  })

  it("rejects OpenCode 1 before reading the model catalog", async () => {
    await withExecutable(
      [
        'if [ "$1" = "--version" ]; then echo 1.19.3; exit 0; fi',
        "echo spawned >&2; exit 9",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          Effect.gen(function* () {
            const backend = yield* AgentBackend
            return yield* backend.inspect({
              cwd: process.cwd(),
              timeout: "2 seconds",
            })
          }).pipe(
            Effect.provide(
              Opencode.layer({
                binary,
              }).pipe(Layer.provide(BunServices.layer)),
            ),
            Effect.flip,
          ),
        )

        expect(error).toBeInstanceOf(AgentBackendConfigError)
        if (error instanceof AgentBackendConfigError) {
          expect(error.message).toContain("OpenCode 2 is required")
        }
      },
    )
  })

  it("surfaces a stderr-only readiness failure as the inspect exit reason", async () => {
    await withExecutable(
      [
        serveCatalog,
        'if [ "$1" = "api" ]; then',
        "  printf 'Error: Configuration is invalid at /home/vscode/.config/opencode/opencode.jsonc\\n' >&2",
        "  printf '↳ Expected object | undefined, got [ … ] skills\\n' >&2",
        "  exit 1",
        "fi",
        "exit 1",
      ].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          Effect.gen(function* () {
            const backend = yield* AgentBackend
            return yield* backend.inspect({
              cwd: process.cwd(),
              timeout: "2 seconds",
            })
          }).pipe(
            Effect.provide(
              Opencode.layer({
                binary,
              }).pipe(Layer.provide(BunServices.layer)),
            ),
            Effect.flip,
          ),
        )

        expect(error).toBeInstanceOf(AgentBackendExitError)
        if (error instanceof AgentBackendExitError) {
          expect(error.exitCode).toBe(1)
          expect(error.message).toContain(
            "Configuration is invalid at /home/vscode/.config/opencode/opencode.jsonc",
          )
          expect(error.message).toContain("skills")
        }
      },
    )
  })

  it("fails when the V2 catalog is malformed or empty", async () => {
    const inspectError = (binary: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.inspect({
            cwd: process.cwd(),
            timeout: "2 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary,
            }).pipe(Layer.provide(BunServices.layer)),
          ),
          Effect.flip,
        ),
      )

    await withExecutable(
      serveModelCatalog(
        '{"location":{"directory":"/tmp"},"data":[{"id":"grok","variants":{"low":{}}}]}',
      ),
      async (binary) => {
        const malformed = await inspectError(binary)
        expect(malformed).toBeInstanceOf(AgentBackendConfigError)
        if (malformed instanceof AgentBackendConfigError) {
          expect(malformed.message).toContain("V2 /api/model envelope")
          expect(malformed.message).toContain("Recheck Agent Backend")
        }
      },
    )

    await withExecutable(
      serveModelCatalog('{"location":{"directory":"/tmp"},"data":[]}'),
      async (binary) => {
        const empty = await inspectError(binary)
        expect(empty).toBeInstanceOf(AgentBackendConfigError)
        if (empty instanceof AgentBackendConfigError) {
          expect(empty.message).toBe(OPENCODE_CATALOG_EMPTY_MESSAGE)
        }
      },
    )
  })

  it("fails catalog inspection when the V2 CLI times out", async () => {
    await withExecutable(
      [serveCatalog, "sleep 5", "exit 0"].join("\n"),
      async (binary) => {
        const error = await Effect.runPromise(
          Effect.gen(function* () {
            const backend = yield* AgentBackend
            return yield* backend.inspect({
              cwd: process.cwd(),
              timeout: "200 millis",
            })
          }).pipe(
            Effect.provide(
              Opencode.layer({
                binary,
              }).pipe(Layer.provide(BunServices.layer)),
            ),
            Effect.flip,
          ),
        )

        expect(error).toBeInstanceOf(AgentBackendTimeoutError)
        if (error instanceof AgentBackendTimeoutError) {
          expect(error.cwd).toBe(process.cwd())
          // The CLI receives the budget remaining in the readiness window.
          expect(error.timeoutMs).toBeGreaterThan(0)
          expect(error.timeoutMs).toBeLessThanOrEqual(200)
        }
      },
    )
  })
})
