import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import {
  AgentBackendConfigError,
  AgentBackendTimeoutError,
} from "@ready-for-agent/agent-backend"
import { settleModelCatalog } from "../src/lib/catalog-settle.js"
import { OPENCODE_CATALOG_EMPTY_MESSAGE } from "../src/lib/parse-model-catalog.js"
import { describe, expect, test } from "bun:test"

const plugins = (status: string) => ({
  stdout: JSON.stringify({
    data: [{ id: "opencode.config.provider", state: { status } }],
  }),
})
const catalog = (...ids: string[]) => ({
  stdout: JSON.stringify({
    location: { directory: "/tmp" },
    data: ids.map((id) => ({
      id,
      modelID: id,
      providerID: "test",
      name: id,
      enabled: true,
      variants: [],
    })),
  }),
})

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))

describe("settleModelCatalog", () => {
  test("polls every 150 ms until the provider is active", async () => {
    const reads: Array<readonly [string, number]> = []
    await run(
      Effect.gen(function* () {
        const settling = yield* settleModelCatalog({
          settleWindowMs: 5_000,
          read: (path, timeout) =>
            Effect.sync(() => {
              reads.push([path, Duration.toMillis(timeout)])
              if (path === "/api/model") return catalog("model")
              return plugins(reads.length < 3 ? "loading" : "active")
            }),
        }).pipe(Effect.forkChild)
        yield* TestClock.adjust("299 millis")
        expect(reads).toHaveLength(2)
        yield* TestClock.adjust("1 millis")
        expect((yield* Fiber.join(settling)).kind).toBe("ok")
      }),
    )
    // Each read gets what is left of the window.
    expect(reads).toEqual([
      ["/api/plugin", 5_000],
      ["/api/plugin", 4_850],
      ["/api/plugin", 4_700],
      ["/api/model", 4_700],
    ])
  })

  test.each([
    ["the provider never activates", "loading", "did not become ready"],
    ["the catalog stays empty", "active", OPENCODE_CATALOG_EMPTY_MESSAGE],
  ])("fails once the window closes when %s", async (_, status, message) => {
    await run(
      Effect.gen(function* () {
        const settling = yield* settleModelCatalog({
          settleWindowMs: 300,
          read: (path) =>
            Effect.succeed(
              path === "/api/plugin" ? plugins(status) : catalog(),
            ),
        }).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("299 millis")
        expect(settling.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 millis")
        const error = yield* Fiber.join(settling)
        expect(error).toBeInstanceOf(AgentBackendConfigError)
        expect(error.message).toContain(message)
      }),
    )
  })

  test("a timeout after an empty catalog still reports the empty catalog", async () => {
    let pluginReads = 0
    await run(
      Effect.gen(function* () {
        const settling = yield* settleModelCatalog({
          settleWindowMs: 1_000,
          read: (path) => {
            if (path === "/api/model") return Effect.succeed(catalog())
            pluginReads += 1
            return pluginReads === 1
              ? Effect.succeed(plugins("active"))
              : Effect.fail(
                  new AgentBackendTimeoutError({ cwd: "/tmp", timeoutMs: 850 }),
                )
          },
        }).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust("150 millis")
        expect((yield* Fiber.join(settling)).message).toBe(
          OPENCODE_CATALOG_EMPTY_MESSAGE,
        )
      }),
    )
  })
})
