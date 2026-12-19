/**
 * Real OpenCode V2 pairing contract. Isolated servers only: private
 * XDG dirs, `opencode serve` without `--service`, so the operator's shared
 * service and registration are not touched.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { discoverOpenCodeHandoffEndpoint } from "../src/lib/opencode-v2-client.js"
import { openCodeBasicAuthHeaders } from "../src/lib/owned-server.js"
import {
  mintOpenCodeSessionHandoff,
  selectOpenCodeHandoffServer,
} from "../src/lib/session-handoff.js"
import { openCodeSessionWebUrl } from "../src/lib/session-web-url.js"
import { describe, expect, it } from "bun:test"

const passwordFor = () => `handoff-${crypto.randomUUID()}`

const reservePort = async (): Promise<number> => {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data() {},
      open(socket) {
        socket.end()
      },
    },
  })
  const port = server.port
  server.stop(true)
  return port
}

const startServer = async (input: {
  readonly label: string
  readonly password: string
}): Promise<{
  readonly baseUrl: string
  readonly password: string
  readonly pid: number
  readonly stop: () => Promise<void>
}> => {
  const root = mkdtempSync(join(tmpdir(), `opencode-handoff-${input.label}-`))
  const port = await reservePort()
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_SERVER_PASSWORD: input.password,
  }
  for (const dir of [
    env.HOME,
    env.XDG_CONFIG_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
    join(root, "proj"),
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  const proc = Bun.spawn({
    cmd: [
      "opencode",
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    cwd: join(root, "proj"),
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  const baseUrl = `http://127.0.0.1:${String(port)}`
  const headers = openCodeBasicAuthHeaders(input.password)
  const deadline = Date.now() + 20_000
  let ready = false
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/info`, { headers })
      if (response.ok) {
        ready = true
        break
      }
    } catch {
      // still starting
    }
    await Bun.sleep(200)
  }
  if (!ready) {
    proc.kill()
    throw new Error(`${input.label} OpenCode server did not become ready`)
  }
  return {
    baseUrl,
    password: input.password,
    pid: proc.pid,
    stop: async () => {
      proc.kill()
      await proc.exited
    },
  }
}

const createSession = async (input: {
  readonly baseUrl: string
  readonly password: string
  readonly title: string
}): Promise<string> => {
  const response = await fetch(`${input.baseUrl}/api/session`, {
    method: "POST",
    headers: {
      ...openCodeBasicAuthHeaders(input.password),
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: input.title }),
  })
  expect(response.ok).toBe(true)
  const body = (await response.json()) as { data?: { id?: string } }
  const id = body.data?.id
  expect(id?.startsWith("ses_")).toBe(true)
  return id ?? ""
}

describe("OpenCode session handoff against an isolated V2 server", () => {
  it("pairs the selected server and authenticates that session, not a decoy", async () => {
    const target = await startServer({
      label: "target",
      password: passwordFor(),
    })
    const decoy = await startServer({
      label: "decoy",
      password: passwordFor(),
    })
    try {
      const sessionId = await createSession({
        baseUrl: target.baseUrl,
        password: target.password,
        title: "handoff fixture",
      })
      const decoyHits = { count: 0 }
      const originalFetch = globalThis.fetch
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (url.startsWith(decoy.baseUrl)) decoyHits.count += 1
        return originalFetch(input, init)
      }
      try {
        const selected = selectOpenCodeHandoffServer({
          connection: {
            kind: "dedicated",
            baseUrl: target.baseUrl,
            headers: openCodeBasicAuthHeaders(target.password),
          },
          discovered: {
            baseUrl: decoy.baseUrl,
            headers: openCodeBasicAuthHeaders(decoy.password),
          },
        })
        const handoff = await mintOpenCodeSessionHandoff({
          server: selected,
          sessionId,
        })
        expect(handoff.kind).toBe("ready")
        if (handoff.kind !== "ready") return
        const connect = new URL(handoff.launch.connectUrl)
        expect(connect.origin).toBe(target.baseUrl)
        expect(handoff.launch.sessionUrl).toBe(
          openCodeSessionWebUrl({ serverBase: target.baseUrl, sessionId }),
        )
        expect(handoff.launch.connectUrl.includes(target.password)).toBe(false)
        expect(JSON.stringify(handoff).includes(decoy.password)).toBe(false)

        const sessionUrl = `${target.baseUrl}/api/session/${sessionId}`
        const unauthenticated = await originalFetch(sessionUrl, {
          redirect: "manual",
        })
        expect(unauthenticated.status).toBe(401)
        const navigation = await originalFetch(connect, {
          headers: { accept: "text/html" },
          redirect: "manual",
        })
        expect(navigation.status).toBe(302)
        const location = navigation.headers.get("location")
        let headers: HeadersInit
        if (location === "/") {
          // 2.4.6 redeems the code during the browser navigation.
          const cookie = navigation.headers.get("set-cookie") ?? ""
          expect(cookie.startsWith("opencode_session_")).toBe(true)
          expect(cookie.toLowerCase().includes("httponly")).toBe(true)
          headers = { cookie: cookie.split(";", 1)[0] ?? "" }
        } else {
          // 2.6.4 forwards the same code to OpenCode Web for JSON redemption.
          // Compare booleans to keep pairing codes out of failure messages.
          const code = connect.pathname.split("/").at(-1)
          expect(location === `/#pair=${code}`).toBe(true)
          expect(navigation.headers.has("set-cookie")).toBe(false)
          const redeemed = await originalFetch(connect, {
            headers: { accept: "application/json" },
            redirect: "manual",
          })
          expect(redeemed.status).toBe(200)
          const data: unknown = await redeemed.json()
          if (
            !data ||
            typeof data !== "object" ||
            !("token" in data) ||
            typeof data.token !== "string" ||
            !data.token
          )
            throw new Error("OpenCode did not return a pairing token")
          headers = openCodeBasicAuthHeaders(data.token)
        }
        const session = await originalFetch(sessionUrl, {
          headers,
          redirect: "manual",
        })
        expect(session.status).toBe(200)
        const sessionBody = (await session.json()) as {
          data?: { id?: string; title?: string }
        }
        expect(sessionBody.data?.id).toBe(sessionId)
        expect(sessionBody.data?.title).toBe("handoff fixture")

        const reused = await originalFetch(connect, {
          headers: {
            accept: location === "/" ? "text/html" : "application/json",
          },
          redirect: "manual",
        })
        expect(reused.status).toBe(401)
        expect(decoyHits.count).toBe(0)
      } finally {
        globalThis.fetch = originalFetch
      }
    } finally {
      await target.stop()
      await decoy.stop()
    }
  })

  it("discovers an isolated registration and does not use a different server", async () => {
    const target = await startServer({
      label: "shared",
      password: passwordFor(),
    })
    const decoy = await startServer({
      label: "other",
      password: passwordFor(),
    })
    try {
      const info = await fetch(`${target.baseUrl}/api/info`, {
        headers: openCodeBasicAuthHeaders(target.password),
      })
      const serverInfo = (await info.json()) as { pid: number; version: string }
      const file = join(
        tmpdir(),
        `opencode-service-${crypto.randomUUID()}.json`,
      )
      writeFileSync(
        file,
        JSON.stringify({
          id: "isolated-handoff",
          version: serverInfo.version,
          url: target.baseUrl,
          pid: serverInfo.pid,
          password: target.password,
        }),
      )
      const discovered = await discoverOpenCodeHandoffEndpoint({ file })
      expect(discovered?.baseUrl).toBe(target.baseUrl)
      expect(JSON.stringify(discovered)).not.toContain(decoy.password)
      const selected = selectOpenCodeHandoffServer({
        connection: { kind: "default" },
        discovered,
      })
      expect(selected).toMatchObject({
        kind: "server",
        baseUrl: target.baseUrl,
        mode: "shared",
      })
    } finally {
      await target.stop()
      await decoy.stop()
    }
  })
})
