import { it } from "vitest"

// Bun 1.5 rejects even reading it.only in CI. @effect/vitest reads it when
// building it.effect and it.live, so reject calls instead of property access.
if (process.env.CI && process.env.CI !== "false") {
  Object.defineProperty(it, "only", {
    value() {
      throw new Error("Focused tests are disabled in CI")
    },
  })
}
