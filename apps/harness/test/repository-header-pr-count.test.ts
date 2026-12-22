import { readFileSync } from "node:fs"
import { join } from "node:path"
import { openPullRequestCountPresentation } from "../src/repositories-query.js"
import { describe, expect, test } from "bun:test"

const homeSource = () =>
  readFileSync(join(import.meta.dir, "../src/home-page-content.tsx"), "utf8")

const repositoriesQuerySource = () =>
  readFileSync(join(import.meta.dir, "../src/repositories-query.ts"), "utf8")

describe("repository header pull request count", () => {
  test.each(["github", "gitlab"] as const)(
    "%s distinguishes unavailable from a saved zero",
    (forge) => {
      const present = (savedPullRequestCount: number | null) =>
        openPullRequestCountPresentation({ forge, savedPullRequestCount })
      expect(present(null)).toEqual({
        label: "Open pull requests unavailable",
        display: "—",
      })
      expect(present(0)).toEqual({
        label: "0 open pull requests",
        display: "0",
      })
      expect(present(1)).toEqual({ label: "1 open pull request", display: "1" })
      expect(present(9)).toEqual({
        label: "9 open pull requests",
        display: "9",
      })
    },
  )

  test("Azure DevOps retains its zero display", () => {
    expect(
      openPullRequestCountPresentation({
        forge: "azure-devops",
        savedPullRequestCount: null,
      }).display,
    ).toBe("0")
  })

  test("Repos selects only the saved count with the repository list", () => {
    const source = repositoriesQuerySource()
    expect(source).toContain("savedPullRequestCount: true")
    expect(source).not.toContain("pullRequestCount: true")
    expect(source).not.toContain("pullRequestCountObservation:")
    expect(homeSource()).not.toContain("pullRequestCountObservation:")
  })

  test("header renders the count immediately after the repository name", () => {
    const source = homeSource()
    const titleIndex = source.indexOf("title={pullRequestCountLabel}")
    expect(titleIndex).toBeGreaterThan(-1)
    // Count sits in the same h2 as the repository name link.
    const headerStart = source.lastIndexOf("<h2", titleIndex)
    const headerEnd = source.indexOf("</h2>", titleIndex)
    expect(headerStart).toBeGreaterThan(-1)
    expect(headerEnd).toBeGreaterThan(titleIndex)
    const header = source.slice(headerStart, headerEnd)
    const nameInHeader = header.indexOf("{repositoryLabel}")
    const countInHeader = header.indexOf("{pullRequestCountDisplay}")
    expect(nameInHeader).toBeGreaterThan(-1)
    expect(countInHeader).toBeGreaterThan(nameInHeader)
    expect(header).toContain('className="sr-only"')
    expect(header).toContain("{pullRequestCountLabel}")
    expect(header).toContain('aria-hidden="true"')
    expect(header).toContain("ui.repoCardPrCount")
  })
})
