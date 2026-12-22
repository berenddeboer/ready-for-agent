import { renderToStaticMarkup } from "react-dom/server"
import { GitHubAuthBanner } from "../src/github-auth-banner.js"
import { expect, test } from "bun:test"

test("shows the remediation in a persistent status region", () => {
  const message = "GitHub authentication failed — run gh auth login."
  const shown = renderToStaticMarkup(<GitHubAuthBanner message={message} />)
  const cleared = renderToStaticMarkup(<GitHubAuthBanner message={null} />)
  expect(shown).toContain(message)
  expect(cleared).not.toContain(message)
  expect(cleared).toContain('role="status"')
})
