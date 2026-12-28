import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Window } from "happy-dom"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { KeymaxxerPromptBanner } from "../src/keymaxxer-prompt-banner.js"
import { expect, test } from "bun:test"

test("shows the waiting prompt until it is answered or can't be read", async () => {
  const globals = globalThis as unknown as Record<string, unknown>
  const keys = [
    "window",
    "document",
    "fetch",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const
  const previous = keys.map((key) => [key, globals[key]] as const)
  const window = new Window({ url: "http://localhost/" })
  let respond = () => Response.json({ data: { keymaxxerWaitingPrompt: null } })
  globals.window = window
  globals.document = window.document
  globals.fetch = async () => respond()
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const client = new QueryClient()
  const container = window.document.createElement(
    "div",
  ) as unknown as HTMLElement
  const root = createRoot(container)
  const read = () =>
    act(async () => {
      await client.refetchQueries()
      await Bun.sleep(5)
    })
  const message = "Keymaxxer is waiting for you to unlock the vault."
  const waiting = () =>
    Response.json({ data: { keymaxxerWaitingPrompt: message } })
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <KeymaxxerPromptBanner />
        </QueryClientProvider>,
      ),
    )
    await read()
    expect(container.textContent).toBe("")

    const answered = respond
    respond = waiting
    await read()
    expect(container.textContent).toContain(message)
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    respond = answered
    await read()
    expect(container.textContent).toBe("")

    respond = waiting
    await read()
    expect(container.textContent).toContain(message)
    respond = () => new Response("down", { status: 503 })
    await read()
    expect(container.textContent).toBe("")
  } finally {
    await act(async () => root.unmount())
    client.clear()
    window.close()
    for (const [key, value] of previous) globals[key] = value
  }
})
