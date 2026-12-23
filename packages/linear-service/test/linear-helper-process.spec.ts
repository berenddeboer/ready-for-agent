import {
  INTERNAL_LINEAR_HELPER_ARG,
  isStandaloneExecutable,
  resolveLinearHelperChildSpawn,
} from "../src/index.js"
import { describe, expect, test } from "bun:test"

describe("internal Linear helper mode", () => {
  test("trusts Bun over file names for the running process", () => {
    const originalExecPath = process.execPath
    const originalArgv = process.argv
    try {
      // File names alone would classify this source process as standalone.
      process.execPath = "/opt/ready-for-agent"
      process.argv = ["/opt/ready-for-agent", "start"]
      expect(isStandaloneExecutable()).toBe(false)
    } finally {
      process.execPath = originalExecPath
      process.argv = originalArgv
    }
  })

  test("re-executes a standalone binary with a script-like embedded path", () => {
    expect(
      resolveLinearHelperChildSpawn({
        operation: "get-issue",
        args: ["BER-1"],
        execPath: "/opt/ready-for-agent",
        argv: ["bun", "/$bunfs/root/main.ts"],
        standalone: true,
      }),
    ).toEqual({
      command: "/opt/ready-for-agent",
      args: [INTERNAL_LINEAR_HELPER_ARG, "get-issue", "BER-1"],
    })
  })

  test("uses workspace bin scripts under a Bun source runtime", () => {
    const spawnPlan = resolveLinearHelperChildSpawn({
      operation: "get-issue",
      args: ["BER-1"],
      execPath: "/usr/bin/bun",
      argv: ["/usr/bin/bun", "/repo/apps/harness/server.ts"],
    })
    expect(spawnPlan.command).toBe("/usr/bin/bun")
    expect(spawnPlan.args.slice(0, 2)).toEqual([
      "--conditions",
      "@ready-for-agent/source",
    ])
    expect(spawnPlan.args[2]).toMatch(/get-issue\.ts$/)
    expect(spawnPlan.args.slice(3)).toEqual(["BER-1"])
  })
})
