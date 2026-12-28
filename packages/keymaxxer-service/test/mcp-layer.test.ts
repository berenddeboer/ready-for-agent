import { Cause, Effect, Option } from "effect"
import {
  KeymaxxerService,
  type KeymaxxerToolClient,
  findGitHubToken,
  isKeymaxxerAvailable,
  keymaxxerEnvironment,
  keymaxxerMcpCommand,
  mcpKeymaxxerLayer,
} from "../src/index.js"
import { describe, expect, test } from "bun:test"

const textResult = (text: string, isError = false) => ({
  content: [{ type: "text", text }],
  isError,
})

describe("MCP Keymaxxer layer", () => {
  test("caches hits and refreshes misses", async () => {
    let listCalls = 0
    const client: KeymaxxerToolClient = {
      callTool: async ({ name }) => {
        expect(name).toBe("keymaxxer_list")
        listCalls += 1
        return textResult(
          JSON.stringify(
            listCalls === 1
              ? [{ name: "EXISTING_SECRET" }]
              : [{ name: "EXISTING_SECRET" }, { name: "LATER_SECRET" }],
          ),
        )
      },
      close: async () => {},
    }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        const existing = yield* keymaxxer.hasSecret("EXISTING_SECRET")
        const existingAgain = yield* keymaxxer.hasSecret("EXISTING_SECRET")
        const later = yield* keymaxxer.hasSecret("LATER_SECRET")
        return { existing, existingAgain, later }
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(result).toEqual({
      existing: true,
      existingAgain: true,
      later: true,
    })
    expect(listCalls).toBe(2)
  })

  test("finds a secret by provider and account metadata", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          JSON.stringify([
            {
              name: "GITHUB_TOKEN_PROCESSFOCUS_MONOREPO",
              provider: "github",
              account: "processfocus/monorepo",
            },
          ]),
        ),
      close: async () => {},
    }

    const name = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* keymaxxer.findSecret({
          provider: "GitHub",
          account: "ProcessFocus/Monorepo",
        })
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(name).toBe("GITHUB_TOKEN_PROCESSFOCUS_MONOREPO")
  })

  test("GitHub requires exact name and ownership, independently for each repository", async () => {
    const expected = "GITHUB_TOKEN_PROCESSFOCUS_MONOREPO"
    const unrelated = "PF_MONOREPO_READ_TOKEN"
    const account = "processfocus/monorepo"
    let names: string[] = []
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          JSON.stringify([
            ...names.map((name) => ({ name, provider: "github", account })),
            {
              name: "GITHUB_TOKEN_FOO_BAR_BAZ",
              provider: "github",
              account: "foo-bar/baz",
            },
          ]),
        ),
      close: async () => {},
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const vault = yield* KeymaxxerService
        for (const entries of [
          [],
          [unrelated],
          [expected.toLowerCase()],
          [unrelated, expected],
          [expected],
        ]) {
          names = entries
          expect(yield* findGitHubToken(vault, account)).toBe(
            entries.includes(expected) ? expected : null,
          )
          expect(yield* findGitHubToken(vault, "foo-bar/baz")).toBe(
            "GITHUB_TOKEN_FOO_BAR_BAZ",
          )
          expect(yield* findGitHubToken(vault, "foo/bar-baz")).toBeNull()
        }
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )
  })

  test("finds multiple secrets with one vault listing", async () => {
    let listCalls = 0
    const client: KeymaxxerToolClient = {
      callTool: async () => {
        listCalls += 1
        return textResult(
          JSON.stringify([
            { name: "FIRST_TOKEN", provider: "github", account: "acme/one" },
            { name: "SECOND_TOKEN", provider: "github", account: "acme/two" },
          ]),
        )
      },
      close: async () => {},
    }

    const names = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* keymaxxer.findSecrets([
          { provider: "github", account: "acme/one" },
          { provider: "github", account: "acme/two" },
          { provider: "github", account: "acme/missing" },
        ])
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(names).toEqual(["FIRST_TOKEN", "SECOND_TOKEN", null])
    expect(listCalls).toBe(1)
  })

  test("refreshes metadata before each secret lookup", async () => {
    let listCalls = 0
    const client: KeymaxxerToolClient = {
      callTool: async () => {
        listCalls += 1
        return textResult(
          JSON.stringify([
            {
              name: listCalls === 1 ? "OLD_TOKEN" : "RENAMED_TOKEN",
              provider: "github",
              account: "acme/widgets",
            },
          ]),
        )
      },
      close: async () => {},
    }

    const names = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        const first = yield* keymaxxer.findSecret({
          provider: "github",
          account: "acme/widgets",
        })
        const second = yield* keymaxxer.findSecret({
          provider: "github",
          account: "acme/widgets",
        })
        return [first, second]
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(names).toEqual(["OLD_TOKEN", "RENAMED_TOKEN"])
    expect(listCalls).toBe(2)
  })

  test("rejects multiple secrets for the same provider and account", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          JSON.stringify([
            {
              name: "FIRST_TOKEN",
              provider: "github",
              account: "acme/widgets",
            },
            {
              name: "SECOND_TOKEN",
              provider: "github",
              account: "acme/widgets",
            },
          ]),
        ),
      close: async () => {},
    }

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* Effect.exit(
          keymaxxer.findSecret({
            provider: "github",
            account: "acme/widgets",
          }),
        )
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(exit._tag).toBe("Failure")
  })

  test("refreshes user-edited metadata after add and treats cancellation as false", async () => {
    const calls: string[] = []
    let added = false
    const client: KeymaxxerToolClient = {
      callTool: async ({ arguments: input, name }) => {
        calls.push(name)
        if (name === "keymaxxer_list") {
          return textResult(
            JSON.stringify(
              added
                ? [
                    {
                      name: "EDITED_SECRET",
                      provider: "github",
                      account: "edited/repository",
                    },
                  ]
                : [],
            ),
          )
        }
        if (input.name === "CANCELLED_SECRET") {
          return textResult("Secret entry cancelled", true)
        }
        added = true
        return textResult("Secret saved")
      },
      close: async () => {},
    }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        yield* keymaxxer.initialize
        const wasAdded = yield* keymaxxer.addSecret({
          name: "SUGGESTED_SECRET",
          provider: "github",
          account: "suggested/repository",
        })
        const actualName = yield* keymaxxer.findSecret({
          provider: "github",
          account: "edited/repository",
        })
        const cancelled = yield* keymaxxer.addSecret({
          name: "CANCELLED_SECRET",
        })
        return { wasAdded, actualName, cancelled }
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(result).toEqual({
      wasAdded: true,
      actualName: "EDITED_SECRET",
      cancelled: false,
    })
    expect(calls).toEqual([
      "keymaxxer_list",
      "keymaxxer_add",
      "keymaxxer_list",
      "keymaxxer_list",
      "keymaxxer_add",
    ])
  })

  test("returns non-zero command results with separate output streams", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          "exit_code: 7\n--- stdout ---\nmachine output\n--- stderr ---\ndiagnostic",
        ),
      close: async () => {},
    }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* keymaxxer.runWithSecrets({
          command: "gh issue list",
          cwd: "/tmp",
          secrets: ["GITHUB_TOKEN_REPOSITORY"],
          timeoutMs: 1_000,
        })
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(result).toEqual({
      exitCode: 7,
      stdout: "machine output",
      stderr: "diagnostic",
    })
  })

  test("decodes isError non-zero runs even when stderr contains failed or timed out", async () => {
    // Keymaxxer sets isError for exitCode !== 0 while still returning a run
    // payload. Soft MCP diagnostics must not steal ordinary command failures.
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          "exit_code: 1\n--- stdout ---\n\n--- stderr ---\ncommand failed: request timed out\n",
          true,
        ),
      close: async () => {},
    }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* keymaxxer.runWithSecrets({
          command: "false",
          cwd: "/tmp",
          secrets: ["A_SECRET"],
          timeoutMs: 1_000,
        })
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "command failed: request timed out\n",
    })
  })

  test("maps facade soft timeout diagnostics without decoding as a command result", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          "error: keymaxxer keymaxxer_run timed out waiting for the keyholder",
          true,
        ),
      close: async () => {},
    }

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* Effect.exit(
          keymaxxer.runWithSecrets({
            command: "true",
            cwd: "/tmp",
            secrets: ["A_SECRET"],
            timeoutMs: 1_000,
          }),
        )
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause))
      expect(error).toMatchObject({
        _tag: "KeymaxxerError",
        operation: "runWithSecrets",
      })
      expect(String((error as { message?: string }).message ?? error)).toMatch(
        /timed out/i,
      )
    }
  })

  test("prefers structured command results", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () => ({
        content: [{ type: "text", text: "ambiguous legacy output" }],
        structuredContent: {
          exitCode: 3,
          stdout: "structured stdout",
          stderr: "structured stderr",
        },
      }),
      close: async () => {},
    }

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* keymaxxer.runWithSecrets({
          command: "false",
          cwd: "/tmp",
          secrets: ["A_SECRET"],
          timeoutMs: 1,
        })
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(result).toEqual({
      exitCode: 3,
      stdout: "structured stdout",
      stderr: "structured stderr",
    })
  })

  test("fails safely when legacy stream delimiters are ambiguous", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () =>
        textResult(
          "exit_code: 0\n--- stdout ---\nok\n--- stderr ---\nfirst\n--- stderr ---\nsecond",
        ),
      close: async () => {},
    }

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* Effect.exit(
          keymaxxer.runWithSecrets({
            command: "printf output",
            cwd: "/tmp",
            secrets: ["A_SECRET"],
            timeoutMs: 1,
          }),
        )
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(exit._tag).toBe("Failure")
  })

  test("fails invalid tool output and closes the MCP client", async () => {
    let closed = false
    const client: KeymaxxerToolClient = {
      callTool: async () => textResult("not a command result"),
      close: async () => {
        closed = true
      },
    }

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* Effect.exit(
          keymaxxer.runWithSecrets({
            command: "false",
            cwd: "/tmp",
            secrets: ["A_SECRET"],
            timeoutMs: 1,
          }),
        )
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(exit._tag).toBe("Failure")
    expect(closed).toBe(true)
  })

  test.each([
    [
      "error: Denied: use of A_SECRET was not approved by the user.",
      "denied by the operator",
    ],
    ["error: Unknown secret(s): A_SECRET.", "unknown secret"],
    ["error: vault unlock failed after 3 attempts", "vault is locked"],
    ["error: no vault found. Run `keymaxxer init` first.", "no vault found"],
    [
      "error: this vault uses an external key — set KEYMAXXER_MASTER_KEY.",
      "vault needs KEYMAXXER_MASTER_KEY",
    ],
    [
      "error: KEYMAXXER_MASTER_KEY must be 64 hex characters.",
      "KEYMAXXER_MASTER_KEY is malformed",
    ],
    ["error: something with sensitive text", "unrecognized Keymaxxer error"],
  ])("gives a safe reason for a refused command: %s", async (text, reason) => {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* Effect.flip(
          keymaxxer.runWithSecrets({
            command: "true",
            cwd: "/tmp",
            secrets: ["A_SECRET"],
            timeoutMs: 1,
          }),
        )
      }).pipe(
        Effect.provide(
          mcpKeymaxxerLayer({
            createClient: async () => ({
              callTool: async () => textResult(text, true),
              close: async () => {},
            }),
          }),
        ),
      ),
    )
    expect(error.reason).toBe(reason)
    expect(error.message).toBe("Keymaxxer returned an invalid command result")
  })

  test("does not turn list failures into missing secrets", async () => {
    const client: KeymaxxerToolClient = {
      callTool: async () => textResult("vault unavailable", true),
      close: async () => {},
    }

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const keymaxxer = yield* KeymaxxerService
        return yield* Effect.exit(keymaxxer.hasSecret("A_SECRET"))
      }).pipe(
        Effect.provide(mcpKeymaxxerLayer({ createClient: async () => client })),
      ),
    )

    expect(exit._tag).toBe("Failure")
  })
})

describe("MCP process configuration", () => {
  test("removes Forge token variables from the child environment", () => {
    expect(
      keymaxxerEnvironment({
        GITHUB_TOKEN: "generic",
        GITHUB_TOKEN_OWNER_REPO: "repository",
        GITLAB_TOKEN: "generic-gitlab",
        GITLAB_TOKEN_GROUP_PROJECT: "repository-gitlab",
        GITLAB_TOKENPROJECT: "repository-gitlab-without-separator",
        HOME: "/home/test",
      }),
    ).toEqual({ HOME: "/home/test" })
  })

  test("uses Bun for an existing source Keymaxxer entrypoint", () => {
    expect(
      keymaxxerMcpCommand(
        { KEYMAXXER_ENTRYPOINT: "/custom/keymaxxer/index.ts" },
        (path) => path === "/custom/keymaxxer/index.ts",
        () => false,
      ),
    ).toEqual({
      command: "bun",
      args: ["/custom/keymaxxer/index.ts", "serve"],
    })
  })

  test("executes a valid executable KEYMAXXER_ENTRYPOINT directly", () => {
    expect(
      keymaxxerMcpCommand(
        { KEYMAXXER_ENTRYPOINT: "/usr/local/bin/keymaxxer" },
        (path) => path === "/usr/local/bin/keymaxxer",
        (path) => path === "/usr/local/bin/keymaxxer",
      ),
    ).toEqual({
      command: "/usr/local/bin/keymaxxer",
      args: ["serve"],
    })
  })

  test("uses keymaxxer on PATH when entrypoint is unset", () => {
    expect(
      keymaxxerMcpCommand(
        {},
        () => true,
        () => false,
      ),
    ).toEqual({
      command: "keymaxxer",
      args: ["serve"],
    })
  })

  test("never selects a hardcoded contrib filesystem path", () => {
    const contrib =
      "/home/berend/src/contrib/keymaxxer/packages/cli/src/index.ts"
    expect(
      keymaxxerMcpCommand(
        {},
        (path) => path === contrib,
        () => false,
      ),
    ).toEqual({
      command: "keymaxxer",
      args: ["serve"],
    })
  })

  test("falls back to PATH when entrypoint is set but missing", () => {
    expect(
      keymaxxerMcpCommand(
        { KEYMAXXER_ENTRYPOINT: "/missing/keymaxxer" },
        () => false,
        () => false,
      ),
    ).toEqual({
      command: "keymaxxer",
      args: ["serve"],
    })
  })

  test("reports Keymaxxer unavailable when no entrypoint or binary exists", () => {
    expect(
      isKeymaxxerAvailable(
        {},
        () => false,
        () => false,
      ),
    ).toBe(false)
  })

  test("reports Keymaxxer unavailable when a binary is on PATH but no vault exists", () => {
    expect(
      isKeymaxxerAvailable(
        { HOME: "/home/operator" },
        () => false,
        () => true,
      ),
    ).toBe(false)
  })

  test("reports Keymaxxer unavailable when ENTRYPOINT exists but no vault exists", () => {
    expect(
      isKeymaxxerAvailable(
        {
          HOME: "/home/operator",
          KEYMAXXER_ENTRYPOINT: "/custom/keymaxxer/index.ts",
        },
        (path) => path === "/custom/keymaxxer/index.ts",
        () => false,
      ),
    ).toBe(false)
  })

  test("reports Keymaxxer available when a vault and PATH binary exist", () => {
    expect(
      isKeymaxxerAvailable(
        { HOME: "/home/operator" },
        (path) => path === "/home/operator/.keymaxxer/vault.db",
        () => true,
      ),
    ).toBe(true)
  })

  test("reports Keymaxxer available when a vault and ENTRYPOINT exist", () => {
    expect(
      isKeymaxxerAvailable(
        {
          HOME: "/home/operator",
          KEYMAXXER_ENTRYPOINT: "/custom/keymaxxer/index.ts",
        },
        (path) =>
          path === "/custom/keymaxxer/index.ts" ||
          path === "/home/operator/.keymaxxer/vault.db",
        () => false,
      ),
    ).toBe(true)
  })

  test("reports Keymaxxer available when KEYMAXXER_DB_DIR has a vault", () => {
    expect(
      isKeymaxxerAvailable(
        { KEYMAXXER_DB_DIR: "/var/keymaxxer", HOME: "/home/operator" },
        (path) => path === "/var/keymaxxer/vault.db",
        () => true,
      ),
    ).toBe(true)
  })

  test("does not fall back to HOME when KEYMAXXER_DB_DIR is set without a vault", () => {
    expect(
      isKeymaxxerAvailable(
        { KEYMAXXER_DB_DIR: "/var/empty", HOME: "/home/operator" },
        (path) => path === "/home/operator/.keymaxxer/vault.db",
        () => true,
      ),
    ).toBe(false)
  })

  test("reports Keymaxxer available from an XDG vault directory", () => {
    expect(
      isKeymaxxerAvailable(
        { XDG_CONFIG_HOME: "/xdg", HOME: "/home/operator" },
        (path) =>
          path === "/xdg/keymaxxer" || path === "/xdg/keymaxxer/vault.db",
        () => true,
      ),
    ).toBe(true)
  })

  test("falls back to a HOME vault when the XDG keymaxxer directory is absent", () => {
    expect(
      isKeymaxxerAvailable(
        { XDG_CONFIG_HOME: "/xdg", HOME: "/home/operator" },
        (path) =>
          path === "/xdg" || path === "/home/operator/.keymaxxer/vault.db",
        () => true,
      ),
    ).toBe(true)
  })
})
