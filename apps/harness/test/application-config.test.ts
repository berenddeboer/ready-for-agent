import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  loadApplicationConfig,
  loadPort,
} from "../src/server/application-config.js"

describe("harness application config", () => {
  it.effect("loads the host tool cwd from the supplied environment", () =>
    Effect.gen(function* () {
      const config = yield* loadApplicationConfig({
        HOME: "/home/operator",
        // Set by an installation that used Keymaxxer.
        KEYMAXXER_SIDECAR_URL: "http://127.0.0.1:6057/cap/mcp",
      })
      expect(config).toEqual({ hostToolCwd: "/home/operator" })
    }),
  )

  it.effect("loads and validates the production port", () =>
    Effect.gen(function* () {
      expect(yield* loadPort({})).toBe(6056)
      expect(yield* loadPort({ PORT: "4300" })).toBe(4300)

      for (const value of ["0", "1.5", "65536", "not-a-port"]) {
        const exit = yield* Effect.exit(loadPort({ PORT: value }))
        expect(exit._tag).toBe("Failure")
      }
    }),
  )
})
