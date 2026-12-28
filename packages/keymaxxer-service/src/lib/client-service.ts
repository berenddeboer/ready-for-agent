import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { McpError } from "@modelcontextprotocol/sdk/types.js"
import { Effect, Result } from "effect"
import {
  type AddSecretInput,
  type FindSecretInput,
  type KeymaxxerError,
  type RunWithSecretsInput,
  type SecretMetadata,
  decodeAddSecretInput,
  decodeRunWithSecretsInput,
  decodeRunWithSecretsResult,
  decodeSecretMetadataList,
  decodeSecretName,
  keymaxxerError,
} from "./models.js"
import type { KeymaxxerServiceShape } from "./service.js"

export type ToolResult = {
  readonly content?: unknown
  readonly isError?: boolean
  readonly structuredContent?: unknown
}

export type KeymaxxerToolClient = {
  readonly callTool: (
    input: {
      readonly arguments: Record<string, unknown>
      readonly name: string
      readonly _meta?: { readonly "ready-for-agent/deadlineMs": number }
    },
    signal?: AbortSignal,
  ) => Promise<ToolResult>
  readonly close: () => Promise<void>
}

export type ParsedToolResult = {
  readonly isError: boolean
  readonly structuredContent: unknown
  readonly text: string
}

export const toolResultText = (result: {
  readonly content?: unknown
}): string =>
  Array.isArray(result.content)
    ? result.content
        .map((item: unknown) =>
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          item.type === "text" &&
          "text" in item &&
          typeof item.text === "string"
            ? item.text
            : "",
        )
        .join("\n")
    : ""

export type ClientServiceDeps = {
  /** Promise only at the MCP SDK connect boundary. */
  readonly createClient: () => Promise<KeymaxxerToolClient>
  readonly failureMessage: (operation: string) => string
  readonly initialize?: Effect.Effect<void, KeymaxxerError>
}

/** One client and the requests using it. */
type Connection = {
  readonly client: Promise<KeymaxxerToolClient>
  inUse: number
  closing: Promise<void> | null
}

/**
 * Describe a failure by its code, its cause's code or its class name: error
 * messages can contain the sidecar URL, the command or a response body.
 */
const failureReason = (error: unknown): string | undefined => {
  if (!(error instanceof Error)) return undefined
  const code = "code" in error ? error.code : undefined
  if (error instanceof StreamableHTTPError && typeof code === "number") {
    return code > 0 ? `HTTP ${code}` : "unexpected HTTP response"
  }
  if (error instanceof McpError) return `MCP error ${error.code}`
  if (typeof code === "string" && /^\w{1,40}$/.test(code)) return code
  return failureReason(error.cause) ?? error.name
}

const REFUSALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^error:\s*denied:/i, "denied by the operator"],
  [/^error:\s*unknown secret/i, "unknown secret"],
  [
    /^error:\s*(vault unlock failed|wrong passphrase|no passphrase)/i,
    "vault is locked",
  ],
  [/^error:\s*no vault found/i, "no vault found"],
  [
    /^error:\s*this vault uses an external key/i,
    "vault needs KEYMAXXER_MASTER_KEY",
  ],
  [
    /^error:\s*KEYMAXXER_MASTER_KEY must be/i,
    "KEYMAXXER_MASTER_KEY is malformed",
  ],
]

/** Name a Keymaxxer refusal without its text, which may be sensitive. */
const refusalReason = (text: string): string =>
  REFUSALS.find(([pattern]) => pattern.test(text))?.[1] ??
  "unrecognized Keymaxxer error"

/**
 * Shared Effect-native KeymaxxerService over an MCP tool client.
 * `tryPromise` is confined to MCP SDK connect/callTool; domain work uses Effect.gen / Effect.fn.
 */
export const makeKeymaxxerClientService = (
  deps: ClientServiceDeps,
): {
  readonly service: KeymaxxerServiceShape
  readonly close: Effect.Effect<void>
} => {
  let current: Connection | null = null
  const connections = new Set<Connection>()
  let secretsCache: readonly SecretMetadata[] | null = null
  let secretsInFlight: Effect.Effect<
    readonly SecretMetadata[],
    KeymaxxerError
  > | null = null

  const acquire = (): Connection => {
    if (current === null) {
      const client = (async () => deps.createClient())()
      // An interrupted request may never await it; those that do still fail.
      client.catch(() => undefined)
      current = { client, inUse: 0, closing: null }
      connections.add(current)
    }
    current.inUse += 1
    return current
  }

  const closeConnection = (connection: Connection): Promise<void> => {
    connection.closing ??= connection.client
      .then((client) => client.close())
      .catch(() => undefined)
      .finally(() => connections.delete(connection))
    return connection.closing
  }

  /** Send later requests over a new connection. */
  const retire = (connection: Connection) => {
    if (current !== connection) return
    current = null
    secretsCache = null
    secretsInFlight = null
  }

  /** The last request on a retired connection closes it, without waiting. */
  const release = (connection: Connection) => {
    connection.inUse -= 1
    if (connection !== current && connection.inUse === 0) {
      void closeConnection(connection)
    }
  }

  const closeAll = Effect.promise(async () => {
    if (current !== null) retire(current)
    await Promise.all([...connections].map(closeConnection))
  })

  const request = Effect.fnUntraced(function* (
    connection: Connection,
    operation: string,
    name: string,
    args: Record<string, unknown>,
    deadlineMs?: number,
  ) {
    const client = yield* Effect.tryPromise({
      try: () => connection.client,
      catch: (error) =>
        keymaxxerError(
          "connect",
          deps.failureMessage("connect"),
          failureReason(error),
        ),
    })
    return yield* Effect.tryPromise({
      try: (signal) =>
        deadlineMs === undefined
          ? client.callTool({ name, arguments: args })
          : client.callTool(
              {
                name,
                arguments: args,
                _meta: { "ready-for-agent/deadlineMs": deadlineMs },
              },
              signal,
            ),
      catch: (error) => {
        const detail =
          error instanceof Error
            ? error.message
            : typeof error === "object" &&
                error !== null &&
                "message" in error &&
                typeof (error as { message: unknown }).message === "string"
              ? (error as { message: string }).message
              : ""
        const timedOut = /timed out|timeout/i.test(detail)
        return keymaxxerError(
          operation,
          timedOut
            ? `${deps.failureMessage(operation)}: timed out`
            : deps.failureMessage(operation),
          failureReason(error),
        )
      },
    })
  })

  const callTool = Effect.fn("KeymaxxerService.callTool")(function* (
    operation: string,
    name: string,
    args: Record<string, unknown>,
    deadlineMs?: number,
  ) {
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(acquire),
      (connection) =>
        request(connection, operation, name, args, deadlineMs).pipe(
          Effect.tapError(() => Effect.sync(() => retire(connection))),
        ),
      (connection) => Effect.sync(() => release(connection)),
    )

    return {
      isError: result.isError === true,
      structuredContent: result.structuredContent,
      text: toolResultText(result),
    } satisfies ParsedToolResult
  })

  const loadSecrets = (): Effect.Effect<
    readonly SecretMetadata[],
    KeymaxxerError
  > =>
    callTool("listSecrets", "keymaxxer_list", {}).pipe(
      Effect.flatMap((result) =>
        result.isError
          ? Effect.fail(keymaxxerError("listSecrets", "Keymaxxer list failed"))
          : decodeSecretMetadataList("listSecrets", result.text),
      ),
    )

  const listSecrets = (
    refresh = false,
  ): Effect.Effect<readonly SecretMetadata[], KeymaxxerError> => {
    if (!refresh && secretsCache !== null) {
      return Effect.succeed(secretsCache)
    }

    if (!refresh && secretsInFlight !== null) {
      return secretsInFlight
    }

    const inFlight = loadSecrets().pipe(
      Effect.tap((secrets) =>
        Effect.sync(() => {
          secretsCache = secrets
        }),
      ),
      Effect.tapError(() =>
        Effect.sync(() => {
          secretsCache = null
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (secretsInFlight === inFlight) secretsInFlight = null
        }),
      ),
    )
    secretsInFlight = inFlight
    return inFlight
  }

  const findSecretNames = Effect.fn("KeymaxxerService.findSecretNames")(
    function* (inputs: readonly FindSecretInput[]) {
      const secrets = yield* listSecrets(true)
      const names: Array<string | null> = []
      for (const input of inputs) {
        const matches = secrets.filter(
          (secret) =>
            (input.name === undefined || secret.name === input.name) &&
            secret.provider?.toLowerCase() === input.provider.toLowerCase() &&
            secret.account?.toLowerCase() === input.account.toLowerCase(),
        )
        if (matches.length > 1) {
          return yield* keymaxxerError(
            "findSecrets",
            "Multiple Keymaxxer secrets match provider and account",
          )
        }
        names.push(matches[0]?.name ?? null)
      }
      return names
    },
  )

  const initialize =
    deps.initialize ??
    listSecrets().pipe(
      Effect.asVoid,
      Effect.withSpan("KeymaxxerService.initialize"),
    )

  const hasSecret = Effect.fn("KeymaxxerService.hasSecret")(function* (
    name: string,
  ) {
    yield* decodeSecretName("hasSecret", name)
    const hasName = (secrets: readonly SecretMetadata[]) =>
      secrets.some((secret) => secret.name === name)
    if (hasName(yield* listSecrets())) return true
    return hasName(yield* listSecrets(true))
  })

  const findSecret = Effect.fn("KeymaxxerService.findSecret")(function* (
    input: FindSecretInput,
  ) {
    const [found] = yield* findSecretNames([input])
    return found ?? null
  })

  const findSecrets = Effect.fn("KeymaxxerService.findSecrets")(function* (
    inputs: readonly FindSecretInput[],
  ) {
    return yield* findSecretNames(inputs)
  })

  const addSecret = Effect.fn("KeymaxxerService.addSecret")(function* (
    input: AddSecretInput,
  ) {
    const decoded = yield* decodeAddSecretInput(input)
    const result = yield* callTool("addSecret", "keymaxxer_add", {
      ...decoded,
    })
    if (result.text.toLowerCase().includes("cancelled")) return false
    if (result.isError) {
      return yield* keymaxxerError("addSecret", "Keymaxxer add failed")
    }
    yield* listSecrets(true)
    return true
  })

  const runWithSecrets = Effect.fn("KeymaxxerService.runWithSecrets")(
    function* (input: RunWithSecretsInput) {
      const decoded = yield* decodeRunWithSecretsInput(input)
      const result = yield* callTool(
        "runWithSecrets",
        "keymaxxer_run",
        {
          command: decoded.command,
          cwd: decoded.cwd,
          secrets: [...decoded.secrets],
          timeoutMs: decoded.timeoutMs,
        },
        decoded.deadlineMs,
      )
      // Keymaxxer sets isError when exitCode !== 0 while still returning a normal
      // exit_code/stdout/stderr payload. Decode that shape first so non-zero
      // command outcomes are never misclassified as MCP/transport failures.
      const decodedRun = yield* Effect.result(
        decodeRunWithSecretsResult(result.structuredContent, result.text),
      )
      if (Result.isSuccess(decodedRun)) {
        return decodedRun.success
      }

      // Facade soft diagnostics only (tight anchors — not substrings in stderr).
      if (result.isError) {
        const text = result.text.trim()
        if (
          /^error:\s*keymaxxer\s+\S+\s+timed out waiting for the keyholder$/i.test(
            text,
          )
        ) {
          return yield* keymaxxerError(
            "runWithSecrets",
            `${deps.failureMessage("runWithSecrets")}: timed out`,
          )
        }
        if (/^error:\s*request cancelled$/i.test(text)) {
          return yield* keymaxxerError(
            "runWithSecrets",
            `${deps.failureMessage("runWithSecrets")}: cancelled`,
          )
        }
        if (/^error:\s*keymaxxer\s+\S+\s+failed$/i.test(text)) {
          return yield* keymaxxerError(
            "runWithSecrets",
            `${deps.failureMessage("runWithSecrets")}: execution failed`,
          )
        }
        const { operation, message } = decodedRun.failure
        return yield* keymaxxerError(operation, message, refusalReason(text))
      }

      return yield* decodedRun.failure
    },
  )

  const service: KeymaxxerServiceShape = {
    initialize,
    hasSecret,
    findSecret,
    findSecrets,
    addSecret,
    runWithSecrets,
  }

  return { service, close: closeAll }
}
