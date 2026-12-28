/**
 * Sessions whose checkout is on an OpenCode Machine.
 *
 * OpenCode keeps the session, its history and its server on the Harness host,
 * and routes file and shell tools to the session's working directory. Only the
 * built-in `cd` tool sets that directory, so a small server plugin calls it
 * before the first turn. The same plugin refuses every tool call that would
 * act on the host instead.
 */

import { createHash } from "node:crypto"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect, Schedule } from "effect"
import {
  AgentBackendConfigError,
  directCommand,
} from "@ready-for-agent/agent-backend"
import {
  type OpencodeExplicitServer,
  readRegisteredEndpoint,
} from "./opencode-v2-client.js"
import { openCodeBasicAuthHeaders } from "./temporary-server.js"

const PLUGIN_ID = "ready-for-agent-remote-checkout"
/** Session metadata naming the checkout. Subagents are matched by parent. */
const CHECKOUT_KEY = "readyForAgentCheckout"

export type RemoteCheckoutServer = {
  readonly baseUrl: string
  readonly headers: Readonly<Record<string, string>>
  /** Host directory of sessions whose checkout is on a Machine. */
  readonly remoteSessionDirectory: string
}

const MACHINE_DIRECTORY = /^([a-z0-9][a-z0-9_-]+):~?\//i

/** The Machine of a `name:~/path` directory, or undefined for a host path. */
export const machineOfDirectory = (directory: string): string | undefined =>
  MACHINE_DIRECTORY.exec(directory)?.[1]

/**
 * Runs inside OpenCode, so it is plain JavaScript without imports. Tools are
 * allowed by name: a tool added by a later OpenCode or MCP server is refused
 * until it is known to stay in the checkout.
 */
const PLUGIN_SOURCE = `
const allowed = new Set([
  "edit", "execute", "glob", "grep", "patch", "question", "read", "shell",
  "skill", "subagent", "webfetch", "websearch", "write",
])

/** Paths a tool call names, including the files of a patch. */
const paths = (tool, input) => {
  if (typeof input !== "object" || input === null) return []
  const named = [input.path, input.workdir]
  if (tool === "glob") named.push(input.pattern)
  if (tool === "patch")
    for (const [, file] of String(input.patchText).matchAll(
      /^\\*\\*\\* (?:Add File|Update File|Delete File|Move to):(.*)$/gm,
    ))
      named.push(file)
  return named.filter((path) => typeof path === "string")
}

export default {
  id: "${PLUGIN_ID}",
  async setup(ctx) {
    const checkoutOf = async (sessionID) => {
      for (let id = sessionID; id; ) {
        const found = await ctx.session.get({ sessionID: id })
        const session = found.data ?? found
        const checkout = session.metadata?.${CHECKOUT_KEY}
        if (typeof checkout === "string") return checkout
        id = session.parentID
      }
    }
    await ctx.rpc.register(
      {
        id: "${PLUGIN_ID}",
        events: {},
        methods: {
          enter: {
            input: {
              type: "object",
              properties: { sessionID: { type: "string" } },
              required: ["sessionID"],
            },
            output: { type: "object" },
          },
        },
      },
      {
        enter: async ({ sessionID }, call) => {
          const path = await checkoutOf(sessionID)
          const cd = (await ctx.tool.list()).find(({ id }) => id === "cd")
          if (!path || !cd) return { entered: false }
          try {
            const { output } = await cd.execute(
              { path },
              {
                sessionID,
                agent: "build",
                messageID: "msg_ready_for_agent",
                id: "call_ready_for_agent",
                signal: call.signal,
                progress: async () => {},
                tool: {},
              },
            )
            return { entered: output?.environment === path.split(":")[0] }
          } catch {
            return { entered: false }
          }
        },
      },
    )
    await ctx.tool.hook("execute.before", async ({ tool, sessionID, input }) => {
      const checkout = await checkoutOf(sessionID)
      if (checkout === undefined) return
      if (!allowed.has(tool))
        throw new Error(
          "The " + tool + " tool is unavailable: it acts on the Harness machine, not in this remote checkout. Use the shell and file tools.",
        )
      const machine = checkout.split(":")[0]
      for (const path of paths(tool, input)) {
        const target = /^\\s*([a-z0-9][a-z0-9_-]+):/i.exec(path)?.[1]
        if (target !== undefined && target !== machine)
          throw new Error(
            "Only this session's remote checkout is available. Use a path without the " + target + ": prefix.",
          )
      }
    })
  },
}
`

/**
 * Prepare the neutral host directory of remote sessions; it never holds a
 * checkout. Its project configuration loads the plugin, so OpenCode applies it
 * to these sessions only and the operator's own configuration stays untouched.
 * The files outlive the Harness, as the shared service does.
 */
export const prepareRemoteSessionDirectory = async (directory: string) => {
  // A new version gets a new path, which makes a running OpenCode load it.
  const version = createHash("sha256").update(PLUGIN_SOURCE).digest("hex")
  const plugin = join(directory, `plugin-${version.slice(0, 12)}`)
  await mkdir(plugin, { recursive: true })
  await writeFile(join(plugin, "index.js"), PLUGIN_SOURCE)
  await writeFile(
    join(plugin, "package.json"),
    JSON.stringify({
      name: PLUGIN_ID,
      version: "0.0.0",
      type: "module",
      main: "index.js",
      exports: { ".": "./index.js", "./server": "./index.js" },
    }),
  )
  await writeFile(
    join(directory, "opencode.json"),
    JSON.stringify({ plugins: [plugin] }),
  )
}

const failure = (message: string) => new AgentBackendConfigError({ message })

const disconnected = (machine: string) =>
  failure(
    `The remote checkout ${machine} is not connected. The operation was stopped and nothing ran on the Harness machine.`,
  )

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/** Errors never include the response: it can hold prompts or credentials. */
const request = (
  server: RemoteCheckoutServer,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
) =>
  Effect.tryPromise({
    try: async (signal): Promise<Record<string, unknown>> => {
      const response = await fetch(new URL(path, server.baseUrl), {
        method,
        headers: {
          ...server.headers,
          "content-type": "application/json",
          "x-opencode-directory": encodeURIComponent(
            server.remoteSessionDirectory,
          ),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
        proxy: false,
        redirect: "error",
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed: unknown = text === "" ? {} : JSON.parse(text)
      return isRecord(parsed) ? parsed : {}
    },
    catch: () =>
      failure("OpenCode did not complete a remote checkout request."),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          failure("OpenCode did not answer a remote checkout request."),
        ),
    }),
  )

const requireConnected = (server: RemoteCheckoutServer, machine: string) =>
  request(server, "GET", "/api/experimental/machine").pipe(
    // One unanswered poll says nothing about the Machine.
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 2 }),
    Effect.flatMap(({ data }) =>
      Array.isArray(data) &&
      data.some(
        (entry) =>
          isRecord(entry) &&
          entry.id === machine &&
          isRecord(entry.status) &&
          entry.status.type === "online",
      )
        ? Effect.void
        : Effect.fail(disconnected(machine)),
    ),
  )

/**
 * Stop `effect` when its Machine disconnects. OpenCode keeps reporting a
 * command on a lost Machine as running, so waiting for it would never end.
 */
export const whileConnected = <A, E, R>(
  server: RemoteCheckoutServer,
  machine: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | AgentBackendConfigError, R> =>
  requireConnected(server, machine).pipe(
    Effect.andThen(
      Effect.raceFirst(
        effect,
        requireConnected(server, machine).pipe(
          Effect.repeat(Schedule.spaced("1 second")),
          Effect.andThen(Effect.never),
        ),
      ),
    ),
  )

/** Create the host session of a remote checkout without prompting it. */
export const createRemoteSession = (
  server: RemoteCheckoutServer,
  directory: string,
) => {
  const id = `ses_${crypto.randomUUID()}`
  return request(server, "POST", "/api/session", {
    id,
    location: { directory: server.remoteSessionDirectory },
    metadata: { [CHECKOUT_KEY]: directory },
    // The checkout is outside the session's host directory. The plugin, not
    // this rule, keeps the tools away from the host.
    permissions: [
      { action: "external_directory", resource: "*", effect: "allow" },
    ],
  }).pipe(Effect.as(id))
}

/**
 * Assign an existing session to a checkout. It keeps its history when a new
 * Machine replaces a lost one.
 */
export const assignRemoteSession = (
  server: RemoteCheckoutServer,
  directory: string,
  sessionID: string,
) =>
  request(server, "PATCH", `/api/session/${encodeURIComponent(sessionID)}`, {
    metadata: { [CHECKOUT_KEY]: directory },
  })

/** Put the session in its checkout, or fail before any turn starts. */
export const enterRemoteCheckout = (
  server: RemoteCheckoutServer,
  machine: string,
  sessionID: string,
) =>
  request(server, "POST", `/api/rpc/${PLUGIN_ID}/enter`, {
    input: { sessionID },
  }).pipe(
    // OpenCode loads plugins in the background for each directory, and does
    // not know the method until then. Entering again is harmless.
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 40 }),
    Effect.flatMap(({ output }) =>
      isRecord(output) && output.entered === true
        ? Effect.void
        : Effect.fail(disconnected(machine)),
    ),
  )

export type RemoteCommandResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

// OpenCode merges both streams into one log, so send them back encoded.
const captureScript = (command: string) =>
  `d=$(mktemp -d) || exit 1
trap 'rm -rf "$d"' EXIT
(
${command}
) >"$d/out" 2>"$d/err" </dev/null
echo "$?"
base64 <"$d/out" | tr -d '\\n'
echo
base64 <"$d/err" | tr -d '\\n'
echo`

/**
 * Run a shell command in a remote checkout over its Machine connection.
 * Interruption and disconnection stop it.
 */
export const runRemoteCommand = (
  server: RemoteCheckoutServer,
  input: { readonly directory: string; readonly command: string },
): Effect.Effect<RemoteCommandResult, AgentBackendConfigError> => {
  const machine = machineOfDirectory(input.directory)
  if (machine === undefined)
    return Effect.fail(
      failure("A remote command requires a remote checkout directory."),
    )
  const unreadable = () =>
    failure(`The remote checkout ${machine} returned an incomplete result.`)

  const readOutput = (path: string) =>
    Effect.gen(function* () {
      let text = ""
      for (let cursor = 0; ; ) {
        const { data } = yield* request(
          server,
          "GET",
          `${path}/output?cursor=${cursor}`,
        )
        if (
          !isRecord(data) ||
          typeof data.output !== "string" ||
          typeof data.cursor !== "number" ||
          typeof data.size !== "number"
        )
          return yield* unreadable()
        text += data.output
        if (data.cursor >= data.size) return text
        if (data.cursor <= cursor) return yield* unreadable()
        cursor = data.cursor
      }
    })

  return whileConnected(
    server,
    machine,
    Effect.acquireUseRelease(
      request(server, "POST", "/api/shell", {
        command: captureScript(input.command),
        cwd: input.directory,
      }).pipe(
        Effect.flatMap(({ data }) =>
          isRecord(data) && typeof data.id === "string"
            ? Effect.succeed(`/api/shell/${encodeURIComponent(data.id)}`)
            : Effect.fail(unreadable()),
        ),
      ),
      (path) =>
        Effect.gen(function* () {
          for (let delay = 20; ; delay = Math.min(delay * 2, 500)) {
            const { data } = yield* request(server, "GET", path)
            if (!isRecord(data)) return yield* unreadable()
            if (data.status === "exited" && data.exit === 0) break
            if (data.status !== "running") return yield* unreadable()
            yield* Effect.sleep(delay)
          }
          const [code, stdout, stderr] = (yield* readOutput(path)).split("\n")
          if (!code || stdout === undefined || stderr === undefined)
            return yield* unreadable()
          const decode = (value: string) =>
            Buffer.from(value, "base64").toString("utf8")
          return {
            exitCode: Number(code),
            stdout: decode(stdout),
            stderr: decode(stderr),
          }
        }),
      // Removing a running command also stops its process group.
      (path) => request(server, "DELETE", path).pipe(Effect.ignore),
    ),
  )
}

const isLoopback = (baseUrl: string) => {
  try {
    const { protocol, hostname } = new URL(baseUrl)
    return (
      protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(hostname)
    )
  } catch {
    return false
  }
}

/** Undefined when nothing answers there. */
const machineStatus = (server: RemoteCheckoutServer) =>
  fetch(new URL("/api/experimental/machine", server.baseUrl), {
    headers: server.headers,
    signal: AbortSignal.timeout(5_000),
    redirect: "error",
    proxy: false,
  }).then(
    async (response) => {
      await response.body?.cancel()
      return response.status
    },
    () => undefined,
  )

/**
 * The OpenCode server Agent Turns use, checked for Machine support. Resolve it
 * for each use: a shared service that restarted has another address.
 */
export const resolveRemoteCheckoutServer = (options: {
  readonly remoteSessionDirectory: string
  readonly server?: OpencodeExplicitServer
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly binary?: string
}): Effect.Effect<RemoteCheckoutServer, AgentBackendConfigError> =>
  Effect.gen(function* () {
    const { remoteSessionDirectory, server } = options
    const environment = options.environment ?? process.env
    const registered = (): RemoteCheckoutServer | undefined => {
      const endpoint = readRegisteredEndpoint({ ...environment })
      return endpoint === null
        ? undefined
        : {
            baseUrl: endpoint.url,
            headers:
              endpoint.auth === undefined
                ? {}
                : openCodeBasicAuthHeaders(endpoint.auth.password),
            remoteSessionDirectory,
          }
    }
    if (server !== undefined && !isLoopback(server.baseUrl))
      return yield* failure(
        "Remote execution needs an OpenCode server on this machine. The configured OpenCode server is on another host.",
      )
    let selected =
      server === undefined
        ? registered()
        : {
            baseUrl: server.baseUrl,
            headers: server.headers ?? {},
            remoteSessionDirectory,
          }
    const probe = (target: RemoteCheckoutServer | undefined) =>
      target === undefined
        ? Effect.succeed(undefined)
        : Effect.promise(() => machineStatus(target))
    let status = yield* probe(selected)
    if (status === undefined && server === undefined) {
      // Any CLI request starts the shared service, as an Agent Turn would.
      yield* Effect.tryPromise({
        try: async (signal) => {
          const launch = directCommand(
            options.binary ?? "opencode",
            ["api", "get", "/api/info"],
            { ...environment },
          )
          await Bun.spawn([launch.command, ...launch.args], {
            env: { ...environment },
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          }).exited
        },
        catch: () => failure("Could not run OpenCode. Check its installation."),
      })
      selected = registered()
      status = yield* probe(selected)
    }
    if (selected === undefined || status === undefined)
      return yield* failure(
        "The OpenCode server is not available. Start it, then try again.",
      )
    if (status === 401)
      return yield* failure(
        "OpenCode rejected the Harness. Check OPENCODE_PASSWORD for the configured server.",
      )
    if (status === 403)
      return yield* failure(
        'Remote execution needs Machine support in OpenCode. Add "experimental": { "machines": true } to your OpenCode configuration (usually ~/.config/opencode/opencode.json), then try again.',
      )
    if (status !== 200)
      return yield* failure(
        `OpenCode cannot run remote checkouts (HTTP ${status}). Update OpenCode, then try again.`,
      )
    return selected
  })
