// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createRoot } from "react-dom/client"
import { expect, test, vi } from "vitest"
import { SessionUsageDialog } from "../src/session-usage-dialog.js"

test("Claude replaces the tail with its live session and restores it on disconnect", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const node = document.createElement("div")
  const root = createRoot(node)
  const queryKey = ["claudeSessionUrl", "wi-claude", "local-session"]
  const url = "https://claude.ai/code/session_example"
  const session = {
    backend: { id: "claude", label: "Claude Code" },
    id: "local-session",
    availability: "AVAILABLE",
    agentTurnTailSupported: true,
  }
  let connected = false
  client.setQueryData(queryKey, "https://claude.ai/code/session_stale")
  let usageReads = 0
  vi.stubGlobal(
    "fetch",
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.body).includes("claudeSessionUrl"))
        return Response.json({
          data: { claudeSessionUrl: connected ? url : null },
        })
      usageReads++
      return Response.json({ data: { session } })
    },
  )
  const link = () => node.querySelector("a")
  const actions = () =>
    [
      ...(node.querySelector("table")?.parentElement?.nextElementSibling
        ?.children ?? []),
    ].map((action) => action.textContent)
  try {
    root.render(
      <QueryClientProvider client={client}>
        <SessionUsageDialog
          workItemId="wi-claude"
          sessionId={null}
          open
          onClose={() => {}}
        />
      </QueryClientProvider>,
    )
    await vi.waitFor(() => expect(actions()).toEqual(["Show tail", "Close"]))
    expect(link()).toBeNull()
    connected = true
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() =>
      expect(actions()).toEqual(["Open in Claude", "Close"]),
    )
    expect(link()?.href).toBe(url)
    expect(link()?.target).toBe("_blank")
    expect(link()?.rel).toContain("noopener")
    connected = false
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => expect(actions()).toEqual(["Show tail", "Close"]))
    expect(link()).toBeNull()
    expect(usageReads).toBe(1)
  } finally {
    root.unmount()
    vi.unstubAllGlobals()
    client.clear()
    vi.useRealTimers()
  }
})
