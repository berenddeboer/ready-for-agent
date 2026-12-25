// @vitest-environment happy-dom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, test, vi } from "vitest"
import { RemoteStatisticsPanel } from "../src/statistics-remote.js"

const empty = {
  microvmCount: 0,
  unknownTimeCount: 0,
  unknownCostCount: 0,
  runningMs: 0,
  suspendedMs: 0,
  estimatedCostUsd: 0,
  grossSavingsUsd: 0,
  completedCount: 0,
  completedUnknownCostCount: 0,
  averageCostUsd: null,
}

const render = (data: typeof empty | Record<string, number | null>) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const node = document.createElement("div")
  const root = createRoot(node)
  act(() =>
    root.render(
      <RemoteStatisticsPanel
        query={{ data: { ...empty, ...data }, error: null, isError: false }}
      />,
    ),
  )
  const text = (node.textContent ?? "").replaceAll("\u00a0", " ")
  act(() => root.unmount())
  vi.unstubAllGlobals()
  return text
}

test("remote statistics tell unknown, partial, zero and empty apart", () => {
  expect(render(empty)).toContain("No remote execution in these dates.")

  const partial = render({
    microvmCount: 3,
    unknownCostCount: 1,
    runningMs: 3_600_000,
    estimatedCostUsd: 0.254952,
  })
  expect(partial).toContain("Estimated AWS spendAt least USD 0.255")
  expect(partial).toContain("1 of 3 MicroVMs unknown")
  expect(partial).toContain("Running time1h")
  expect(partial).toContain("Suspended time0s")
  expect(partial).toContain(
    "Average per completed Work Item—No remote Work Item completed in these dates",
  )
  expect(partial).toMatch(/Burst usage, snapshot.*data transfer are excluded/)

  const unknown = render({
    microvmCount: 1,
    unknownCostCount: 1,
    estimatedCostUsd: null,
    grossSavingsUsd: null,
    completedCount: 1,
    completedUnknownCostCount: 1,
  })
  expect(unknown).toContain("Estimated AWS spendUnknown")
  expect(unknown).toContain("Average per completed Work ItemUnknown")
})
