import {
  OPENCODE_SESSION_POPUP_BLOCKED,
  type OpenCodeLaunchWindow,
  connectOpenCodeWindow,
} from "../src/open-opencode-session.js"
import { describe, expect, it } from "bun:test"

const CONNECT = "http://127.0.0.1:49374/auth/connect/Ejv80WeudfkqaqHV2ZupcQ"
const SESSION =
  "http://127.0.0.1:49374/server/aHR0cDovLzEyNy4wLjAuMTo0OTM3NA/session/ses_ead6dfcf7ffejTs5Mqlo1UD64v"

const fakeWindow = (): OpenCodeLaunchWindow & { hrefs: string[] } => {
  const hrefs: string[] = ["about:blank"]
  const tab = {
    hrefs,
    closed: false,
    opener: { harness: true } as unknown,
    location: {
      get href() {
        const current = hrefs[hrefs.length - 1] ?? "about:blank"
        if (current.startsWith("http://127.0.0.1:49374")) {
          throw new Error("cross-origin")
        }
        return current
      },
      set href(value: string) {
        hrefs.push(value)
      },
    },
    close: () => {
      tab.closed = true
    },
  }
  return tab
}

describe("connectOpenCodeWindow", () => {
  it("opens only the sign-in flow and leaves the session link to the operator", async () => {
    const tab = fakeWindow()
    const result = await connectOpenCodeWindow({
      sessionUrl: SESSION,
      openBlank: () => tab,
      request: async () => ({ connectUrl: CONNECT, sessionUrl: SESSION }),
    })
    expect(result).toEqual({ kind: "opened" })
    expect(tab.hrefs).toEqual(["about:blank", CONNECT])
    expect(tab.opener).toBeNull()
    expect(tab.hrefs.join(" ")).not.toContain("password")
  })

  it("reports popup blocking without requesting a grant", async () => {
    let requested = false
    const result = await connectOpenCodeWindow({
      sessionUrl: SESSION,
      openBlank: () => null,
      request: async () => {
        requested = true
        return { connectUrl: CONNECT, sessionUrl: SESSION }
      },
    })
    expect(result).toEqual({ kind: "popup-blocked" })
    expect(OPENCODE_SESSION_POPUP_BLOCKED.length).toBeGreaterThan(0)
    expect(requested).toBe(false)
  })

  it("closes the blank tab when the server cannot hand off", async () => {
    const tab = fakeWindow()
    const result = await connectOpenCodeWindow({
      sessionUrl: SESSION,
      openBlank: () => tab,
      request: async () => ({
        unavailableReason: "The harness-owned OpenCode server is unavailable.",
      }),
    })
    expect(result).toEqual({
      kind: "unavailable",
      message: "The harness-owned OpenCode server is unavailable.",
    })
    expect(tab.closed).toBe(true)
    expect(tab.hrefs).toEqual(["about:blank"])
  })

  it("does not navigate to a credentialed or cross-server URL", async () => {
    const tab = fakeWindow()
    const result = await connectOpenCodeWindow({
      sessionUrl: SESSION,
      openBlank: () => tab,
      request: async () => ({
        connectUrl:
          "http://opencode:secret@127.0.0.1:1/auth/connect/Ejv80WeudfkqaqHV2ZupcQ",
        sessionUrl: SESSION,
      }),
    })
    expect(result.kind).toBe("unavailable")
    expect(tab.closed).toBe(true)
    expect(tab.hrefs).toEqual(["about:blank"])
    expect(JSON.stringify(result)).not.toContain("secret")
  })

  it("offers retry guidance without displaying request details", async () => {
    const tab = fakeWindow()
    const result = await connectOpenCodeWindow({
      sessionUrl: SESSION,
      openBlank: () => tab,
      request: async () => {
        throw new Error(CONNECT)
      },
    })
    expect(tab.closed).toBe(true)
    expect(result.kind).toBe("unavailable")
    if (result.kind === "unavailable") {
      expect(result.message).toContain("try Connect to OpenCode again")
      expect(result.message).not.toContain(CONNECT)
    }
  })

  it("refuses to connect a different server than the displayed link", async () => {
    const tab = fakeWindow()
    const result = await connectOpenCodeWindow({
      sessionUrl: SESSION.replace("49374", "49375"),
      openBlank: () => tab,
      request: async () => ({ connectUrl: CONNECT, sessionUrl: SESSION }),
    })
    expect(result.kind).toBe("unavailable")
    expect(tab.closed).toBe(true)
    expect(tab.hrefs).toEqual(["about:blank"])
  })
})
