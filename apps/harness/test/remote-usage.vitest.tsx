// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createRoot } from "react-dom/client"
import { expect, test, vi } from "vitest"
import { RemoteBadge } from "../src/remote-badge.js"
import { RemoteUsageProvider } from "../src/remote-usage-dialog.js"

test("the Remote badge tells unknown figures from zero and stays open across lanes", async () => {
  const unknown = {
    runningMs: null,
    suspendedMs: null,
    estimatedCostUsd: null,
    grossSavingsUsd: null,
  }
  const attempt = {
    region: "ap-southeast-2",
    architecture: "ARM_64",
    vcpus: 2,
    memoryMiB: 4096,
  }
  const priced = {
    runningMs: 3_600_000,
    suspendedMs: 0,
    estimatedCostUsd: 0.254952,
    grossSavingsUsd: 0,
  }
  const remoteUsage = {
    ...priced,
    attempts: [
      {
        ...attempt,
        id: "lost",
        state: null,
        remainingLifetimeMs: null,
        hourlyRateUsd: null,
        ...unknown,
      },
      {
        ...attempt,
        id: "live",
        state: "RUNNING",
        remainingLifetimeMs: 25_200_000,
        hourlyRateUsd: 0.254952,
        ...priced,
      },
    ],
  }
  vi.stubGlobal("fetch", async () => Response.json({ data: { remoteUsage } }))
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const node = document.createElement("div")
  const root = createRoot(node)
  try {
    const renderIn = (lane: string) =>
      root.render(
        <QueryClientProvider client={client}>
          <RemoteUsageProvider>
            <ul key={lane} data-lane={lane}>
              <RemoteBadge workItem={{ id: "wi-1", remote: true }} />
            </ul>
          </RemoteUsageProvider>
        </QueryClientProvider>,
      )
    document.body.append(node)
    renderIn("build")
    await vi.waitFor(() => expect(node.querySelector("button")).not.toBeNull())
    node.querySelector("button")?.click()
    const tables = () =>
      [...document.querySelectorAll("dialog table")].map((table) =>
        Object.fromEntries(
          [...table.querySelectorAll("tr")].map((row) => [
            row.querySelector("th")?.textContent,
            row.querySelector("td")?.textContent?.replaceAll("\u00a0", " "),
          ]),
        ),
      )
    await vi.waitFor(() => expect(tables()).toHaveLength(3))
    expect(tables()).toMatchObject([
      {
        "Running time": "At least 1h",
        "Suspended time": "At least 0s",
        "Estimated baseline compute": "At least USD 0.255",
        "Estimated gross suspension savings": "At least USD 0.00",
      },
      {
        Provider: "AWS Lambda MicroVMs",
        "MicroVM state": "RUNNING",
        "Remaining lifetime": "7h",
        "Suspended time": "0s",
        "Estimated gross suspension savings": "USD 0.00",
      },
      {
        "MicroVM state": "Not confirmed by AWS",
        "Remaining lifetime": "Unknown",
        "Running time": "Unknown",
        "Estimated baseline compute": "Unknown",
      },
    ])
    expect(document.querySelector("dialog")?.textContent).toMatch(
      /Burst usage, snapshot.*data transfer are excluded/,
    )

    renderIn("review")
    await vi.waitFor(() =>
      expect(node.querySelector("[data-lane='review']")).not.toBeNull(),
    )
    expect(document.querySelector("dialog")?.open).toBe(true)
    expect(tables()).toHaveLength(3)

    window.dispatchEvent(new PopStateEvent("popstate"))
    await vi.waitFor(() => expect(document.querySelector("dialog")).toBeNull())
  } finally {
    root.unmount()
    node.remove()
    vi.unstubAllGlobals()
    client.clear()
  }
})
