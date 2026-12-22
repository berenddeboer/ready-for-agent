import { randomBytes } from "node:crypto"

const events = [
  "UserPromptSubmit",
  "PreToolUse",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SessionEnd",
]

const path = "/internal/claude/hooks"

type HookBody = Record<string, unknown>
export type HookListener = (body: HookBody) => void

const isHook = (body: unknown): body is HookBody =>
  typeof body === "object" &&
  body !== null &&
  !Array.isArray(body) &&
  "hook_event_name" in body &&
  typeof body.hook_event_name === "string" &&
  events.includes(body.hook_event_name)

/**
 * One lazy, loopback-only listener per application. The public harness can
 * bind a different interface, change ports or sit behind a reverse proxy.
 * The bearer is unique to this Claude process and never appears in argv.
 */
export class ClaudeHooks {
  private readonly listeners = new Map<string, HookListener>()
  private server: Bun.Server<undefined> | undefined
  private disposed = false

  endpoint() {
    if (this.disposed) throw new Error("Claude hook listener is disposed.")
    this.server ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: 4 * 1024 * 1024,
      fetch: async (request) => {
        if (request.method !== "POST" || new URL(request.url).pathname !== path)
          return new Response(null, { status: 404 })
        const token = request.headers.get("authorization") ?? ""
        const receive = this.listeners.get(token)
        if (!receive) return new Response(null, { status: 401 })
        const body: unknown = await request.json().catch(() => null)
        if (!isHook(body)) return new Response(null, { status: 400 })
        if (this.listeners.get(token) === receive) {
          receive(body)
        }
        return Response.json({})
      },
    })
    return `http://127.0.0.1:${this.server.port}${path}`
  }

  register(sessionId: string, listener: HookListener) {
    const url = this.endpoint()
    const token = randomBytes(32).toString("hex")
    const key = `Bearer ${token}`
    this.listeners.set(key, (body) => {
      if (body.session_id === sessionId && body.agent_id == null) listener(body)
    })
    const hook = {
      type: "http",
      url,
      headers: {
        Authorization: "Bearer $RFA_CLAUDE_HOOK_TOKEN",
      },
      allowedEnvVars: ["RFA_CLAUDE_HOOK_TOKEN"],
      timeout: 3,
      onFailure: "continue",
    }
    return {
      environment: { RFA_CLAUDE_HOOK_TOKEN: token },
      settings: JSON.stringify({
        hooks: Object.fromEntries(
          events.map((event) => [event, [{ hooks: [hook] }]]),
        ),
      }),
      unregister: () => this.listeners.delete(key),
    }
  }

  async dispose() {
    this.disposed = true
    this.listeners.clear()
    const server = this.server
    this.server = undefined
    await server?.stop(true)
  }
}
