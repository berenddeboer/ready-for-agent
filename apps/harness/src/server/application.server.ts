import "@tanstack/react-start/server-only"
import { join } from "node:path"
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunPath from "@effect/platform-bun/BunPath"
import {
  Effect,
  Fiber,
  type FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  type Path,
} from "effect"
import type { ChildProcessSpawner } from "effect/process"
import {
  AGENT_BACKEND_IDS,
  ActiveAgentBackendLive,
  AgentBackend,
  AgentBackendConfigError,
  type AgentBackendId,
  type ResolveAgentBackendRuntime,
  SessionTelemetryProvider,
  isSelectableAgentBackendId,
  resolveActiveRegistration,
} from "@ready-for-agent/agent-backend"
import {
  Claude,
  ClaudeRemoteControl,
  ClaudeSessionTelemetryLive,
} from "@ready-for-agent/claude"
import { Codex, CodexSessionTelemetryLive } from "@ready-for-agent/codex"
import { DatabaseLive } from "@ready-for-agent/db"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  GITHUB_HOST,
  resolveGitHubCliToken,
} from "@ready-for-agent/github-service"
import { createGraphqlApi } from "@ready-for-agent/graphql-api"
import { Grok, GrokSessionTelemetryLive } from "@ready-for-agent/grok"
import { IssueReconcilerLive } from "@ready-for-agent/issue-reconciler"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import {
  Opencode,
  type OpencodeLayerOptions,
  OpencodeSessionTelemetryLive,
  discoverOpenCodeHandoffEndpoint,
  mintOpenCodeSessionHandoff,
  openCodeBasicAuthFromPassword,
  openCodeSessionWebUrl,
  prepareRemoteSessionDirectory,
  resolveOpenCodeWebServer,
  resolveRemoteCheckoutServer,
  selectOpenCodeHandoffServer,
} from "@ready-for-agent/opencode"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  type CheckoutExecutionShape,
  SharedCapacityGateLive,
  localCheckoutExecution,
  makeLifecycleStepsLive,
  makeWorkItemLifecycleLive,
} from "@ready-for-agent/work-item-lifecycle"
import type { ApplicationRequestContext } from "../application-request-context.js"
import { READY_FOR_AGENT_VERSION } from "../generated/version.js"
import { ambientAzureDevOpsLayer } from "./ambient-azure-devops-layer.js"
import { ambientGitHubLayer } from "./ambient-github-layer.js"
import { ambientGitLabLayer } from "./ambient-gitlab-layer.js"
import { ambientLinearLayer } from "./ambient-linear-layer.js"
import {
  environmentConfigLayer,
  loadApplicationConfig,
} from "./application-config.js"
import { isExperimentalEnvironment } from "./experimental.js"
import {
  githubCredentialRecoveryLayer,
  resumeGitHubCredentialRecovery,
} from "./github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  GitHubOperationCoordinatorLive,
} from "./github-operation-coordinator.js"
import { makeIssueDiscoveryCadence } from "./issue-discovery-cadence.js"
import {
  jobWorkerLayer,
  refreshAfterGitHubCredentialRecovery,
} from "./job-worker.js"
import { readPowerSource } from "./power-source.js"
import { pullRequestEventsLayer } from "./pull-request-events.js"
import { makeRemoteCheckoutScope } from "./remote-checkout.js"
import { remoteWorkItemCheckoutLayer } from "./remote-work-item-checkout.js"
import {
  makeRepositoryWebhooks,
  readWebhookDestinations,
} from "./repository-webhooks.js"
import { inspectBackendsAtStartup } from "./startup-backend-inspection.js"

export interface Application {
  readonly context: ApplicationRequestContext
  readonly dispose: () => Promise<void>
}

export interface CreateApplicationOptions {
  readonly checkoutExecution?: CheckoutExecutionShape
  readonly startWorker?: boolean
  /** Tests that do not exercise backend discovery can skip its live CLI probes. */
  readonly inspectAgentBackendsOnStartup?: boolean
  /**
   * Explicit OpenCode server. When set, agent turns, telemetry reads, and
   * Open in OpenCode use this address instead of shared-service discovery.
   * Also read from `READY_FOR_AGENT_OPENCODE_SERVER` when this option is omitted.
   */
  readonly openCodeServerBaseUrl?: string
  /**
   * Password for the explicit server only. Stays in memory. Also read from
   * `OPENCODE_PASSWORD` when an explicit server URL is set and this is omitted.
   */
  readonly openCodeServerPassword?: string
}

type PlatformServices =
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path

const makeResolveRuntime = (
  platformLayer: Layer.Layer<PlatformServices>,
  openCode: OpencodeLayerOptions,
  claudeRemote: ClaudeRemoteControl,
): ResolveAgentBackendRuntime => {
  const backendLayers = (backendId: AgentBackendId) => {
    if (backendId === AGENT_BACKEND_IDS.grok) {
      return Layer.mergeAll(
        Grok.layer().pipe(Layer.provide(platformLayer)),
        GrokSessionTelemetryLive(),
      )
    }
    if (backendId === AGENT_BACKEND_IDS.codex) {
      return Layer.mergeAll(
        Codex.layer().pipe(Layer.provide(platformLayer)),
        CodexSessionTelemetryLive(),
      )
    }
    if (backendId === AGENT_BACKEND_IDS.claude) {
      return Layer.mergeAll(
        Claude.layer({ remoteControl: claudeRemote }).pipe(
          Layer.provide(platformLayer),
        ),
        ClaudeSessionTelemetryLive(),
      )
    }
    return Layer.mergeAll(
      Opencode.layer(openCode).pipe(Layer.provide(platformLayer)),
      OpencodeSessionTelemetryLive(
        openCode.server === undefined ? {} : { server: openCode.server },
      ),
    )
  }

  return (backendId: AgentBackendId) => {
    const registration = resolveActiveRegistration(backendId)
    return Effect.gen(function* () {
      const adapter = yield* AgentBackend
      const telemetry = yield* SessionTelemetryProvider
      return {
        registration,
        adapter,
        telemetry,
      }
    }).pipe(Effect.provide(backendLayers(registration.descriptor.id)))
  }
}

export const createApplication = async (
  environment: Partial<Record<string, string | undefined>> = process.env,
  options: CreateApplicationOptions = {},
): Promise<Application> => {
  const configLayer = environmentConfigLayer(environment)
  const destinations = readWebhookDestinations(environment)
  const config = await Effect.runPromise(loadApplicationConfig(environment))
  const databaseLayer = DbServiceLive.pipe(Layer.provideMerge(DatabaseLive))
  const toolCwd = config.hostToolCwd
  const platformLayer = BunChildProcessSpawner.layer.pipe(
    Layer.provideMerge(Layer.merge(BunFileSystem.layer, BunPath.layer)),
  )
  const githubOperationCoordinatorLayer = GitHubOperationCoordinatorLive.pipe(
    Layer.provide(databaseLayer),
  )
  const githubLayer = ambientGitHubLayer({ workspaceRoot: toolCwd }).pipe(
    Layer.provide(databaseLayer),
    Layer.provide(platformLayer),
  )
  const gitlabLayer = ambientGitLabLayer({
    workspaceRoot: toolCwd,
    environment,
  }).pipe(Layer.provide(platformLayer))
  const azureDevOpsLayer = ambientAzureDevOpsLayer({ environment })
  const linearLayer = ambientLinearLayer({ environment })
  const reconcilerLayer = IssueReconcilerLive.pipe(
    Layer.provideMerge(databaseLayer),
    Layer.provideMerge(githubLayer),
    Layer.provideMerge(gitlabLayer),
    Layer.provideMerge(azureDevOpsLayer),
    Layer.provideMerge(linearLayer),
  )
  const queueLayer = SqliteQueueServiceLive.pipe(
    Layer.provideMerge(databaseLayer),
  )

  // Seed Active with the full selected-or-in-use set (harness default ∪
  // repository overrides ∪ unfinished Work Item captures). Also pass Config's
  // selected backend as selectedBackendId so the process-wide proxy follows
  // the harness default even when other backends are also Active.
  // GraphQL Save paths re-sync via setSelectedOrInUse after settings changes.
  //
  // Boot read lives in the layer graph (not a pre-runtime Effect.runPromise)
  // so it shares ManagedRuntime's databaseLayer memoization. Typed recovery
  // (orElseSucceed) falls back on expected DB errors only; defects stay
  // visible. Seeding failure must not prevent startup.
  const explicitOpenCodeServerBase =
    options.openCodeServerBaseUrl?.trim() ||
    environment.READY_FOR_AGENT_OPENCODE_SERVER?.trim() ||
    undefined
  const explicitOpenCodeHeaders = openCodeBasicAuthFromPassword(
    options.openCodeServerPassword ??
      (explicitOpenCodeServerBase === undefined
        ? undefined
        : environment.OPENCODE_PASSWORD),
  )
  const openCodeServer =
    explicitOpenCodeServerBase === undefined
      ? undefined
      : {
          baseUrl: explicitOpenCodeServerBase,
          ...(explicitOpenCodeHeaders === undefined
            ? {}
            : { headers: explicitOpenCodeHeaders }),
        }
  const stateDirectory = join(
    environment.XDG_STATE_HOME || join(toolCwd, ".local", "state"),
    "ready-for-agent",
  )
  const remoteSessionDirectory = join(stateDirectory, "remote-sessions")
  const remoteCheckoutServer = Effect.tryPromise({
    try: () => prepareRemoteSessionDirectory(remoteSessionDirectory),
    catch: () =>
      new AgentBackendConfigError({
        message: `Could not write the remote session files in ${remoteSessionDirectory}.`,
      }),
  }).pipe(
    Effect.andThen(
      resolveRemoteCheckoutServer({
        remoteSessionDirectory,
        environment,
        ...(openCodeServer === undefined ? {} : { server: openCodeServer }),
      }),
    ),
  )
  const claudeRemote = new ClaudeRemoteControl()
  const resolveRuntime = makeResolveRuntime(
    platformLayer,
    {
      ...(openCodeServer === undefined ? {} : { server: openCodeServer }),
      remoteCheckoutServer,
      remoteSessionDirectory,
    },
    claudeRemote,
  )
  const selectSessionHandoffServer = async () =>
    openCodeServer === undefined
      ? selectOpenCodeHandoffServer({
          connection: { kind: "default" },
          discovered: await discoverOpenCodeHandoffEndpoint(),
        })
      : selectOpenCodeHandoffServer({
          connection: { kind: "explicit", ...openCodeServer },
        })
  const defaultActiveBackendSeed = {
    selectedBackendId: AGENT_BACKEND_IDS.opencode,
    initialBackendIds: [
      AGENT_BACKEND_IDS.opencode,
    ] as ReadonlyArray<AgentBackendId>,
  }
  const activeLayer = Layer.unwrap(
    Effect.gen(function* () {
      const db = yield* DbService
      const boot = yield* Effect.gen(function* () {
        const [config, selectedOrInUse] = yield* Effect.all([
          db.getConfig,
          db.listSelectedOrInUseBackendIds,
        ])
        const selectable = selectedOrInUse.filter((id): id is AgentBackendId =>
          isSelectableAgentBackendId(id),
        )
        const selectedBackendId = isSelectableAgentBackendId(
          config.selectedAgentBackend,
        )
          ? config.selectedAgentBackend
          : AGENT_BACKEND_IDS.opencode
        return {
          selectedBackendId,
          initialBackendIds:
            selectable.length > 0 ? selectable : [selectedBackendId],
        }
      }).pipe(Effect.orElseSucceed(() => defaultActiveBackendSeed))

      return ActiveAgentBackendLive({
        initialBackendIds: boot.initialBackendIds,
        selectedBackendId: boot.selectedBackendId,
        resolveRuntime,
      })
    }),
  ).pipe(Layer.provide(databaseLayer))

  // One admission gate for lifecycle turns, including CI Repair Work Items.
  const admissionLayer = SharedCapacityGateLive.pipe(
    Layer.provideMerge(databaseLayer),
  )
  const checkout = options.checkoutExecution ?? localCheckoutExecution
  const remoteCheckouts = makeRemoteCheckoutScope()
  const remoteCheckoutLayer = remoteWorkItemCheckoutLayer({
    checkouts: remoteCheckouts,
    openCodeServer: remoteCheckoutServer,
    githubToken: resolveGitHubCliToken(GITHUB_HOST, { cwd: toolCwd }).pipe(
      Effect.provide(platformLayer),
    ),
    attemptsDirectory: join(stateDirectory, "microvm-attempts"),
    // The preflight may run next to a Harness that is using its MicroVMs.
    reconcile: options.startWorker !== false,
  }).pipe(Layer.provide(databaseLayer))
  const lifecycleLayer = makeWorkItemLifecycleLive({
    inspectCwd: toolCwd,
  }).pipe(
    Layer.provide(pullRequestEventsLayer({ workspaceRoot: toolCwd })),
    Layer.provideMerge(
      makeLifecycleStepsLive({
        ...checkout,
        beforeRemove: (cwd) =>
          claudeRemote
            .releaseWorktree(cwd)
            .pipe(
              Effect.andThen(() => checkout.beforeRemove?.(cwd) ?? Effect.void),
            ),
      }).pipe(Layer.provide(remoteCheckoutLayer)),
    ),
    Layer.provideMerge(admissionLayer),
    Layer.provideMerge(databaseLayer),
    Layer.provideMerge(queueLayer),
    Layer.provideMerge(activeLayer),
    Layer.provideMerge(githubLayer),
    Layer.provideMerge(gitlabLayer),
    Layer.provideMerge(azureDevOpsLayer),
    Layer.provideMerge(linearLayer),
    Layer.provide(platformLayer),
  )
  const cadence = makeIssueDiscoveryCadence(readPowerSource())
  const workerLayer = jobWorkerLayer({ cadence }).pipe(
    Layer.provideMerge(queueLayer),
    Layer.provideMerge(reconcilerLayer),
    Layer.provideMerge(lifecycleLayer),
    Layer.provideMerge(gitlabLayer),
    Layer.provideMerge(azureDevOpsLayer),
    Layer.provideMerge(linearLayer),
  )
  const loggingLayer = Logger.layer([Logger.consolePretty({ colors: false })])
  const localGitLayer = LocalGit.layer.pipe(Layer.provide(platformLayer))
  const directoryPickerLayer = DirectoryPicker.layer().pipe(
    Layer.provide(platformLayer),
  )
  const applicationServices =
    options.startWorker === false
      ? Layer.mergeAll(
          reconcilerLayer,
          queueLayer,
          gitlabLayer,
          linearLayer,
          activeLayer,
          lifecycleLayer,
          localGitLayer,
          directoryPickerLayer,
          loggingLayer,
        )
      : Layer.mergeAll(
          reconcilerLayer,
          workerLayer,
          queueLayer,
          gitlabLayer,
          linearLayer,
          activeLayer,
          lifecycleLayer,
          localGitLayer,
          directoryPickerLayer,
          loggingLayer,
        )
  const appLayer = applicationServices.pipe(
    Layer.provideMerge(githubOperationCoordinatorLayer),
    Layer.provide(
      githubCredentialRecoveryLayer(refreshAfterGitHubCredentialRecovery).pipe(
        Layer.provide(queueLayer),
      ),
    ),
    Layer.provide(configLayer),
  )
  const runtime = ManagedRuntime.make(appLayer)

  try {
    await runtime.runPromise(
      Effect.gen(function* () {
        if (options.inspectAgentBackendsOnStartup === false) return

        // Automatic startup inspection with a one-shot malformed-output
        // confirmation (issue #1076), then default-backend operator guidance.
        const guidance = yield* inspectBackendsAtStartup({
          cwd: toolCwd,
          inspectTimeout: "30 seconds",
          previewTimeout: "8 seconds",
        })
        if (guidance !== null) {
          yield* Effect.sync(() => {
            console.info(guidance)
          })
        }
      }),
    )
  } catch (error) {
    try {
      await runtime.dispose()
    } finally {
      await claudeRemote.dispose()
    }
    throw error
  }

  const webhooks = await runtime.runPromise(
    makeRepositoryWebhooks(destinations),
  )
  if (options.startWorker !== false) {
    runtime.runFork(
      resumeGitHubCredentialRecovery().pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not resume GitHub credential recovery", {
            error,
          }),
        ),
      ),
    )
  }
  const githubCoordinator = await runtime.runPromise(GitHubOperationCoordinator)
  const deliveries =
    Object.keys(destinations).length && options.startWorker !== false
      ? runtime.runFork(webhooks.worker)
      : undefined
  return {
    context: {
      webhookSubscriptions: webhooks.subscriptions,
      graphqlApi: createGraphqlApi(runtime, {
        agentBackendCwd: toolCwd,
        version: READY_FOR_AGENT_VERSION,
        experimental: isExperimentalEnvironment(environment),
        githubThrottleRetryAt: () =>
          githubCoordinator.throttleStatus()?.retryAt ?? null,
        issueDiscoveryDelaySeconds: cadence.delaySeconds,
        resolveClaudeSessionUrl: (sessionId) =>
          claudeRemote.sessionUrl(sessionId),
        resolveOpenCodeSessionUrl: async ({ sessionId }) => {
          const selected = await resolveOpenCodeWebServer(
            await selectSessionHandoffServer(),
          )
          return selected.kind === "server"
            ? openCodeSessionWebUrl({
                serverBase: selected.baseUrl,
                webRoute: selected.webRoute,
                sessionId,
              })
            : null
        },
        prepareOpenCodeSessionHandoff: async ({ sessionId }) => {
          const selected = await resolveOpenCodeWebServer(
            await selectSessionHandoffServer(),
          )
          const handoff = await mintOpenCodeSessionHandoff({
            server: selected,
            sessionId,
          })
          if (handoff.kind === "unavailable") {
            return { unavailableReason: handoff.message }
          }
          return handoff.launch
        },
      }),
    },
    dispose: async () => {
      try {
        if (deliveries) await Effect.runPromise(Fiber.interrupt(deliveries))
        try {
          await remoteCheckouts.dispose()
        } finally {
          await runtime.dispose()
        }
      } finally {
        await claudeRemote.dispose()
      }
    },
  }
}
