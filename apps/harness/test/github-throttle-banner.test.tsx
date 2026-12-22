import { Window } from "happy-dom"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { GitHubThrottleBanner } from "../src/github-throttle-banner.js"
import { describe, expect, test } from "bun:test"

describe("GitHubThrottleBanner", () => {
  test("renders the throttle deadline and clears when it is absent", () => {
    const visible = renderToStaticMarkup(
      <GitHubThrottleBanner retryAtMs={Date.parse("2026-08-07T12:00:00Z")} />,
    )

    expect(visible).toContain('role="alert"')
    expect(visible).toContain("GitHub")
    expect(visible).toContain("GitHub is throttling Harness requests until")
    expect(
      renderToStaticMarkup(<GitHubThrottleBanner retryAtMs={null} />),
    ).toBe("")
  })

  test("disappears after the deadline and shows a later one", async () => {
    const globals = globalThis as unknown as Record<string, unknown>
    const keys = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const
    const previous = keys.map((key) => [key, globals[key]] as const)
    const window = new Window()
    globals.window = window
    globals.document = window.document
    globals.IS_REACT_ACT_ENVIRONMENT = true
    const container = window.document.createElement(
      "div",
    ) as unknown as HTMLElement
    const root = createRoot(container)
    const render = (retryAtMs: number) =>
      act(async () =>
        root.render(<GitHubThrottleBanner retryAtMs={retryAtMs} />),
      )
    try {
      await render(Date.now() + 100)
      expect(container.textContent).toContain("GitHub is throttling")
      await act(() => Bun.sleep(150))
      expect(container.textContent).toBe("")
      await render(Date.now() + 60_000)
      expect(container.textContent).toContain("GitHub is throttling")
    } finally {
      await act(async () => root.unmount())
      window.close()
      for (const [key, value] of previous) globals[key] = value
    }
  })
})
