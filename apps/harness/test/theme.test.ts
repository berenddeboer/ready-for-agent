import { runInNewContext } from "node:vm"
import {
  THEME_BOOTSTRAP_SCRIPT,
  oppositeTheme,
  parseThemeSearch,
  themeToggleLabel,
  withThemePin,
} from "../src/theme"
import { describe, expect, test } from "bun:test"

describe("theme plumbing", () => {
  test.each([
    ["?theme=dark", false, "dark"],
    ["?theme=light", true, "light"],
    ["?theme=nope", true, "dark"],
    ["", true, "dark"],
    ["", false, "light"],
  ] as const)(
    "bootstraps %s with prefers-dark %s",
    (search, prefersDark, expected) => {
      const attributes = new Map<string, string>()
      runInNewContext(THEME_BOOTSTRAP_SCRIPT, {
        URLSearchParams,
        location: { search },
        window: {
          matchMedia: (query: string) => ({
            matches: query === "(prefers-color-scheme: dark)" && prefersDark,
          }),
        },
        document: {
          documentElement: {
            setAttribute: (key: string, value: string) =>
              attributes.set(key, value),
          },
        },
      })
      expect(attributes.get("data-theme")).toBe(expected)
    },
  )

  test("parseThemeSearch accepts only light|dark", () => {
    expect(parseThemeSearch({ theme: "dark" })).toEqual({ theme: "dark" })
    expect(parseThemeSearch({ theme: "light" })).toEqual({ theme: "light" })
    expect(parseThemeSearch({ theme: "nope" })).toEqual({})
    expect(parseThemeSearch({})).toEqual({})
  })

  test("withThemePin preserves other search keys", () => {
    expect(withThemePin({ page: 2 }, "dark")).toEqual({
      page: 2,
      theme: "dark",
    })
  })

  test("toggle label is the target theme", () => {
    expect(themeToggleLabel("light")).toBe("Dark")
    expect(themeToggleLabel("dark")).toBe("Light")
    expect(oppositeTheme("light")).toBe("dark")
    expect(oppositeTheme("dark")).toBe("light")
  })
})
