import { resolvePlaywrightLiveE2eRun } from "../e2e/support/playwright-live-e2e-run.ts"
import { expect, test } from "bun:test"

test("rejects invalid UI-history worker counts before starting the Harness", () => {
  for (const value of ["0", "-1", "1.5", "auto"]) {
    expect(() =>
      resolvePlaywrightLiveE2eRun({
        E2E_UI_HISTORY: "1",
        PLAYWRIGHT_WORKERS: value,
      }),
    ).toThrow(/PLAYWRIGHT_WORKERS/)
  }
})
