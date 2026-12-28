import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Clock, Effect, Layer, Schema } from "effect"
import {
  type KeymaxxerToolClient,
  makeKeymaxxerClientService,
} from "./client-service.js"
import { mcpToolCallTimeoutMs } from "./config.js"
import { type KeymaxxerError, keymaxxerError } from "./models.js"
import { WAITING_PROMPT_PATH } from "./operator-prompt.js"
import { KeymaxxerService } from "./service.js"

/** Minimal fetch surface used by sidecar TCP/HTTP readiness probes. */
export type SidecarFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>

export type SidecarLayerOptions = {
  readonly fetch?: SidecarFetch
  readonly retryDelayMs?: number
  readonly startupTimeoutMs?: number
  readonly createClient?: () => Promise<KeymaxxerToolClient>
}

export type SidecarMcpClient = KeymaxxerToolClient

export type ParsedSidecarUrl = {
  readonly origin: string
  readonly hostname: string
  readonly port: number
  readonly url: string
}

const parseSidecarUrlSync = (value: string): ParsedSidecarUrl => {
  const url = new URL(value)
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.port === ""
  ) {
    throw new Error(
      "Sidecar URL must be an HTTP IPv4 loopback MCP capability URL",
    )
  }
  const parts = url.pathname.split("/").filter(Boolean)
  if (parts.length !== 2 || parts[1] !== "mcp" || parts[0] === undefined) {
    throw new Error(
      "Sidecar URL must be http://127.0.0.1:<port>/<capability>/mcp",
    )
  }
  return {
    origin: url.origin,
    hostname: url.hostname,
    port: Number(url.port),
    url: url.toString().replace(/\/$/, ""),
  }
}

/** Parse and validate a sidecar capability URL (throws on invalid input). */
export const parseSidecarUrl = (value: string): ParsedSidecarUrl =>
  parseSidecarUrlSync(value)

export const parseSidecarUrlEffect = (
  value: string,
): Effect.Effect<ParsedSidecarUrl, KeymaxxerError> =>
  Effect.try({
    try: () => parseSidecarUrlSync(value),
    catch: () => keymaxxerError("configure", "Invalid Keymaxxer sidecar URL"),
  })

export const sidecarKeymaxxerLayer = (
  value: string,
  options: SidecarLayerOptions = {},
): Layer.Layer<KeymaxxerService, KeymaxxerError> =>
  Layer.effect(
    KeymaxxerService,
    Effect.gen(function* () {
      const parsed = yield* parseSidecarUrlEffect(value)
      const startedAt = yield* Clock.currentTimeMillis
      const managed = yield* Effect.acquireRelease(
        Effect.sync(() =>
          makeKeymaxxerClientService({
            createClient:
              options.createClient ??
              (() => createStreamableHttpClient(parsed.url)),
            failureMessage: () => "Keymaxxer sidecar request failed",
            initialize: waitForTcp(parsed, options, startedAt),
          }),
        ),
        (managed) => managed.close,
      )
      return {
        ...managed.service,
        waitingPrompt: readWaitingPrompt(parsed, options),
      }
    }),
  )

const WaitingPrompt = Schema.Struct({ message: Schema.NullOr(Schema.String) })

const readWaitingPrompt = (
  parsed: ParsedSidecarUrl,
  options: SidecarLayerOptions,
): Effect.Effect<string | null, KeymaxxerError> => {
  const fetchImplementation = options.fetch ?? globalThis.fetch
  const url = new URL(WAITING_PROMPT_PATH, parsed.url)
  return Effect.tryPromise(async (signal) => {
    const response = await fetchImplementation(url, { signal })
    return (await response.json()) as unknown
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(WaitingPrompt)),
    Effect.timeout("2 seconds"),
    Effect.map(({ message }) => message),
    Effect.mapError(() =>
      keymaxxerError("waitingPrompt", "Keymaxxer sidecar request failed"),
    ),
    Effect.withSpan("KeymaxxerService.waitingPrompt"),
  )
}

const waitForTcp = (
  parsed: ParsedSidecarUrl,
  options: SidecarLayerOptions,
  startedAt: number,
): Effect.Effect<void, KeymaxxerError> => {
  const fetchImplementation = options.fetch ?? globalThis.fetch
  const retryDelayMs = options.retryDelayMs ?? 100
  const startupTimeoutMs = options.startupTimeoutMs ?? 5_000
  const requestFailed = () =>
    keymaxxerError("initialize", "Keymaxxer sidecar request failed")
  const remainingMs = Clock.currentTimeMillis.pipe(
    Effect.map((now) => startupTimeoutMs - (now - startedAt)),
  )

  const attempt = (): Effect.Effect<void, KeymaxxerError> =>
    remainingMs.pipe(
      Effect.flatMap((remaining) =>
        // Any HTTP response proves TCP listen; wrong path is intentionally 404.
        Effect.tryPromise({
          try: (signal) =>
            fetchImplementation(`http://${parsed.hostname}:${parsed.port}/`, {
              signal,
            }),
          catch: requestFailed,
        }).pipe(
          Effect.timeoutOrElse({
            duration: Math.max(1, remaining),
            orElse: () => Effect.fail(requestFailed()),
          }),
        ),
      ),
      Effect.asVoid,
      Effect.catch((error) =>
        remainingMs.pipe(
          Effect.flatMap((remaining) =>
            remaining <= 0
              ? Effect.fail(error)
              : Effect.sleep(retryDelayMs).pipe(Effect.flatMap(attempt)),
          ),
        ),
      ),
      Effect.withSpan("KeymaxxerService.waitForTcp"),
    )

  return attempt()
}

/** Bound for Layer A HTTP DELETE so dispose cannot hang on a wedged Sidecar. */
export const SESSION_TERMINATE_TIMEOUT_MS = 2_000

export type CloseStreamableHttpClientOptions = {
  readonly terminateTimeoutMs?: number
}

/**
 * Close a Streamable HTTP MCP client, terminating its Layer A session first.
 *
 * `transport.close()` only aborts local streams; without `terminateSession()`
 * the Sidecar retains the HTTP session until process stop (leaked reloads).
 * DELETE must run before local close — terminateSession uses the abort signal.
 * Teardown is time-bounded so a never-answering DELETE cannot stall dispose.
 */
export const closeStreamableHttpClient = async (
  transport: StreamableHTTPClientTransport,
  client: Client,
  options: CloseStreamableHttpClientOptions = {},
): Promise<void> => {
  const terminateTimeoutMs =
    options.terminateTimeoutMs ?? SESSION_TERMINATE_TIMEOUT_MS
  // Absorb success and failure so a late abort after timeout cannot surface as
  // an unhandledRejection when client.close() aborts the in-flight DELETE.
  const terminate = transport.terminateSession().then(
    () => undefined,
    () => undefined,
  )
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      terminate,
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, terminateTimeoutMs)
      }),
    ])
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
  }
  // Local close always runs: session may already be gone, server may return
  // 405, DELETE may race a half-closed stream, or the Sidecar may never
  // answer. Residual Layer A leaks are observable via activeHttpSessionCount.
  await client.close().catch(() => undefined)
  // Do not await `terminate` again: it is already fully absorbed, and a
  // never-settling DELETE (abort ignored) must not stall dispose. Post-close
  // aborts settle asynchronously without unhandledRejection.
  void terminate
}

const createStreamableHttpClient = async (
  url: string,
): Promise<KeymaxxerToolClient> => {
  const client = new Client({
    name: "ready-for-agent-harness",
    version: "0.0.0",
  })
  const transport = new StreamableHTTPClientTransport(new URL(url))
  await client.connect(transport)
  return {
    callTool: (input, signal) =>
      client
        .callTool(input, undefined, {
          signal,
          timeout: mcpToolCallTimeoutMs(input.name, input.arguments),
        })
        .then((result) => result as never),
    close: () => closeStreamableHttpClient(transport, client),
  }
}
