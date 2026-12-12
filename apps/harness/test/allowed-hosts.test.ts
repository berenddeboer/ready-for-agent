import {
  parseAllowedHosts,
  parseAllowedHostsFlagFromArgv,
} from "../src/server/allowed-hosts.ts"
import { describe, expect, test } from "bun:test"

describe("parseAllowedHosts", () => {
  test("trims entries, ignores blanks, and preserves Vite suffix patterns", () => {
    expect(parseAllowedHosts(" harness.example, , .ts.net, ")).toEqual([
      "harness.example",
      ".ts.net",
    ])
  })

  test("adds no hosts when unset or blank", () => {
    expect(parseAllowedHosts(undefined)).toEqual([])
    expect(parseAllowedHosts(" , ")).toEqual([])
  })

  test("ignores broad match tokens", () => {
    expect(parseAllowedHosts("true, *, ., harness.example")).toEqual([
      "harness.example",
    ])
  })
})

describe("parseAllowedHostsFlagFromArgv", () => {
  test("reads the flag with a separate or inline value", () => {
    expect(parseAllowedHostsFlagFromArgv(["--allowed-hosts", ".ts.net"])).toBe(
      ".ts.net",
    )
    expect(parseAllowedHostsFlagFromArgv(["--allowed-hosts=.ts.net"])).toBe(
      ".ts.net",
    )
  })

  test("distinguishes an omitted flag from an explicitly empty list", () => {
    expect(parseAllowedHostsFlagFromArgv([])).toBeUndefined()
    expect(parseAllowedHostsFlagFromArgv(["--allowed-hosts="])).toBe("")
  })

  test("requires a value when the flag is given without an equals sign", () => {
    expect(() => parseAllowedHostsFlagFromArgv(["--allowed-hosts"])).toThrow(
      "requires a comma-separated host list",
    )
    expect(() =>
      parseAllowedHostsFlagFromArgv(["--allowed-hosts", "--host", "localhost"]),
    ).toThrow("requires a comma-separated host list")
  })
})
