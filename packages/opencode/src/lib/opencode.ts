import { homedir } from "node:os"
import { Deferred, Duration, Effect, Layer, Ref, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  AGENT_BACKEND_IDS,
  AgentBackend,
  AgentBackendConfigError,
  type AgentBackendError,
  AgentBackendMalformedOutputError,
  AgentBackendNotInstalledError,
  AgentBackendTimeoutError,
  type AgentTurnResult,
  type AttachedImplementStop,
  type ContinueTurnInput,
  DEFAULT_STARTUP_TIMEOUT,
  type InspectInput,
  PROMPT_ARGV_BYTE_LIMIT,
  type StartTurnInput,
  retrySilentKnownSessionStartup,
  runCliCapture,
  runCliTurn,
  stopRecordedInvocation,
  verifyRecordedInvocationStopped,
} from "@ready-for-agent/agent-backend"
import {
  buildCommandApiArgs,
  buildCommandApiRequest,
  buildCreateSessionApiArgs,
  buildModelCatalogApiArgs,
  buildRunArgs,
  buildSessionExportArgs,
  buildSessionWaitApiArgs,
  buildSwitchModelApiArgs,
  commandBodyExceedsArgvLimit,
  shouldUsePromptStdin,
  withOpenCodeServer,
} from "./build-args.js"
import { makeOpencodeEnvironment } from "./environment.js"
import type { OpencodeConfigError } from "./errors.js"
import {
  type StopCapture,
  identifyImplementTarget,
  identifyQueuedImplementTarget,
  jsonRecord,
  localImplementServerExited,
  serverAddressKey,
} from "./implement-stop-target.js"
import {
  type OpencodePathEnv,
  resolveOpencodeDbPathFromRules,
} from "./opencode-db-path.js"
import { readRegisteredEndpoint } from "./opencode-v2-client.js"
import { classifyOpencodeReadError } from "./opencode-v2-compatibility.js"
import type { OpencodeV2Reader } from "./opencode-v2-read.js"
import { startTemporaryOpenCodeServer } from "./owned-server.js"
import { parseAssistantTextFromLine } from "./parse-assistant-text.js"
import { parseCommandTaskResultFromLine } from "./parse-command-task-result.js"
import {
  parseCommandTranscript,
  parseCreatedSessionId,
  promptDigest,
  readPromptExecution,
  retainedPrompts,
} from "./parse-command-transcript.js"
import {
  openCodePromptExitError,
  parseErrorClassificationFromLine,
  parseProviderRetryAtFromLine,
  parseV2ErrorMessageFromLine,
} from "./parse-error-classification.js"
import {
  OPENCODE_CATALOG_EMPTY_MESSAGE,
  OPENCODE_CATALOG_MALFORMED_MESSAGE,
  parseOpencodeModelCatalog,
  providerConfigActive,
} from "./parse-model-catalog.js"
import { parseSessionIdFromLine } from "./parse-session-id.js"
import { runStoppableTurn } from "./plain-prompt-stop.js"
import {
  clientSessionTree,
  makeQueuedPromptClient,
  reconcileQueuedPrompt,
  runQueuedPrompt,
  verifyQueuedPromptStopped,
} from "./queued-prompt.js"
import {
  assignRemoteSession,
  createRemoteSession,
  enterRemoteCheckout,
  machineOfDirectory,
  whileConnected,
} from "./remote-checkout.js"
import { openCodeBasicAuthFromPassword } from "./session-handoff.js"
import { observeOpencodeSessionModel } from "./session-model.js"
import {
  cliSessionTree,
  runningInTree,
  stopSessionTree,
  verifySessionTreeIdle,
} from "./session-tree-stop.js"
import {
  type OpencodeStartupProbe,
  connectStartupReader,
  makeOpencodeStartupProbe,
  observeOpencodeStartupActivity,
} from "./startup-activity.js"
import type { OpencodeLayerOptions } from "./types.js"

const DEFAULT_TIMEOUT = Duration.minutes(30)
const DEFAULT_BINARY = "opencode"
const CATALOG_SETTLE_TIMEOUT_MS = 5_000
const CATALOG_SETTLE_POLL_MS = 150

const OPENCODE_V2_REQUIRED_MESSAGE =
  "OpenCode 2 is required. This CLI is not OpenCode 2. Install OpenCode 2, then Recheck Agent Backend."

const isOpenCodeV1Version = (text: string): boolean =>
  /(?:^|\s)v?1\.\d+\.\d+/.test(text) && !/(?:^|\s)v?2\.\d+\.\d+/.test(text)

const OPENCODE_BACKEND = {
  id: AGENT_BACKEND_IDS.opencode,
  label: "OpenCode",
} as const

const submitOwnedOpenCodeCommand = (
  input: Parameters<typeof buildCommandApiRequest>[0] & {
    readonly server: NonNullable<OpencodeLayerOptions["dedicatedServer"]>
    readonly timeout: Duration.Input
  },
) => {
  const { path, body, directory } = buildCommandApiRequest(input)
  const unconfirmed = `OpenCode did not confirm the Agent Command for session ${input.sessionId}. It may have been accepted; the harness did not resend it.`
  const uncertain = () => new AgentBackendConfigError({ message: unconfirmed })

  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(new URL(path, input.server.baseUrl), {
        method: "POST",
        headers: {
          ...input.server.headers,
          "content-type": "application/json",
          "x-opencode-directory": encodeURIComponent(directory),
        },
        body,
        signal,
        // The known loopback endpoint is the only recipient of this POST.
        proxy: false,
        redirect: "error",
        keepalive: false,
      })
      await response.arrayBuffer()
      return response.status
    },
    // Client failures may include the payload or credentials. Do not log them
    // or retry: OpenCode may already have applied the POST.
    catch: uncertain,
  }).pipe(
    Effect.flatMap((status) =>
      status === 204
        ? Effect.void
        : Effect.fail(
            status >= 400 && status < 500
              ? new AgentBackendConfigError({
                  message: `OpenCode rejected the Agent Command for session ${input.sessionId} (HTTP ${status}).`,
                })
              : uncertain(),
          ),
    ),
    Effect.timeoutOrElse({
      duration: input.timeout,
      orElse: () =>
        new AgentBackendTimeoutError({
          cwd: directory,
          timeoutMs: Duration.toMillis(input.timeout),
          sessionId: input.sessionId,
          message: unconfirmed,
        }),
    }),
  )
}

export type OpencodeLayerError = OpencodeConfigError

/**
 * OpenCode adapter implementing the backend-neutral AgentBackend contract.
 */
export const Opencode = {
  layer: (options: OpencodeLayerOptions) =>
    Layer.effect(
      AgentBackend,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const binary = options.binary ?? DEFAULT_BINARY
        const defaultTimeout = options.defaultTimeout ?? DEFAULT_TIMEOUT
        const environment = yield* makeOpencodeEnvironment({
          keymaxxerMcpUrl: options.keymaxxerMcpUrl,
          environment: options.environment,
        }).pipe(
          Effect.mapError(
            (error) =>
              new AgentBackendConfigError({
                message: error.message,
                ...(error.cause !== undefined ? { cause: error.cause } : {}),
              }),
          ),
        )
        const pathEnv = {
          HOME: environment["HOME"],
          XDG_DATA_HOME: environment["XDG_DATA_HOME"],
          OPENCODE_DB: environment["OPENCODE_DB"],
          OPENCODE_DISABLE_CHANNEL_DB:
            environment["OPENCODE_DISABLE_CHANNEL_DB"],
        } satisfies OpencodePathEnv
        const assertOpenCodeV2 = (input: {
          readonly cwd: string
          readonly timeout: Duration.Input
        }) =>
          runCliCapture({
            spawner,
            backend: OPENCODE_BACKEND,
            binary,
            args: ["--version"],
            cwd: input.cwd,
            env: turnEnvironment(input.cwd),
            timeout: "1 second",
            allowNonZeroExit: true,
          }).pipe(
            Effect.catch((error) =>
              error instanceof AgentBackendNotInstalledError
                ? Effect.fail(error)
                : Effect.void,
            ),
            Effect.flatMap((version) => {
              if (version === undefined || version.exitCode !== 0) {
                return Effect.void
              }
              const text = `${version.stdout}\n${version.stderr}`
              return isOpenCodeV1Version(text)
                ? Effect.fail(
                    new AgentBackendConfigError({
                      message: OPENCODE_V2_REQUIRED_MESSAGE,
                    }),
                  )
                : Effect.void
            }),
          )

        const dedicated = options.dedicatedServer
        const blockedReason = options.openCodeBlockedReason
        const explicitServerUrl = dedicated?.baseUrl ?? options.server?.baseUrl
        const readerServer =
          dedicated === undefined
            ? options.server
            : {
                baseUrl: dedicated.baseUrl,
                headers: dedicated.headers,
              }

        const requireOwnedServer = (): Effect.Effect<
          void,
          AgentBackendConfigError
        > => {
          if (blockedReason !== undefined && blockedReason.length > 0) {
            return Effect.fail(
              new AgentBackendConfigError({ message: blockedReason }),
            )
          }
          if (dedicated === undefined) return Effect.void
          const unavailable = dedicated.assertAvailable()
          if (unavailable === undefined) return Effect.void
          return Effect.fail(
            new AgentBackendConfigError({ message: unavailable }),
          )
        }

        const inspect = Effect.fn("Opencode.inspect")(function* (
          input: InspectInput,
        ) {
          const timeout = input.timeout ?? defaultTimeout
          const timeoutMs = Duration.toMillis(Duration.fromInputUnsafe(timeout))
          const settleWindowMs = Math.min(CATALOG_SETTLE_TIMEOUT_MS, timeoutMs)
          yield* requireOwnedServer()
          yield* assertOpenCodeV2({ cwd: input.cwd, timeout })
          const env = turnEnvironment(input.cwd)

          // The provider plugin stays active during reloads. A fresh server
          // makes activation a readiness signal for this inspection.
          const parsed = yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* Effect.acquireRelease(
                Effect.tryPromise({
                  try: () =>
                    startTemporaryOpenCodeServer({
                      binary,
                      cwd: input.cwd,
                      env,
                      readyTimeoutMs: settleWindowMs,
                    }),
                  catch: (cause) =>
                    new AgentBackendConfigError({
                      message:
                        "OpenCode catalog server did not start. Recheck Agent Backend.",
                      cause,
                    }),
                }),
                (server) => Effect.promise(() => server.dispose()),
              )
              const deadline = Date.now() + settleWindowMs
              let empty = false
              const read = (path: "/api/plugin" | "/api/model") =>
                runCliCapture({
                  spawner,
                  backend: OPENCODE_BACKEND,
                  binary,
                  args: withOpenCodeServer(
                    buildModelCatalogApiArgs({ directory: input.cwd, path }),
                    server.baseUrl,
                  ),
                  cwd: input.cwd,
                  env: { ...env, OPENCODE_PASSWORD: server.password },
                  timeout: Duration.millis(Math.max(1, deadline - Date.now())),
                }).pipe(
                  // Expiry in a final retry must preserve an observed empty catalog.
                  Effect.mapError((error) =>
                    empty && error instanceof AgentBackendTimeoutError
                      ? new AgentBackendConfigError({
                          message: OPENCODE_CATALOG_EMPTY_MESSAGE,
                        })
                      : error,
                  ),
                )

              // OpenCode publishes the plugin inventory after registration.
              // Even identical nonempty model snapshots can precede this.
              while (Date.now() < deadline) {
                const active = providerConfigActive(
                  (yield* read("/api/plugin")).stdout,
                )
                if (active) {
                  const models = yield* read("/api/model")
                  const catalog = parseOpencodeModelCatalog(models.stdout)
                  if (catalog.kind !== "empty") return catalog
                  empty = true
                }
                yield* Effect.sleep(Duration.millis(CATALOG_SETTLE_POLL_MS))
              }
              return yield* new AgentBackendConfigError({
                message: empty
                  ? OPENCODE_CATALOG_EMPTY_MESSAGE
                  : "OpenCode provider configuration did not become ready. Recheck Agent Backend.",
              })
            }),
          )
          if (parsed.kind === "malformed") {
            return yield* new AgentBackendConfigError({
              message: OPENCODE_CATALOG_MALFORMED_MESSAGE(parsed.reason),
            })
          }

          return {
            backend: OPENCODE_BACKEND,
            models: parsed.models,
          }
        })

        // Cache a discovered reader so startup polls do not rediscover on every
        // tick. Misses retry with backoff so a service that is still starting
        // can disarm the window later, without hammering discovery.
        let cachedStartupReader: OpencodeV2Reader | undefined
        let lastStartupReaderAttemptMs = 0
        const STARTUP_READER_RETRY_MS = 2_000

        const resolveStartupReader =
          async (): Promise<OpencodeV2Reader | null> => {
            if (cachedStartupReader !== undefined) {
              return cachedStartupReader
            }
            const now = Date.now()
            if (
              lastStartupReaderAttemptMs > 0 &&
              now - lastStartupReaderAttemptMs < STARTUP_READER_RETRY_MS
            ) {
              return null
            }
            lastStartupReaderAttemptMs = now
            const reader = await connectStartupReader({
              ...(readerServer === undefined ? {} : { server: readerServer }),
            })
            if (reader !== null) {
              cachedStartupReader = reader
            }
            return reader
          }

        const startupProbe: OpencodeStartupProbe =
          options.startupActivityProbe ??
          makeOpencodeStartupProbe({
            ...(readerServer === undefined ? {} : { server: readerServer }),
            resolveReader: resolveStartupReader,
          })

        const turnEnvironment = (cwd: string): Record<string, string> => ({
          ...environment,
          // V2 `opencode run` resolves the project from PWD before process cwd.
          // Inherited PWD is the Harness directory, so each turn must pin it.
          PWD: cwd,
          // CLI `--server` auth. Memory-only; not written to config files.
          ...(dedicated === undefined
            ? {}
            : { OPENCODE_PASSWORD: dedicated.password }),
        })

        const captureAt =
          (
            cwd: string,
            env: Record<string, string>,
            serverUrl: string | undefined,
            timeout: Duration.Input = "3 seconds",
            allowNonZeroExit = false,
          ) =>
          (args: ReadonlyArray<string>) =>
            runCliCapture({
              spawner,
              backend: OPENCODE_BACKEND,
              binary,
              args: withOpenCodeServer(args, serverUrl),
              cwd,
              env,
              timeout,
              allowNonZeroExit,
            })

        const implementConnection = (cwd: string, startShared: boolean) =>
          Effect.gen(function* () {
            yield* requireOwnedServer()
            const env = turnEnvironment(cwd)
            if (explicitServerUrl !== undefined) {
              return {
                kind: "attached" as const,
                url: explicitServerUrl,
                env,
                local: dedicated !== undefined,
              }
            }
            // Use normal CLI discovery/startup. Then pin this invocation and
            // all its stop calls to the same registered server.
            const bootstrap = startShared
              ? yield* captureAt(
                  cwd,
                  env,
                  undefined,
                  options.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT,
                )(["api", "get", "/api/info"])
              : undefined
            const registered = readRegisteredEndpoint(env)
            if (registered === null) {
              const pid =
                bootstrap === undefined
                  ? undefined
                  : jsonRecord(bootstrap.stdout)?.pid
              if (typeof pid === "number" && localImplementServerExited(pid)) {
                // With service discovery disabled, a successful API call
                // used its own private server. Keep the turn private too:
                // its server is inside the verified CLI invocation boundary.
                return { kind: "standalone" as const, env }
              }
              return yield* new AgentBackendConfigError({
                message:
                  "The original OpenCode shared server is not registered.",
              })
            }
            return {
              kind: "attached" as const,
              url: registered.url,
              env:
                registered.auth === undefined
                  ? env
                  : { ...env, OPENCODE_PASSWORD: registered.auth.password },
              local: true,
            }
          })

        const queuedPromptClient = (
          cwd: string,
          connection: {
            readonly url: string
            readonly env: Record<string, string>
          },
        ) => {
          const headers =
            readerServer?.headers ??
            openCodeBasicAuthFromPassword(connection.env["OPENCODE_PASSWORD"])
          return makeQueuedPromptClient({
            baseUrl: connection.url,
            cwd,
            ...(headers === undefined ? {} : { headers }),
          })
        }

        const originalImplementConnection = (input: { readonly cwd: string }) =>
          implementConnection(input.cwd, false).pipe(
            Effect.flatMap((connection) =>
              connection.kind === "attached"
                ? Effect.succeed(connection)
                : Effect.fail(
                    new AgentBackendConfigError({
                      message: "The original OpenCode server is not available.",
                    }),
                  ),
            ),
          )

        const requireOriginalImplementServer = (
          input: AttachedImplementStop,
          current: AttachedImplementStop,
        ) =>
          current.serverKey === input.serverKey
            ? Effect.void
            : Effect.fail(
                new AgentBackendConfigError({
                  message: `OpenCode session ${input.sessionId} belongs to a different server process.`,
                }),
              )

        const originalQueuedPromptClient = (
          input: AttachedImplementStop & { readonly cwd: string },
        ) =>
          Effect.gen(function* () {
            const connection = yield* originalImplementConnection(input)
            const client = queuedPromptClient(input.cwd, connection)
            const current = yield* identifyQueuedImplementTarget({
              sessionId: input.sessionId,
              serverUrl: connection.url,
              local: connection.local,
              client,
              ...(dedicated === undefined
                ? {}
                : { expectedPid: dedicated.pid }),
            })
            yield* requireOriginalImplementServer(input, current)
            return client
          })

        const reconcileQueuedImplementStop: NonNullable<
          AgentBackend["Service"]["reconcileQueuedImplementStop"]
        > = (input) =>
          originalQueuedPromptClient(input).pipe(
            Effect.flatMap((client) =>
              reconcileQueuedPrompt(
                client,
                input.sessionId,
                input.queuedPromptId,
              ),
            ),
          )

        const verifyImplementStopped: NonNullable<
          AgentBackend["Service"]["verifyImplementStopped"]
        > = (input) =>
          Effect.gen(function* () {
            if ("invocation" in input) {
              return yield* input.forRetry
                ? verifyRecordedInvocationStopped(input.invocation)
                : stopRecordedInvocation(input.invocation)
            }
            if (input.queuedPromptId !== undefined) {
              const client = yield* originalQueuedPromptClient(input)
              return yield* verifyQueuedPromptStopped(
                client,
                input.sessionId,
                input.queuedPromptId,
              )
            }
            const originalExited = localImplementServerExited(input.localPid)
            if (originalExited && !input.forRetry) return
            const connection = yield* originalImplementConnection(input)
            const capture = captureAt(input.cwd, connection.env, connection.url)
            if (
              !originalExited &&
              input.serverKey !== serverAddressKey(connection.url)
            ) {
              const current = yield* identifyImplementTarget({
                sessionId: input.sessionId,
                serverUrl: connection.url,
                local: connection.local,
                capture,
                ownedServer: dedicated,
              })
              yield* requireOriginalImplementServer(input, current)
            }
            yield* verifySessionTreeIdle(
              cliSessionTree(capture),
              input.sessionId,
            )
          })

        const recoverImplementTurn: NonNullable<
          AgentBackend["Service"]["recoverImplementTurn"]
        > = (input) =>
          Effect.gen(function* () {
            const { cwd, sessionId } = input
            const unavailable = () =>
              new AgentBackendConfigError({
                message: `Cannot verify the original Implement history for ${sessionId}. Check OpenCode and retry when the session is idle.`,
              })
            let transcript: unknown
            if ("invocation" in input) {
              // Only called after the standalone process was confirmed stopped.
              const exported = yield* runCliCapture({
                spawner,
                backend: OPENCODE_BACKEND,
                binary,
                args: buildSessionExportArgs(sessionId),
                cwd,
                env: turnEnvironment(cwd),
                timeout: "15 seconds",
                allowNonZeroExit: true,
              }).pipe(Effect.mapError(unavailable))
              if (exported.exitCode !== 0) {
                if (
                  exported.exitCode === 1 &&
                  exported.stdout.trim() === "" &&
                  exported.stderr.trim() === `Session not found: ${sessionId}`
                )
                  return "missing" as const
                return yield* unavailable()
              }
              transcript = exported.stdout
            } else {
              const connection = yield* originalImplementConnection(input)
              const client = queuedPromptClient(cwd, connection)
              if (!localImplementServerExited(input.localPid)) {
                const current = yield* identifyQueuedImplementTarget({
                  sessionId,
                  serverUrl: connection.url,
                  local: connection.local,
                  client,
                  ...(dedicated === undefined
                    ? {}
                    : { expectedPid: dedicated.pid }),
                })
                yield* requireOriginalImplementServer(input, current)
              }
              const running = yield* runningInTree(
                clientSessionTree(client),
                sessionId,
              ).pipe(Effect.timeout("15 seconds"), Effect.mapError(unavailable))
              if (running.length > 0) return yield* unavailable()
              const history = yield* Effect.tryPromise({
                try: (signal) =>
                  client.session.export({ sessionID: sessionId }, { signal }),
                catch: (error) => classifyOpencodeReadError(error),
              }).pipe(
                Effect.catch((failure) =>
                  failure.kind === "missing"
                    ? Effect.succeed(null)
                    : Effect.fail(unavailable()),
                ),
                Effect.timeoutOrElse({
                  duration: "15 seconds",
                  orElse: unavailable,
                }),
              )
              if (history === null) return "missing" as const
              transcript = history
            }
            const execution = yield* readPromptExecution({
              transcript,
              sessionId,
              promptDigest: input.promptDigest,
            })
            if (execution.kind === "missing") {
              if (!execution.verifiedHistory) return yield* unavailable()
              return "unsubmitted" as const
            }
            if (execution.outcome?.kind !== "reply") return undefined
            return {
              sessionId,
              completedAt: execution.outcome.completedAt,
              ...execution.outcome.reply,
            }
          })

        /** CLI and API calls about a remote session run from its host directory. */
        const withHostCwd = <I extends { readonly cwd: string }>(
          input: I,
        ): I =>
          machineOfDirectory(input.cwd) === undefined
            ? input
            : { ...input, cwd: dedicated?.remoteSessionDirectory ?? homedir() }

        /**
         * Run a turn in the checkout its directory names. A remote session is
         * placed before the turn and the turn ends if its Machine disconnects.
         */
        const inCheckout = <I extends StartTurnInput>(
          input: I & Partial<ContinueTurnInput>,
          run: (
            input: I & { readonly reservedSessionId?: string },
          ) => Effect.Effect<AgentTurnResult, AgentBackendError>,
        ): Effect.Effect<AgentTurnResult, AgentBackendError> => {
          const machine = machineOfDirectory(input.cwd)
          if (machine === undefined) return run(input)
          return Effect.gen(function* () {
            yield* requireOwnedServer()
            if (dedicated?.remoteSessionDirectory === undefined)
              return yield* new AgentBackendConfigError({
                message:
                  "A remote checkout requires the harness-owned OpenCode server.",
              })
            const place = Effect.gen(function* () {
              const sessionId =
                input.sessionId ??
                (yield* createRemoteSession(dedicated, input.cwd))
              if (input.sessionId !== undefined)
                yield* assignRemoteSession(dedicated, input.cwd, sessionId)
              yield* enterRemoteCheckout(dedicated, machine, sessionId)
              return sessionId
            })
            return yield* whileConnected(
              dedicated,
              machine,
              place.pipe(
                Effect.flatMap((sessionId) =>
                  run({
                    ...withHostCwd(input),
                    ...(input.sessionId === undefined
                      ? { reservedSessionId: sessionId }
                      : {}),
                  }),
                ),
              ),
            )
          })
        }

        const runTurn = (
          input: StartTurnInput &
            Partial<ContinueTurnInput> & {
              /** An unprompted session this turn must use. */
              readonly reservedSessionId?: string
            },
        ): Effect.Effect<AgentTurnResult, AgentBackendError> => {
          const unavailable =
            blockedReason !== undefined && blockedReason.length > 0
              ? blockedReason
              : dedicated?.assertAvailable()
          if (unavailable !== undefined) {
            return Effect.fail(
              new AgentBackendConfigError({ message: unavailable }),
            )
          }
          const command = input.command
          const scopedReply =
            command === undefined && Boolean(input.replyToPromptOnly)
          if (scopedReply && input.sessionId && input.promptFromHistory) {
            const { sessionId, promptFromHistory, ...turn } = input
            return captureAt(
              input.cwd,
              turnEnvironment(input.cwd),
              explicitServerUrl,
            )(buildSessionExportArgs(sessionId)).pipe(
              Effect.map(({ stdout }) =>
                retainedPrompts(jsonRecord(stdout), sessionId),
              ),
              Effect.orElseSucceed(() => []),
              Effect.flatMap((prompts) =>
                runTurn({
                  ...turn,
                  sessionId,
                  prompt: prompts.length
                    ? promptFromHistory(prompts)
                    : input.prompt,
                }),
              ),
            )
          }
          // The CLI generates its own user message ID, which it doesn't print.
          // A unique reference in the submitted user message makes the
          // transcript lookup unambiguous, including on identical retries.
          const prompt = scopedReply
            ? `[Ready for Agent turn ${crypto.randomUUID()}]\n\n${input.prompt.trim()}`
            : input.prompt
          const identity =
            scopedReply && input.trackImplementStop !== undefined
              ? { promptDigest: promptDigest(prompt) }
              : {}
          const promptOnStdin =
            command === undefined && shouldUsePromptStdin({ prompt })
          const env = turnEnvironment(input.cwd)
          const timeout = input.timeout ?? defaultTimeout
          if (
            command !== undefined &&
            dedicated === undefined &&
            commandBodyExceedsArgvLimit({
              command,
              prompt,
            })
          ) {
            return Effect.fail(
              new AgentBackendConfigError({
                message: `OpenCode cannot start this Agent Command. This connection submits the command body as --data, and this prompt exceeds the ${PROMPT_ARGV_BYTE_LIMIT} byte limit. The turn was not started.`,
              }),
            )
          }
          // Snapshot just before spawn so only post-spawn task/child activity
          // disarms the startup window (not historical review attempts).
          const startedAfterMs = Date.now()
          const knownSessionId = input.sessionId
          const queuePrompt =
            scopedReply &&
            knownSessionId !== undefined &&
            input.queueOpenCodePrompt === true

          const invalidModel = () =>
            new AgentBackendConfigError({
              message: `OpenCode model reference is invalid: ${input.model}`,
            })

          // Without a tracker there is nowhere to record an unconfirmed stop.
          const stopSessionOnAbort = <A, E, R>(
            sessionId: string,
            capture: StopCapture,
            effect: Effect.Effect<A, E, R>,
          ) => {
            const stop = stopSessionTree(
              cliSessionTree(capture),
              sessionId,
            ).pipe(
              Effect.interruptible,
              Effect.timeout("10 seconds"),
              Effect.catch(() =>
                Effect.logWarning(
                  "OpenCode did not confirm that the session stopped",
                  { sessionId },
                ),
              ),
            )
            return effect.pipe(
              Effect.onInterrupt(() => stop),
              Effect.tapError((error) =>
                typeof error === "object" &&
                error !== null &&
                "_tag" in error &&
                (error._tag === "AgentBackendTimeoutError" ||
                  error._tag === "AgentBackendStartupTimeoutError")
                  ? stop
                  : Effect.void,
              ),
            )
          }

          const ensureCommandSession = (
            capture: StopCapture,
          ): Effect.Effect<string, AgentBackendError> => {
            const existingSessionId = knownSessionId ?? input.reservedSessionId
            if (existingSessionId !== undefined) {
              const switchArgs = buildSwitchModelApiArgs({
                sessionId: existingSessionId,
                model: input.model,
                thinkingLevel: input.thinkingLevel,
                directory: input.cwd,
              })
              if (switchArgs === undefined) {
                return Effect.fail(invalidModel())
              }
              return capture(switchArgs).pipe(Effect.as(existingSessionId))
            }
            const createArgs = buildCreateSessionApiArgs({
              model: input.model,
              thinkingLevel: input.thinkingLevel,
              directory: input.cwd,
            })
            if (createArgs === undefined) {
              return Effect.fail(invalidModel())
            }
            return capture(createArgs).pipe(
              Effect.flatMap((created) => {
                const sessionId = parseCreatedSessionId(created.stdout)
                if (sessionId === undefined) {
                  return Effect.fail(
                    new AgentBackendMalformedOutputError({
                      cwd: input.cwd,
                      byteLength: Buffer.byteLength(created.stdout, "utf8"),
                    }),
                  )
                }
                return Effect.succeed(sessionId)
              }),
            )
          }

          const collectCommandResult = (
            capture: StopCapture,
            sessionId: string,
            commandName: string,
          ): Effect.Effect<string, AgentBackendError> =>
            capture(buildSessionWaitApiArgs(sessionId)).pipe(
              Effect.andThen(capture(buildSessionExportArgs(sessionId))),
              Effect.flatMap((exported) => {
                const assistantText = parseCommandTranscript({
                  transcript: exported.stdout,
                  command: commandName,
                  startedAfterMs,
                })
                if (assistantText === undefined) {
                  return Effect.fail(
                    new AgentBackendMalformedOutputError({
                      cwd: input.cwd,
                      byteLength: Buffer.byteLength(exported.stdout, "utf8"),
                    }),
                  )
                }
                return Effect.succeed(assistantText)
              }),
            )

          return Effect.scoped(
            Effect.gen(function* () {
              const sessionReady = yield* Deferred.make<string>()
              const sessionOffered = yield* Ref.make(false)
              const offerSessionId = (sessionId: string) =>
                Ref.getAndSet(sessionOffered, true).pipe(
                  Effect.flatMap((already) =>
                    already
                      ? Effect.void
                      : Deferred.succeed(sessionReady, sessionId).pipe(
                          Effect.asVoid,
                        ),
                  ),
                )
              if (knownSessionId !== undefined) {
                yield* offerSessionId(knownSessionId)
              }

              const track = input.trackImplementStop ?? input.trackTurnStop
              const connection =
                track === undefined && !queuePrompt
                  ? undefined
                  : yield* implementConnection(input.cwd, true)
              // `run --session` creates the session when absent. Reserve its
              // ID here rather than trying to find it in a shared server.
              let turnSessionId =
                knownSessionId ??
                input.reservedSessionId ??
                (track === undefined || command !== undefined
                  ? undefined
                  : `ses_${crypto.randomUUID()}`)
              const turnEnv = connection?.env ?? env
              const turnServerUrl =
                connection?.kind === "attached"
                  ? connection.url
                  : explicitServerUrl
              if (queuePrompt && connection?.kind === "attached") {
                const client = queuedPromptClient(input.cwd, connection)
                const target = yield* identifyQueuedImplementTarget({
                  sessionId: knownSessionId,
                  serverUrl: connection.url,
                  local: connection.local,
                  client,
                  ...(dedicated === undefined
                    ? {}
                    : { expectedPid: dedicated.pid }),
                })
                return yield* runQueuedPrompt({
                  client,
                  target,
                  ...(track === undefined ? {} : { track }),
                  prompt: input.prompt,
                  cwd: input.cwd,
                  model: input.model,
                  thinkingLevel: input.thinkingLevel,
                  timeout,
                })
              }
              let turnArgs: ReadonlyArray<string> =
                command === undefined
                  ? withOpenCodeServer(
                      buildRunArgs({
                        prompt,
                        model: input.model,
                        thinkingLevel: input.thinkingLevel,
                        sessionId: turnSessionId,
                      }),
                      turnServerUrl,
                    )
                  : []
              if (connection?.kind === "standalone") {
                turnArgs = ["run", "--standalone", ...turnArgs.slice(1)]
              }
              const turnStdin: "ignore" | Stream.Stream<Uint8Array, never> =
                promptOnStdin
                  ? Stream.fromIterable([new TextEncoder().encode(prompt)])
                  : "ignore"
              const turnCapture = captureAt(
                input.cwd,
                turnEnv,
                turnServerUrl,
                timeout,
              )
              if (command !== undefined) {
                turnSessionId = yield* ensureCommandSession(turnCapture)
                if (knownSessionId === undefined) {
                  yield* offerSessionId(turnSessionId)
                  if (input.onSessionId !== undefined) {
                    // Observer failures must not fail the turn.
                    yield* input.onSessionId(turnSessionId).pipe(Effect.ignore)
                  }
                }
              }

              yield* Deferred.await(sessionReady).pipe(
                Effect.flatMap((sessionId) =>
                  observeOpencodeSessionModel({
                    sessionId,
                    model: input.model,
                    thinkingLevel: input.thinkingLevel,
                    // Session-model reassertion still writes the on-disk record.
                    // It does not call `opencode db path`. Startup activity uses
                    // the V2 API instead of this path.
                    resolveDbPath: () => {
                      if (options.startupActivityDbPath !== undefined) {
                        return options.startupActivityDbPath
                      }
                      return resolveOpencodeDbPathFromRules({
                        env: pathEnv,
                      })
                    },
                  }),
                ),
                Effect.forkScoped,
              )

              /** The one way a cancelled or failed turn is stopped on its server. */
              const stoppable = <A>(
                sessionId: string,
                run: Effect.Effect<A, AgentBackendError>,
              ): Effect.Effect<A, AgentBackendError> => {
                if (track === undefined || connection?.kind !== "attached") {
                  // Lifecycle turns are tracked, or own a private server that
                  // ends with them. This covers direct Agent Command callers.
                  return command === undefined
                    ? run
                    : stopSessionOnAbort(sessionId, turnCapture, run)
                }
                return Effect.gen(function* () {
                  // API errors are JSON on stdout. Every reader below rejects
                  // a body without the data it needs.
                  const capture = captureAt(
                    input.cwd,
                    connection.env,
                    connection.url,
                    "3 seconds",
                    true,
                  )
                  const identified = yield* identifyImplementTarget({
                    sessionId,
                    serverUrl: connection.url,
                    local: connection.local,
                    capture,
                    ownedServer: dedicated,
                  })
                  // Implement needs the original process. Other turns only
                  // need the session idle at the configured address, or a
                  // server restart would block Retry and Reset for good.
                  const target =
                    input.trackImplementStop === undefined && !connection.local
                      ? {
                          ...identified,
                          serverKey: serverAddressKey(connection.url),
                        }
                      : identified
                  return yield* runStoppableTurn({
                    target: { ...target, ...identity },
                    ...(command === undefined ? { prompt } : {}),
                    resumed: knownSessionId !== undefined,
                    run,
                    track,
                    capture,
                    verifyIdle: verifyImplementStopped({
                      ...target,
                      cwd: input.cwd,
                    }),
                  })
                })
              }

              if (command !== undefined && turnSessionId !== undefined) {
                const sessionId = turnSessionId
                const request = {
                  sessionId,
                  command,
                  prompt,
                  directory: input.cwd,
                }
                if (dedicated !== undefined) {
                  const assistantText = yield* stoppable(
                    sessionId,
                    submitOwnedOpenCodeCommand({
                      ...request,
                      server: dedicated,
                      timeout,
                    }).pipe(
                      Effect.andThen(
                        collectCommandResult(turnCapture, sessionId, command),
                      ),
                    ),
                  )
                  return { sessionId, assistantText }
                }
                turnArgs = withOpenCodeServer(
                  buildCommandApiArgs(request),
                  turnServerUrl,
                )
              }

              const privateSessionId = turnSessionId
              const turn = runCliTurn({
                spawner,
                backend: OPENCODE_BACKEND,
                binary,
                args: turnArgs,
                cwd: input.cwd,
                env: turnEnv,
                timeout,
                knownSessionId: turnSessionId,
                onSessionId: (sessionId) =>
                  offerSessionId(sessionId).pipe(
                    Effect.andThen(
                      input.onSessionId === undefined
                        ? Effect.void
                        : input.onSessionId(sessionId),
                    ),
                  ),
                ...(track !== undefined &&
                connection?.kind === "standalone" &&
                privateSessionId !== undefined
                  ? {
                      trackInvocation: {
                        started: (invocation) =>
                          track.started({
                            ...identity,
                            sessionId: privateSessionId,
                            invocation,
                          }),
                        stopped: (invocation) =>
                          track.stopped({
                            ...identity,
                            sessionId: privateSessionId,
                            invocation,
                          }),
                      },
                    }
                  : {}),
                ...(options.startupTimeout !== undefined
                  ? { startupTimeout: options.startupTimeout }
                  : {}),
                // Always attach when the Session is known: discovery may miss
                // on the first poll and succeed later.
                ...(knownSessionId !== undefined
                  ? {
                      observeStartup: observeOpencodeStartupActivity({
                        sessionId: knownSessionId,
                        startedAfterMs,
                        probe: startupProbe,
                      }),
                    }
                  : {}),
                observerLabel: "OpenCode",
                parseLine: (line) => {
                  const sessionId = parseSessionIdFromLine(line)
                  const errorClassification =
                    parseErrorClassificationFromLine(line)
                  const errorMessage = parseV2ErrorMessageFromLine(line)
                  const retryAt = parseProviderRetryAtFromLine(line)
                  const parsed = {
                    ...(sessionId !== undefined ? { sessionId } : {}),
                    ...(errorClassification !== undefined
                      ? { errorClassification }
                      : {}),
                    ...(errorMessage !== undefined ? { errorMessage } : {}),
                    ...(retryAt !== undefined ? { retryAt } : {}),
                  }
                  if (command !== undefined) {
                    const commandText = parseCommandTaskResultFromLine(
                      line,
                      command,
                    )
                    if (commandText !== undefined) {
                      return {
                        ...parsed,
                        finalizeText: commandText,
                      }
                    }
                  }
                  return {
                    ...parsed,
                    ...(scopedReply
                      ? {}
                      : { text: parseAssistantTextFromLine(line) }),
                  }
                },
                stdin: turnStdin,
              })
              const collected =
                command === undefined
                  ? turn
                  : turn.pipe(
                      Effect.flatMap((result) =>
                        result.assistantText.length > 0
                          ? Effect.succeed(result)
                          : collectCommandResult(
                              turnCapture,
                              result.sessionId,
                              command,
                            ).pipe(
                              Effect.map((assistantText) => ({
                                sessionId: result.sessionId,
                                assistantText,
                              })),
                            ),
                      ),
                    )
              const streamed = yield* turnSessionId === undefined
                ? collected
                : stoppable(turnSessionId, collected)
              if (scopedReply) {
                const exported = yield* runCliCapture({
                  spawner,
                  backend: OPENCODE_BACKEND,
                  binary,
                  args: withOpenCodeServer(
                    buildSessionExportArgs(streamed.sessionId),
                    turnServerUrl,
                  ),
                  cwd: input.cwd,
                  env: turnEnv,
                  timeout,
                })
                const { outcome } = yield* readPromptExecution({
                  transcript: exported.stdout,
                  sessionId: streamed.sessionId,
                  submittedPrompt: prompt,
                  verbatim: input.replyToPromptOnly === "verbatim",
                  hasBackgroundResult: input.hasBackgroundResult,
                  collectBackgroundReplies: input.collectBackgroundReplies,
                })
                if (
                  outcome === undefined ||
                  outcome.kind === "pending-assistant"
                ) {
                  return yield* new AgentBackendMalformedOutputError({
                    cwd: input.cwd,
                    byteLength: Buffer.byteLength(exported.stdout, "utf8"),
                  })
                }
                if (outcome.kind === "error") {
                  return yield* openCodePromptExitError({
                    error: outcome.error,
                    cwd: input.cwd,
                    sessionId: streamed.sessionId,
                    model: input.model,
                  })
                }
                return { sessionId: streamed.sessionId, ...outcome.reply }
              }
              return streamed
            }),
          )
        }

        return AgentBackend.of({
          inspect,
          verifyImplementStopped: (input) =>
            verifyImplementStopped(withHostCwd(input)),
          recoverImplementTurn: (input) =>
            recoverImplementTurn(withHostCwd(input)),
          reconcileQueuedImplementStop: (input) =>
            reconcileQueuedImplementStop(withHostCwd(input)),
          startTurn: Effect.fn("Opencode.startTurn")((input: StartTurnInput) =>
            inCheckout(input, runTurn),
          ),
          continueTurn: Effect.fn("Opencode.continueTurn")(
            (input: ContinueTurnInput) =>
              inCheckout(input, (placed) =>
                placed.trackImplementStop !== undefined ||
                (dedicated !== undefined && placed.command !== undefined)
                  ? runTurn(placed)
                  : retrySilentKnownSessionStartup(() => runTurn(placed), {
                      sessionId: placed.sessionId,
                      model: placed.model,
                      observerLabel: "OpenCode",
                    }),
              ),
          ),
        })
      }),
    ),

  /** Test/integration helper with Keymaxxer enabled by default. */
  layerForTests: (keymaxxerMcpUrl = "http://127.0.0.1:6057/test-cap/mcp") =>
    Opencode.layer({ keymaxxerMcpUrl }),
}
