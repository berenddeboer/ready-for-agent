import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
  KEYMAXXER_HUMAN_DIALOG_TIMEOUT_MS,
  KEYMAXXER_SIDECAR_URL_PREFIX,
  type KeymaxxerUpstreamClient,
  MAX_UNLOCK_ATTEMPTS,
  isWrongPassphraseResult,
  mcpToolCallTimeoutMs,
  startKeymaxxerFacade,
} from "../src/index.js"
import { describe, expect, test } from "bun:test"

const listResult = (
  secrets: Array<{ name: string; provider?: string; account?: string }> = [
    { name: "DEMO", provider: "github", account: "acme/widgets" },
  ],
) => ({
  content: [{ type: "text", text: JSON.stringify(secrets) }],
})

const wrongPassphraseResult = () => ({
  content: [{ type: "text", text: "error: wrong passphrase." }],
  isError: true as const,
})

const runOkResult = () => ({
  content: [
    {
      type: "text",
      text: "exit_code: 0\n--- stdout ---\nok\n--- stderr ---\n",
    },
  ],
})

const mockUpstream = (
  secrets: Array<{ name: string; provider?: string; account?: string }> = [
    { name: "DEMO", provider: "github", account: "acme/widgets" },
  ],
): KeymaxxerUpstreamClient => ({
  callTool: async ({ name }) => {
    if (name === "keymaxxer_list") {
      return listResult(secrets)
    }
    if (name === "keymaxxer_run") {
      return runOkResult()
    }
    return { content: [{ type: "text", text: "ok" }] }
  },
  close: async () => {},
})

const connectClient = async (url: string) => {
  const client = new Client({ name: "test", version: "0.0.0" })
  const transport = new StreamableHTTPClientTransport(new URL(url))
  await client.connect(transport)
  return { client, transport }
}

const toolText = (result: { content?: unknown }): string =>
  Array.isArray(result.content)
    ? result.content
        .map((item: unknown) =>
          typeof item === "object" &&
          item !== null &&
          "text" in item &&
          typeof item.text === "string"
            ? item.text
            : "",
        )
        .join("\n")
    : ""

describe("Keymaxxer MCP facade security surface", () => {
  test("rejects Origin, wrong path, and has no health route", async () => {
    const bootstrap: string[] = []
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => mockUpstream(),
      onBootstrapUrl: (url) => bootstrap.push(url),
      log: () => {},
    })

    try {
      expect(bootstrap).toHaveLength(1)
      expect(bootstrap[0]).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]+\/mcp$/,
      )

      const origin = await fetch(facade.url, {
        headers: { origin: "http://evil.example" },
      })
      expect(origin.status).toBe(403)

      const wrongPath = await fetch(
        `http://127.0.0.1:${facade.port}/not-the-capability/mcp`,
      )
      expect(wrongPath.status).toBe(404)

      const health = await fetch(`http://127.0.0.1:${facade.port}/health`)
      expect(health.status).toBe(404)

      const root = await fetch(`http://127.0.0.1:${facade.port}/`)
      expect(root.status).toBe(404)
    } finally {
      await facade.stop()
    }
  })

  test("serves the four Keymaxxer tools to concurrent MCP clients on one upstream", async () => {
    let upstreamSpawns = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => {
        upstreamSpawns += 1
        return mockUpstream()
      },
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const [a, b] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        const [toolsA, toolsB] = await Promise.all([
          a.client.listTools(),
          b.client.listTools(),
        ])
        const namesA = toolsA.tools.map((tool) => tool.name).sort()
        const namesB = toolsB.tools.map((tool) => tool.name).sort()
        expect(namesA).toEqual([
          "keymaxxer_add",
          "keymaxxer_list",
          "keymaxxer_run",
        ])
        expect(namesB).toEqual(namesA)

        await Promise.all([
          a.client.callTool({ name: "keymaxxer_list", arguments: {} }),
          b.client.callTool({ name: "keymaxxer_list", arguments: {} }),
        ])
        expect(upstreamSpawns).toBe(1)
      } finally {
        await a.transport.close()
        await b.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("starts a fresh keyholder after the current keyholder fails", async () => {
    let upstreamSpawns = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => {
        upstreamSpawns += 1
        if (upstreamSpawns === 1) {
          return {
            callTool: async () => {
              throw new Error("keyholder exited")
            },
            close: async () => {},
          }
        }
        return mockUpstream()
      },
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const failed = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(failed.isError).toBe(true)

        const result = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(result.isError).not.toBe(true)
        expect(upstreamSpawns).toBe(2)
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("prints a single bootstrap line prefix for harness capture", async () => {
    let written = ""
    const originalWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      written +=
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
      return true
    }) as typeof process.stdout.write

    try {
      const facade = await startKeymaxxerFacade({
        host: "127.0.0.1",
        port: 0,
        createUpstream: async () => mockUpstream(),
        log: () => {},
      })
      try {
        expect(written).toContain(
          `${KEYMAXXER_SIDECAR_URL_PREFIX}${facade.url}`,
        )
      } finally {
        await facade.stop()
      }
    } finally {
      process.stdout.write = originalWrite
    }
  })

  test("retries unlock probe after wrong passphrase then continues the original operation", async () => {
    const calls: string[] = []
    let listAttempts = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          calls.push(name)
          if (name === "keymaxxer_list") {
            listAttempts += 1
            if (listAttempts === 1) return wrongPassphraseResult()
            return listResult()
          }
          if (name === "keymaxxer_run") return runOkResult()
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const result = await connection.client.callTool({
          name: "keymaxxer_run",
          arguments: {
            command: "true",
            secrets: ["DEMO"],
          },
        })
        expect(result.isError).not.toBe(true)
        expect(toolText(result)).toContain("exit_code: 0")
        // Unlock probe (fail + success) then the original run — no generic re-run.
        expect(calls).toEqual([
          "keymaxxer_list",
          "keymaxxer_list",
          "keymaxxer_run",
        ])
        expect(listAttempts).toBe(2)
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("returns an actionable error after exhausted unlock retries", async () => {
    let listAttempts = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") {
            listAttempts += 1
            return wrongPassphraseResult()
          }
          throw new Error(`unexpected tool ${name}`)
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const result = await connection.client.callTool({
          name: "keymaxxer_run",
          arguments: {
            command: "true",
            secrets: ["DEMO"],
          },
        })
        expect(result.isError).toBe(true)
        expect(toolText(result)).toMatch(
          /vault unlock failed after 3 attempts/i,
        )
        expect(toolText(result).toLowerCase()).toContain("wrong passphrase")
        expect(listAttempts).toBe(MAX_UNLOCK_ATTEMPTS)
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("allows concurrent keymaxxer_list while keymaxxer_run waits on approval", async () => {
    let releaseApproval!: () => void
    const approvalGate = new Promise<void>((resolve) => {
      releaseApproval = resolve
    })
    let runStarted = false
    let listDuringApproval = 0
    const runStartedSignal = Promise.withResolvers<void>()

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") {
            if (runStarted) listDuringApproval += 1
            return listResult()
          }
          if (name === "keymaxxer_run") {
            runStarted = true
            runStartedSignal.resolve()
            await approvalGate
            return runOkResult()
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const [runner, lister] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        // Establish unlocked state first so list can bypass the dialog lane.
        const unlock = await lister.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(unlock.isError).not.toBe(true)

        const runPromise = runner.client.callTool({
          name: "keymaxxer_run",
          arguments: {
            command: "true",
            secrets: ["DEMO"],
          },
        })

        await runStartedSignal.promise

        const listStarted = Date.now()
        const listResultCall = await lister.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        const listElapsedMs = Date.now() - listStarted

        expect(listResultCall.isError).not.toBe(true)
        expect(listDuringApproval).toBe(1)
        // List must complete while run is still blocked on approval.
        expect(listElapsedMs).toBeLessThan(500)

        releaseApproval()
        const runResult = await runPromise
        expect(runResult.isError).not.toBe(true)
      } finally {
        await runner.transport.close()
        await lister.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("shares one unlock probe across concurrent first operations", async () => {
    let listAttempts = 0
    let unlockHold!: () => void
    const unlockGate = new Promise<void>((resolve) => {
      unlockHold = resolve
    })
    const firstListStarted = Promise.withResolvers<void>()

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") {
            listAttempts += 1
            if (listAttempts === 1) firstListStarted.resolve()
            await unlockGate
            return listResult()
          }
          if (name === "keymaxxer_run") return runOkResult()
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const [a, b] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        const runA = a.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        const runB = b.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        await firstListStarted.promise
        // Still gated on unlock — concurrent waiters must not start a second probe.
        expect(listAttempts).toBe(1)
        unlockHold()
        const [resultA, resultB] = await Promise.all([runA, runB])
        expect(resultA.isError).not.toBe(true)
        expect(resultB.isError).not.toBe(true)
        // One shared unlock list, then two runs (serialized on dialog lane).
        expect(listAttempts).toBe(1)
      } finally {
        await a.transport.close()
        await b.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("re-probes unlock before run when unlockObserved was cleared after ensureUnlocked", async () => {
    const calls: string[] = []
    let runCalls = 0
    let releaseFirstRun!: () => void
    const firstRunGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve
    })
    const firstRunStarted = Promise.withResolvers<void>()

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          calls.push(name)
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") {
            runCalls += 1
            if (runCalls === 1) {
              firstRunStarted.resolve()
              await firstRunGate
              throw new Error("keyholder exited mid-run")
            }
            return runOkResult()
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const [a, b] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        // Establish unlocked state so both runs skip the outer ensureUnlocked.
        await a.client.callTool({ name: "keymaxxer_list", arguments: {} })
        const listAfterUnlock = calls.filter(
          (c) => c === "keymaxxer_list",
        ).length

        const runA = a.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        await firstRunStarted.promise

        // Second run is past ensureUnlocked (still unlocked) and queues on the
        // dialog lane behind the first run. When the first throws, unlock is
        // cleared; the second must re-probe with list before keymaxxer_run.
        const runB = b.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })

        // Let B enqueue on the dialog lane before A fails and clears unlock.
        await Bun.sleep(50)
        releaseFirstRun()

        const [resultA, resultB] = await Promise.all([runA, runB])
        expect(resultA.isError).toBe(true)
        expect(resultB.isError).not.toBe(true)
        expect(toolText(resultB)).toContain("exit_code: 0")

        const listAfter = calls.filter((c) => c === "keymaxxer_list").length
        expect(listAfter).toBeGreaterThan(listAfterUnlock)
        // Final successful path is list re-probe then run (not bare run).
        const lastList = calls.lastIndexOf("keymaxxer_list")
        const lastRun = calls.lastIndexOf("keymaxxer_run")
        expect(lastList).toBeGreaterThan(-1)
        expect(lastRun).toBeGreaterThan(lastList)
      } finally {
        await a.transport.close()
        await b.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("does not return unlock list payload as keymaxxer_run result after unlock", async () => {
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") return runOkResult()
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const result = await connection.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        expect(result.isError).not.toBe(true)
        // Run result shape, not the unlock probe's secret metadata list JSON.
        expect(toolText(result)).toContain("exit_code: 0")
        expect(toolText(result)).not.toContain('"name":"DEMO"')
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("re-enters unlock path after wrong-passphrase list once unlocked", async () => {
    let listCalls = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") {
            listCalls += 1
            // First list unlocks; second simulates idle re-lock wrong passphrase.
            if (listCalls === 1) return listResult()
            if (listCalls === 2) return wrongPassphraseResult()
            return listResult()
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const unlocked = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(unlocked.isError).not.toBe(true)

        const locked = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(locked.isError).toBe(true)

        // After wrong passphrase, a subsequent list should re-probe unlock.
        const again = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(again.isError).not.toBe(true)
        expect(listCalls).toBe(3)
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("probes unlock with keymaxxer_list before the first keymaxxer_run", async () => {
    const calls: string[] = []
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          calls.push(name)
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") return runOkResult()
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        await connection.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        expect(calls).toEqual(["keymaxxer_list", "keymaxxer_run"])
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("does not spam operator-interaction lines for successful post-unlock runs", async () => {
    const logs: string[] = []
    const burst = 8
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => mockUpstream(),
      onBootstrapUrl: () => {},
      log: (message) => {
        logs.push(message)
      },
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const unlock = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(unlock.isError).not.toBe(true)
        expect(
          logs.filter((line) => line.includes("waiting for vault unlock")),
        ).toHaveLength(1)

        const results = await Promise.all(
          Array.from({ length: burst }, () =>
            connection.client.callTool({
              name: "keymaxxer_run",
              arguments: { command: "true", secrets: ["DEMO"] },
            }),
          ),
        )
        for (const result of results) {
          expect(result.isError).not.toBe(true)
          expect(toolText(result)).toContain("exit_code: 0")
        }

        const interactionLines = logs.filter(
          (line) =>
            /may require operator interaction/i.test(line) ||
            /waiting for secret-use approval/i.test(line) ||
            /operator interaction/i.test(line),
        )
        expect(interactionLines).toEqual([])
        // Unlock probe stays visible; successful runs may log dialog-lane queue wait
        // only — never secret names, capability URLs, or operator-interaction spam.
        const facadeLines = logs.filter((line) => line.startsWith("[facade]"))
        expect(facadeLines[0]).toBe("[facade] waiting for vault unlock")
        for (const line of facadeLines.slice(1)) {
          expect(line).toMatch(
            /^\[facade\] waiting for dialog lane \(keymaxxer_run\)$/,
          )
          expect(line).not.toMatch(/DEMO|secret|\/mcp|capabilit/i)
        }
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("mcpToolCallTimeoutMs covers the dialog budget and run child timeout", () => {
    expect(KEYMAXXER_HUMAN_DIALOG_TIMEOUT_MS).toBeGreaterThanOrEqual(300_000)
    expect(mcpToolCallTimeoutMs("keymaxxer_list")).toBe(
      KEYMAXXER_HUMAN_DIALOG_TIMEOUT_MS,
    )
    expect(mcpToolCallTimeoutMs("keymaxxer_add")).toBe(
      KEYMAXXER_HUMAN_DIALOG_TIMEOUT_MS,
    )
    expect(mcpToolCallTimeoutMs("keymaxxer_run", { timeoutMs: 5_000 })).toBe(
      KEYMAXXER_HUMAN_DIALOG_TIMEOUT_MS + 5_000,
    )
    // Child timeout is independent: MCP wait is dialog + child, not child alone.
    expect(
      mcpToolCallTimeoutMs("keymaxxer_run", { timeoutMs: 1_000 }),
    ).toBeGreaterThan(1_000)
  })

  test("cancelling a waiter before the dialog lane never invokes upstream later", async () => {
    let runCalls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const firstStarted = Promise.withResolvers<void>()
    const logs: string[] = []

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") {
            runCalls += 1
            if (runCalls === 1) {
              firstStarted.resolve()
              await firstGate
            }
            return runOkResult()
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: (message) => {
        logs.push(message)
      },
    })

    try {
      const [holder, waiter] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        await holder.client.callTool({ name: "keymaxxer_list", arguments: {} })

        const firstRun = holder.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        await firstStarted.promise

        const abort = new AbortController()
        const secondRun = waiter.client.callTool(
          {
            name: "keymaxxer_run",
            arguments: { command: "echo cancelled", secrets: ["DEMO"] },
          },
          undefined,
          { signal: abort.signal },
        )

        // Wait until the second caller is known to be queued on the dialog lane.
        for (let i = 0; i < 50; i++) {
          if (
            logs.some((line) =>
              line.includes("waiting for dialog lane (keymaxxer_run)"),
            )
          ) {
            break
          }
          await Bun.sleep(10)
        }
        expect(
          logs.some((line) =>
            line.includes("waiting for dialog lane (keymaxxer_run)"),
          ),
        ).toBe(true)
        expect(runCalls).toBe(1)

        abort.abort()
        await expect(secondRun).rejects.toBeDefined()

        // Give the facade a tick to drop the waiter before releasing the lane.
        await Bun.sleep(30)
        releaseFirst()
        const firstResult = await firstRun
        expect(firstResult.isError).not.toBe(true)

        // Cancelled waiter must never have launched upstream after the holder finished.
        expect(runCalls).toBe(1)
      } finally {
        await holder.transport.close()
        await waiter.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  /**
   * A keyholder that prompts for a secret until it is allowed for the session,
   * then runs the command in a real shell, as Keymaxxer does.
   */
  const promptingKeyholder = (
    allow: "once" | "session",
    list: () => Promise<
      Awaited<ReturnType<KeymaxxerUpstreamClient["callTool"]>>
    > = async () => listResult(),
  ) => {
    const approved = new Set<string>()
    const prompts: Array<{ secret: string; answer: () => void }> = []
    let open = 0
    let maxOpen = 0
    const upstream: KeymaxxerUpstreamClient = {
      callTool: async ({ name, arguments: args }) => {
        if (name === "keymaxxer_list") return list()
        if (name === "keymaxxer_add") {
          await new Promise<void>((resolve) =>
            prompts.push({ secret: String(args.name), answer: resolve }),
          )
          return { content: [{ type: "text", text: "Stored" }] }
        }
        const secret = String((args.secrets as string[])[0])
        if (!approved.has(secret)) {
          open += 1
          maxOpen = Math.max(maxOpen, open)
          await new Promise<void>((resolve) =>
            prompts.push({ secret, answer: resolve }),
          )
          open -= 1
          if (allow === "session") approved.add(secret)
        }
        const proc = Bun.spawn(["/bin/sh", "-c", String(args.command)], {
          stdout: "pipe",
        })
        const stdout = await new Response(proc.stdout).text()
        const exitCode = await proc.exited
        return {
          content: [
            {
              type: "text",
              text: `exit_code: ${exitCode}\n--- stdout ---\n${stdout}\n--- stderr ---\n`,
            },
          ],
          isError: exitCode !== 0,
        }
      },
      close: async () => {},
    }
    return { approved, prompts, upstream, maxOpen: () => maxOpen }
  }

  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10)
    expect(condition()).toBe(true)
  }

  const withKeyholder = async (
    upstream: KeymaxxerUpstreamClient,
    use: (
      run: (
        secret: string,
        command: string,
        signal?: AbortSignal,
      ) => Promise<string>,
      logs: string[],
    ) => Promise<void>,
  ) => {
    const logs: string[] = []
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => upstream,
      onBootstrapUrl: () => {},
      log: (message) => {
        logs.push(message)
      },
    })
    try {
      const { client, transport } = await connectClient(facade.url)
      try {
        await use(
          async (secret, command, signal) =>
            toolText(
              await client.callTool(
                {
                  name: "keymaxxer_run",
                  arguments: { command, secrets: [secret] },
                },
                undefined,
                { signal },
              ),
            ),
          logs,
        )
      } finally {
        await transport.close()
      }
    } finally {
      await facade.stop()
    }
  }

  const NOTICE_MS = 100

  /** A Sidecar whose waiting prompt, notifications and logs are observable. */
  const withWatchedKeyholder = async (
    upstream: KeymaxxerUpstreamClient,
    use: (sidecar: {
      call: (name: string, args?: Record<string, unknown>) => Promise<string>
      waiting: () => Promise<string | null>
      notifications: string[]
      logs: string[]
    }) => Promise<void>,
  ) => {
    const notifications: string[] = []
    const logs: string[] = []
    const facade = await startKeymaxxerFacade({
      createUpstream: async () => upstream,
      onBootstrapUrl: () => {},
      log: (message) => logs.push(message),
      notify: (message) => notifications.push(message),
      promptNoticeDelayMs: NOTICE_MS,
    })
    try {
      const { client, transport } = await connectClient(facade.url)
      try {
        await use({
          call: async (name, args = {}) =>
            toolText(await client.callTool({ name, arguments: args })),
          waiting: async () => {
            const response = await fetch(
              facade.url.replace(/mcp$/, "waiting-prompt"),
            )
            const body = (await response.json()) as { message: string | null }
            return body.message
          },
          notifications,
          logs,
        })
      } finally {
        await transport.close()
      }
    } finally {
      await facade.stop()
    }
  }

  test("reports each unanswered approval once, naming only the repository", async () => {
    const keyholder = promptingKeyholder("once", async () =>
      listResult([
        { name: "REPO_A", provider: "github", account: "acme/widgets" },
        { name: "LINEAR", provider: "linear", account: "workspace" },
      ]),
    )
    await withWatchedKeyholder(
      keyholder.upstream,
      async ({ call, waiting, notifications, logs }) => {
        // Still running long after the notice delay once it is approved.
        const first = call("keymaxxer_run", {
          command: "sleep 0.5; echo private-output",
          secrets: ["REPO_A"],
        })
        await until(() => notifications.length === 1)
        expect(notifications[0]).toContain(
          "approve a command for acme/widgets.",
        )
        expect(await waiting()).toBe(notifications[0] as string)

        // Queued behind the open prompt, so it has no prompt of its own yet.
        const second = call("keymaxxer_run", {
          command: "echo private-output",
          secrets: ["LINEAR"],
        })
        await Bun.sleep(NOTICE_MS * 2)
        expect(notifications).toHaveLength(1)

        keyholder.prompts[0]?.answer()
        await until(() => notifications.length === 2)
        expect(notifications[1]).toContain("approve a command.")
        expect(await waiting()).toBe(notifications[1] as string)
        keyholder.prompts[1]?.answer()
        await second
        expect(await waiting()).toBeNull()
        await first
        expect(notifications).toHaveLength(2)
        expect([...notifications, ...logs].join("\n")).not.toMatch(
          /private-output|REPO_A|LINEAR|workspace/,
        )
      },
    )
  })

  test("a slow command that started without a prompt is never reported", async () => {
    const keyholder = promptingKeyholder("session")
    keyholder.approved.add("REPO_A")
    await withWatchedKeyholder(
      keyholder.upstream,
      async ({ call, waiting, notifications }) => {
        const slow = call("keymaxxer_run", {
          command: "sleep 0.5",
          secrets: ["REPO_A"],
        })
        await Bun.sleep(NOTICE_MS * 3)
        expect(await waiting()).toBeNull()
        await slow
        expect(notifications).toEqual([])
      },
    )
  })

  test("reports every unlock prompt, and clears when unlocking fails", async () => {
    const answers: Array<
      (result: Awaited<ReturnType<KeymaxxerUpstreamClient["callTool"]>>) => void
    > = []
    const keyholder = promptingKeyholder(
      "session",
      () => new Promise((resolve) => answers.push(resolve)),
    )
    await withWatchedKeyholder(
      keyholder.upstream,
      async ({ call, waiting, notifications }) => {
        const failed = call("keymaxxer_list")
        await until(() => notifications.length === 1)
        expect(notifications[0]).toContain("unlock the vault.")
        expect(await waiting()).toBe(notifications[0] as string)

        // A wrong passphrase opens a second prompt.
        answers[0]?.(wrongPassphraseResult())
        await until(() => notifications.length === 2)
        answers[1]?.({
          content: [{ type: "text", text: "error: no passphrase provided" }],
          isError: true,
        })
        await failed
        expect(await waiting()).toBeNull()
      },
    )
  })

  test("reports a prompt to add a secret", async () => {
    const keyholder = promptingKeyholder("session")
    await withWatchedKeyholder(
      keyholder.upstream,
      async ({ call, waiting, notifications }) => {
        const added = call("keymaxxer_add", {
          name: "NEW",
          provider: "github",
          account: "acme/widgets",
        })
        await until(() => notifications.length === 1)
        expect(await waiting()).toContain("add a secret for acme/widgets.")
        keyholder.prompts[0]?.answer()
        await added
        expect(await waiting()).toBeNull()
      },
    )
  })

  test("the waiting prompt needs the capability and refuses browsers", async () => {
    const facade = await startKeymaxxerFacade({
      createUpstream: async () => mockUpstream(),
      onBootstrapUrl: () => {},
      log: () => {},
    })
    try {
      const url = facade.url.replace(/mcp$/, "waiting-prompt")
      expect((await fetch(url)).status).toBe(200)
      expect(
        (await fetch(`http://127.0.0.1:${facade.port}/wrong/waiting-prompt`))
          .status,
      ).toBe(404)
      expect(
        (await fetch(url, { headers: { origin: "http://evil.example" } }))
          .status,
      ).toBe(403)
    } finally {
      await facade.stop()
    }
  })

  test("a fast approved command finishes while a slow one is still running", async () => {
    const keyholder = promptingKeyholder("session")
    keyholder.approved.add("REPO_A").add("REPO_B")
    await withKeyholder(keyholder.upstream, async (run) => {
      let slowDone = false
      const slow = run("REPO_A", "sleep 1; echo slow; exit 3").then((text) => {
        slowDone = true
        return text
      })
      expect(await run("REPO_B", "echo fast")).toContain("fast")
      expect(slowDone).toBe(false)
      const text = await slow
      expect(text).toContain("exit_code: 3")
      expect(text).toContain("slow")
    })
  })

  test.each(["once", "session"] as const)(
    "never shows two approval prompts at once (allow %s)",
    async (allow) => {
      const keyholder = promptingKeyholder(allow)
      await withKeyholder(keyholder.upstream, async (run, logs) => {
        const first = run("REPO_A", "sleep 0.5; echo first")
        await until(() => keyholder.prompts.length === 1)
        const second = run("REPO_B", "echo second")
        await until(() =>
          logs.some((line) => line.includes("waiting for dialog lane")),
        )
        expect(keyholder.prompts).toHaveLength(1)

        // The second prompt opens once the first command starts, not ends.
        let firstDone = false
        void first.then(() => {
          firstDone = true
        })
        keyholder.prompts[0]?.answer()
        await until(() => keyholder.prompts.length === 2)
        expect(firstDone).toBe(false)
        keyholder.prompts[1]?.answer()
        expect(await second).toContain("second")
        expect(await first).toContain("first")

        const again = run("REPO_A", "echo again")
        if (allow === "once") {
          await until(() => keyholder.prompts.length === 3)
          keyholder.prompts[2]?.answer()
        }
        expect(await again).toContain("again")
        expect(keyholder.prompts).toHaveLength(allow === "once" ? 3 : 2)
        expect(keyholder.maxOpen()).toBe(1)
      })
    },
  )

  test("cancelling one waiter keeps the operations queued behind it", async () => {
    const keyholder = promptingKeyholder("once")
    await withKeyholder(keyholder.upstream, async (run, logs) => {
      const waiting = () =>
        logs.filter((line) => line.includes("waiting for dialog lane")).length
      const first = run("REPO_A", "echo first")
      await until(() => keyholder.prompts.length === 1)
      const abort = new AbortController()
      const cancelled = run("REPO_B", "echo cancelled", abort.signal)
      await until(() => waiting() === 1)
      const last = run("REPO_C", "echo last")
      await until(() => waiting() === 2)

      abort.abort()
      await expect(cancelled).rejects.toBeDefined()
      await Bun.sleep(30)
      keyholder.prompts[0]?.answer()
      expect(await first).toContain("first")
      await until(() => keyholder.prompts.length === 2)
      expect(keyholder.prompts[1]?.secret).toBe("REPO_C")
      keyholder.prompts[1]?.answer()
      expect(await last).toContain("last")
    })
  })

  test("cancelling one session does not cancel another session's in-flight run", async () => {
    let runCalls = 0
    let releaseRun!: () => void
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve
    })
    const runStarted = Promise.withResolvers<void>()

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") {
            runCalls += 1
            runStarted.resolve()
            await runGate
            return runOkResult()
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const [runner, other] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        await other.client.callTool({ name: "keymaxxer_list", arguments: {} })

        const runPromise = runner.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        await runStarted.promise
        expect(runCalls).toBe(1)

        // Closing another session must not abort the runner's upstream work.
        await other.transport.close()

        // Metadata remains available on a fresh session while run is held.
        const observer = await connectClient(facade.url)
        try {
          const listWhileRun = await observer.client.callTool({
            name: "keymaxxer_list",
            arguments: {},
          })
          expect(listWhileRun.isError).not.toBe(true)
          expect(toolText(listWhileRun)).toContain("DEMO")
        } finally {
          await observer.transport.close()
        }

        releaseRun()
        const runResult = await runPromise
        expect(runResult.isError).not.toBe(true)
        expect(runCalls).toBe(1)
      } finally {
        await runner.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("cancel after upstream forward does not replay the run", async () => {
    let runCalls = 0
    let releaseRun!: () => void
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve
    })
    const runStarted = Promise.withResolvers<void>()

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") {
            runCalls += 1
            runStarted.resolve()
            await runGate
            return runOkResult()
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })

        const abort = new AbortController()
        const runPromise = connection.client.callTool(
          {
            name: "keymaxxer_run",
            arguments: { command: "true", secrets: ["DEMO"] },
          },
          undefined,
          { signal: abort.signal },
        )
        await runStarted.promise
        expect(runCalls).toBe(1)

        // Cancel after forward: upstream may finish without delivering a result.
        abort.abort()
        await expect(runPromise).rejects.toBeDefined()

        releaseRun()
        // Allow the orphaned upstream call to settle without a second launch.
        await Bun.sleep(30)
        expect(runCalls).toBe(1)

        // Shared vault session remains usable (unlock/approvals not cleared).
        const after = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(after.isError).not.toBe(true)
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("queue wait, execution failure, and timeout diagnostics are distinct", async () => {
    const logs: string[] = []
    let runCalls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const firstStarted = Promise.withResolvers<void>()

    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") return listResult()
          if (name === "keymaxxer_run") {
            runCalls += 1
            if (runCalls === 1) {
              firstStarted.resolve()
              await firstGate
              return runOkResult()
            }
            if (runCalls === 2) {
              const timeoutError = Object.assign(
                new Error("Request timed out"),
                {
                  code: -32001,
                },
              )
              throw timeoutError
            }
            throw new Error("keyholder crashed")
          }
          return { content: [{ type: "text", text: "ok" }] }
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: (message) => {
        logs.push(message)
      },
    })

    try {
      const [a, b] = await Promise.all([
        connectClient(facade.url),
        connectClient(facade.url),
      ])
      try {
        await a.client.callTool({ name: "keymaxxer_list", arguments: {} })

        const first = a.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        await firstStarted.promise

        const second = b.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        for (let i = 0; i < 50; i++) {
          if (logs.some((line) => line.includes("waiting for dialog lane"))) {
            break
          }
          await Bun.sleep(10)
        }
        releaseFirst()
        await first
        const timedOut = await second
        expect(timedOut.isError).toBe(true)
        expect(toolText(timedOut)).toMatch(/timed out/i)

        const crashed = await a.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
        })
        expect(crashed.isError).toBe(true)
        expect(toolText(crashed)).toMatch(/failed/i)

        expect(
          logs.some((line) => line.includes("waiting for dialog lane")),
        ).toBe(true)
        expect(logs.some((line) => line.includes("timed out"))).toBe(true)
        expect(logs.some((line) => line.includes("execution failed"))).toBe(
          true,
        )
        for (const line of logs) {
          expect(line).not.toMatch(
            /DEMO|secret value|capability|Authorization|exit_code/i,
          )
        }
      } finally {
        await a.transport.close()
        await b.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("dispatches a run before its deadline and cancels it from the deadline on", async () => {
    const deadline = 10_000
    let now = 0
    let runCalls = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      now: () => now,
      createUpstream: async () => ({
        callTool: async ({ name }) => {
          if (name === "keymaxxer_list") return listResult()
          runCalls += 1
          return runOkResult()
        },
        close: async () => {},
      }),
      onBootstrapUrl: () => {},
      log: () => {},
    })
    try {
      const { client, transport } = await connectClient(facade.url)
      const run = () =>
        client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "true", secrets: ["DEMO"] },
          _meta: { "ready-for-agent/deadlineMs": deadline },
        })
      try {
        now = deadline - 1
        expect((await run()).isError).not.toBe(true)
        expect(runCalls).toBe(1)
        now = deadline
        expect(toolText(await run())).toContain("request cancelled")
        expect(runCalls).toBe(1)
      } finally {
        await transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("does not replay a side-effecting request after transport failure", async () => {
    let upstreamSpawns = 0
    let runCalls = 0
    const facade = await startKeymaxxerFacade({
      host: "127.0.0.1",
      port: 0,
      createUpstream: async () => {
        upstreamSpawns += 1
        if (upstreamSpawns === 1) {
          return {
            callTool: async ({ name }) => {
              if (name === "keymaxxer_list") return listResult()
              runCalls += 1
              throw new Error("keyholder exited mid-run")
            },
            close: async () => {},
          }
        }
        return {
          callTool: async ({ name }) => {
            if (name === "keymaxxer_list") return listResult()
            runCalls += 1
            return runOkResult()
          },
          close: async () => {},
        }
      },
      onBootstrapUrl: () => {},
      log: () => {},
    })

    try {
      const connection = await connectClient(facade.url)
      try {
        const failed = await connection.client.callTool({
          name: "keymaxxer_run",
          arguments: { command: "echo once", secrets: ["DEMO"] },
        })
        expect(failed.isError).toBe(true)
        // Unlock probe + one failed run on the first keyholder.
        expect(runCalls).toBe(1)
        expect(upstreamSpawns).toBe(1)

        const recovered = await connection.client.callTool({
          name: "keymaxxer_list",
          arguments: {},
        })
        expect(recovered.isError).not.toBe(true)
        expect(upstreamSpawns).toBe(2)
        // Recovery list does not re-run the failed side-effecting command.
        expect(runCalls).toBe(1)
      } finally {
        await connection.transport.close()
      }
    } finally {
      await facade.stop()
    }
  })

  test("isWrongPassphraseResult detects Keymaxxer unlock text", () => {
    expect(isWrongPassphraseResult(wrongPassphraseResult())).toBe(true)
    expect(
      isWrongPassphraseResult({
        content: [{ type: "text", text: "error: no vault found." }],
        isError: true,
      }),
    ).toBe(false)
    expect(
      isWrongPassphraseResult({
        content: [{ type: "text", text: "error: wrong passphrase." }],
      }),
    ).toBe(false)
  })
})
