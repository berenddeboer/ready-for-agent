import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Cause, Effect, Exit, Layer, Scope } from "effect"
import { processCleanupNotice } from "@ready-for-agent/agent-backend"
import {
  DatabaseLive,
  logMigrationsAppliedIfAny,
  runConfiguredMigrations,
} from "@ready-for-agent/db"
import type { ApplicationRequestContext } from "../application-request-context.js"
import { READY_FOR_AGENT_VERSION } from "../generated/version.js"
import { type Application, createApplication } from "./application.server.js"
import { environmentConfigLayer, loadPort } from "./application-config.js"
import {
  hasNoOpenFlag,
  launchDetachedBrowser,
  shouldOpenBrowser,
} from "./browser-open.js"
import {
  formatListenUrl,
  isRequestHostAdmitted,
  parseHostFlagFromArgv,
  resolveBrowserOpenUrl,
  resolveListenHost,
} from "./listen-host.js"
import { handleOperatorMcp } from "./operator-mcp.js"
import {
  type EmbeddedClientAssets,
  type StartHandler,
  serveStaticAssetFromDirectory,
  serveStaticAssetFromEmbed,
} from "./production-static.js"

export type { Application }

export type ProductionLifecycleEvent =
  | "database-ready"
  | "application-ready"
  | "http-ready"
  | "browser-open"
  | "shutdown-start"
  | "shutdown-complete"

export type HttpServerHandle = {
  readonly port: number
  readonly stop: (closeActiveConnections?: boolean) => Promise<void> | void
}

export type ProductionLifecycleOptions = {
  readonly environment?: NodeJS.ProcessEnv
  readonly argv?: ReadonlyArray<string>
  readonly hostname?: string
  readonly port?: number
  readonly clientDirectory?: string
  readonly serverEntryPath?: string
  /** When set, static assets are served from embedded Bun file paths. */
  readonly embeddedClientAssets?: EmbeddedClientAssets
  readonly applyMigrations?: (environment: NodeJS.ProcessEnv) => Promise<void>
  readonly createApplication?: (
    environment: NodeJS.ProcessEnv,
  ) => Promise<Application>
  readonly loadStartHandler?: () => Promise<StartHandler>
  readonly serveHttp?: (input: {
    readonly hostname: string
    readonly port: number
    readonly clientDirectory: string
    readonly embeddedClientAssets?: EmbeddedClientAssets
    readonly handler: StartHandler
    readonly context: ApplicationRequestContext
  }) => Promise<HttpServerHandle>
  readonly openBrowser?: (url: string) => void
  readonly onEvent?: (event: ProductionLifecycleEvent) => void
  readonly logInfo?: (message: string) => void
  readonly logError?: (message: string) => void
  readonly installSignalHandlers?: (
    shutdown: (signal: NodeJS.Signals) => void,
  ) => () => void
  readonly exitProcess?: (code: number) => void
  /** When false, return after HTTP readiness instead of waiting for signals. */
  readonly waitForShutdown?: boolean
  /**
   * Build-time product version shown in the readiness log (`v<semver>`).
   * Defaults to the launcher package version embedded at build time.
   */
  readonly version?: string
}

export type ProductionLifecycleHandle = {
  readonly url: string
  readonly dispose: () => Promise<void>
}

/**
 * Production Bun.serve idle timeout (seconds). Must stay strictly longer than
 * GraphQL Yoga's production SSE heartbeat (12s interval pings). Bun's default
 * is 10s, which closes quiet subscriptions before the first interval ping.
 */
export const PRODUCTION_HTTP_IDLE_TIMEOUT_SECONDS = 30

const defaultClientDirectory = resolve(
  fileURLToPath(new URL("../../dist/client", import.meta.url)),
)

const defaultServerEntryPath = fileURLToPath(
  new URL("../../dist/server/server.js", import.meta.url),
)

/**
 * Map a multi-reason Scope-close Cause into the disposal contract tests and
 * operators expect: a single error, or AggregateError when several finalizers
 * failed. Effect's runPromise squash only surfaces the first reason, so multi
 * finalizer defects are collapsed into one AggregateError defect first.
 */
const disposalErrorFromCause = (cause: Cause.Cause<unknown>): unknown => {
  const errors: unknown[] = []
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      errors.push(reason.error)
    } else if (Cause.isDieReason(reason)) {
      errors.push(reason.defect)
    }
  }
  if (errors.length === 0) {
    return new Error("Production lifecycle disposal failed")
  }
  if (errors.length === 1) {
    return errors[0]
  }
  return new AggregateError(errors, "Production lifecycle disposal failed")
}

/** Release helpers must be `E = never` for acquireRelease; rejections die. */
const releasePromise = (run: () => Promise<void> | void): Effect.Effect<void> =>
  Effect.promise(async () => {
    await run()
  })

const applyProductionMigrations = async (
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> => {
  await Effect.runPromise(
    runConfiguredMigrations().pipe(
      Effect.provide(
        DatabaseLive.pipe(Layer.provide(environmentConfigLayer(environment))),
      ),
      Effect.tap((result) =>
        Effect.sync(() => {
          logMigrationsAppliedIfAny(result)
        }),
      ),
    ),
  )
}

const openDefaultBrowser = (url: string) => {
  // Best-effort only: missing/failing openers must not fail production start.
  // The GUI remains detached (see launchDetachedBrowser).
  launchDetachedBrowser(process.platform, url)
}

const defaultServeHttp = async (input: {
  readonly hostname: string
  readonly port: number
  readonly clientDirectory: string
  readonly embeddedClientAssets?: EmbeddedClientAssets
  readonly handler: StartHandler
  readonly context: ApplicationRequestContext
}): Promise<HttpServerHandle> => {
  const server = Bun.serve({
    hostname: input.hostname,
    port: input.port,
    idleTimeout: PRODUCTION_HTTP_IDLE_TIMEOUT_SECONDS,
    async fetch(request) {
      const url = new URL(request.url)
      if (
        !isRequestHostAdmitted({
          requestHostname: url.hostname,
          bindHostname: input.hostname,
        })
      ) {
        return new Response("Invalid Host", { status: 421 })
      }

      if (url.pathname === "/mcp")
        return handleOperatorMcp(request, input.context)
      const assetResponse =
        input.embeddedClientAssets !== undefined
          ? await serveStaticAssetFromEmbed(request, input.embeddedClientAssets)
          : await serveStaticAssetFromDirectory(request, input.clientDirectory)
      return (
        assetResponse ??
        input.handler.fetch(request, { context: input.context })
      )
    },
  })

  const listenPort = server.port
  if (listenPort === undefined) {
    await server.stop(true)
    throw new Error("HTTP server did not bind a TCP port")
  }

  return {
    port: listenPort,
    stop: (closeActiveConnections = true) =>
      server.stop(closeActiveConnections),
  }
}

const defaultInstallSignalHandlers = (
  shutdown: (signal: NodeJS.Signals) => void,
) => {
  const onSigint = () => shutdown("SIGINT")
  const onSigterm = () => shutdown("SIGTERM")
  process.once("SIGINT", onSigint)
  process.once("SIGTERM", onSigterm)
  return () => {
    process.off("SIGINT", onSigint)
    process.off("SIGTERM", onSigterm)
  }
}

/**
 * Intentional Promise host boundary for Bun HTTP, process signals, detached
 * browser launch, and shutdown triggers. Inside this boundary, resource
 * orchestration (migrations → application → HTTP) uses Effect Scope
 * + acquireRelease so teardown is reverse-order, memoized on dispose, and
 * partial acquisition cleans up automatically. See ADR 0045.
 */
export const startProductionLifecycle = async (
  options: ProductionLifecycleOptions = {},
): Promise<ProductionLifecycleHandle> => {
  const environment = { ...(options.environment ?? process.env) }
  const argv = options.argv ?? process.argv
  const hostname =
    options.hostname ??
    resolveListenHost({
      flag: parseHostFlagFromArgv(argv),
      env: environment.HOST,
    })
  const port = options.port ?? (await Effect.runPromise(loadPort(environment)))
  const clientDirectory = options.clientDirectory ?? defaultClientDirectory
  const serverEntryPath = options.serverEntryPath ?? defaultServerEntryPath
  const embeddedClientAssets = options.embeddedClientAssets
  const onEvent = options.onEvent ?? (() => {})
  const logInfo = options.logInfo ?? ((message) => console.info(message))
  const logError = options.logError ?? ((message) => console.error(message))
  const exitProcess = options.exitProcess ?? ((code) => process.exit(code))
  const waitForShutdown = options.waitForShutdown !== false

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("PORT must be a valid TCP port")
  }

  const applyMigrations = options.applyMigrations ?? applyProductionMigrations
  const createApp = options.createApplication ?? createApplication
  const loadStartHandler =
    options.loadStartHandler ??
    (async () => {
      const serverModule = (await import(serverEntryPath)) as {
        default: StartHandler
      }
      return serverModule.default
    })
  const serveHttp = options.serveHttp ?? defaultServeHttp
  const openBrowser = options.openBrowser ?? openDefaultBrowser
  const installSignalHandlers =
    options.installSignalHandlers ?? defaultInstallSignalHandlers

  await applyMigrations(environment)
  onEvent("database-ready")

  const scope = await Effect.runPromise(Scope.make("sequential"))

  let removeSignalHandlers = () => {}
  /** Shared disposal promise so concurrent callers await the same cleanup. */
  let disposePromise: Promise<void> | undefined

  const dispose = (): Promise<void> => {
    if (disposePromise !== undefined) {
      return disposePromise
    }
    disposePromise = Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.sync(() => {
          onEvent("shutdown-start")
          removeSignalHandlers()
        })
        const closeExit = yield* Effect.exit(Scope.close(scope, Exit.void))
        yield* Effect.sync(() => {
          onEvent("shutdown-complete")
        })
        if (Exit.isFailure(closeExit)) {
          return yield* Effect.die(disposalErrorFromCause(closeExit.cause))
        }
      }),
    )
    return disposePromise
  }

  let listenUrl: string
  let listenPort: number

  try {
    const startedHttp = await Effect.runPromise(
      Scope.provide(scope)(
        Effect.gen(function* () {
          const application = yield* Effect.acquireRelease(
            Effect.promise(() => createApp(environment)).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  onEvent("application-ready")
                }),
              ),
            ),
            (app) => releasePromise(() => app.dispose()),
          )

          const handler = yield* Effect.promise(() => loadStartHandler())

          const server = yield* Effect.acquireRelease(
            Effect.promise(() =>
              serveHttp({
                hostname,
                port,
                clientDirectory,
                embeddedClientAssets,
                handler,
                context: application.context,
              }),
            ),
            (httpServer) => releasePromise(() => httpServer.stop(true)),
          )

          return {
            listenUrl: formatListenUrl(hostname, server.port),
            listenPort: server.port,
          }
        }),
      ),
    )
    listenUrl = startedHttp.listenUrl
    listenPort = startedHttp.listenPort
  } catch (error) {
    try {
      await dispose()
    } catch (disposalError) {
      // Prefer the original startup error, but keep disposal failures diagnosable.
      logError(
        `Production lifecycle disposal failed during startup recovery: ${
          disposalError instanceof Error
            ? disposalError.message
            : String(disposalError)
        }`,
      )
    }
    throw error
  }

  const releaseVersion = options.version ?? READY_FOR_AGENT_VERSION
  logInfo(
    `Ready for Agent v${releaseVersion} listening on ${listenUrl.slice(0, -1)}`,
  )
  onEvent("http-ready")
  // Also decides how work is launched, before the first launch needs it.
  void processCleanupNotice().then((notice) => {
    if (notice !== undefined) logInfo(notice)
  })

  if (
    shouldOpenBrowser({
      noOpenFlag: hasNoOpenFlag(argv),
      env: {
        NO_BROWSER: environment.NO_BROWSER,
        PORT: String(listenPort),
      },
    })
  ) {
    // Wildcard → loopback; concrete bind host → that address (never 0.0.0.0).
    openBrowser(resolveBrowserOpenUrl(listenPort, hostname))
    onEvent("browser-open")
  }

  /**
   * Await disposal for process-exit paths without leaving rejections unhandled.
   * Exit runs only after cleanup has settled (success or failure).
   */
  const disposeThenExit = (exit: () => void) => {
    void dispose()
      .catch((disposalError: unknown) => {
        logError(
          `Production lifecycle disposal failed: ${
            disposalError instanceof Error
              ? disposalError.message
              : String(disposalError)
          }`,
        )
      })
      .finally(exit)
  }

  removeSignalHandlers = installSignalHandlers((signal) => {
    disposeThenExit(() => {
      if (signal === "SIGINT" || signal === "SIGTERM") {
        exitProcess(0)
      }
    })
  })

  if (waitForShutdown) {
    await new Promise<never>(() => {})
  }

  return { url: listenUrl, dispose }
}
