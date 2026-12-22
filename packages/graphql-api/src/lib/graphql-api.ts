import { join } from "node:path"
import {
  getHomeDir,
  loadSharedConfigFiles,
  readFile,
} from "@smithy/core/config"
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  type ManagedRuntime,
  Result,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { GraphQLError } from "graphql"
import { createSchema, createYoga } from "graphql-yoga"
import {
  AGENT_BACKEND_IDS,
  ActiveAgentBackend,
  type AgentBackendId,
  type AgentBackendRuntimeStatus,
  type AgentBackendStatus,
  type AgentTurnTail,
  type SessionTelemetry,
  type SessionTelemetryAvailability,
  capabilitySupported,
  getBuiltInAgentBackend,
  isSelectableAgentBackendId,
  listSelectableAgentBackendInfos,
  toAgentBackendStatus,
} from "@ready-for-agent/agent-backend"
import {
  AzureDevOpsService,
  azureDevOpsVaultAccount,
} from "@ready-for-agent/azure-devops-service"
import {
  DbService,
  type Forge,
  InvalidConfigInputError,
  InvalidRepositorySettingsError,
  type MergePolicy,
  RemoteExecution,
  RepositoryNotFoundError,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import { resolvedCiFailureIncidentHistorySinceMs } from "@ready-for-agent/forge-contract"
import {
  GitHubService,
  isGitHubAuthenticationError,
} from "@ready-for-agent/github-service"
import {
  GitLabService,
  gitlabVaultAccount,
} from "@ready-for-agent/gitlab-service"
import { typeDefs } from "@ready-for-agent/graphql-schema"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import {
  classifyIntakeCandidates,
  isIssueTracker,
  persistedIssueIdentity,
} from "@ready-for-agent/lifecycle-model"
import {
  LINEAR_API_KEY_SECRET_NAME,
  LINEAR_VAULT_ACCOUNT,
  LINEAR_VAULT_PROVIDER,
  LinearService,
} from "@ready-for-agent/linear-service"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import type { QueueService } from "@ready-for-agent/queue-service"
import {
  COMPLETED_WORK_ITEMS_DEFAULT_PAGE_SIZE,
  COMPLETED_WORK_ITEMS_MAX_PAGE_SIZE,
  type ExecutionProfileUpdatePatch,
  type SpecWaiverConfirmation,
  TIMING_AGENT_BACKEND_MAX_LENGTH,
  TIMING_MODEL_MAX_LENGTH,
  WorkItemLifecycle,
  type WorkItemRecord,
  type WorkItemsListKind,
  decodeWorkItemMergePolicy,
  filterWorkItemsByListKind,
  forgeObservation,
  resolveExecutionProfileSelection,
} from "@ready-for-agent/work-item-lifecycle"
import {
  commandExistsOnPath,
  resolveAddRepositoryCommand,
} from "./add-repository-command.js"
import {
  ciGateCatalogErrorMessage,
  resolveSelectedCiGateDefinitions,
} from "./ci-gate-definitions.js"
import {
  ciRepairPullRequestUrl,
  projectCiFailureIncident,
  projectRepositoryCiGate,
} from "./ci-gate-projection.js"
import {
  activateRepositoryPolling,
  enqueueRefreshRepositoryJob,
  suspendRepositoryPolling,
} from "./issue-polling.js"
import {
  buildKanbanSourceSet,
  includeWorkItemOnIssueBoard,
  projectKanbanLanes,
} from "./kanban-projection.js"
import {
  deriveRepositoryCiGateStatus,
  observeRepositoryCiGate,
} from "./observe-repository-ci-gate.js"
import {
  attachProviderRecovery,
  attachedProviderRecovery,
  toGraphqlProviderRecovery,
  toProviderRecoverySnapshot,
} from "./provider-recovery-projection.js"
import {
  RepositoryCredentialError,
  activatePollingIfCredentialed,
  azureDevOpsTokenSecretName,
  githubTokenSecretName,
  gitlabHasAmbientCredentialsBounded,
  gitlabTokenSecretName,
  hasAzureDevOpsAmbientCredential,
  hasLinearAmbientCredential,
  linearCredential,
  repositoryCredential,
  withKeymaxxerMetadataTimeout,
} from "./repository-credentials.js"
import {
  issueSyncWorkItems,
  startRepositoryIntake,
} from "./repository-intake.js"
import { preflightRepositoryIntake } from "./repository-intake-preflight.js"
import {
  WorkItemNotInRepositoryError,
  retryWorkItems,
} from "./repository-retry.js"
import {
  githubAuthenticationRemediation,
  toGraphQLError,
} from "./to-graphql-error.js"
import { validateAgentModelsAgainstCatalog } from "./validate-agent-models.js"
import { projectWorkItemCiRepair } from "./work-item-ci-repair-projection.js"
import {
  lifecycleLabels,
  projectSpecWaiverDecision,
  workIssueProjection,
  workItemCanResume,
  workItemCanRetry,
  workItemDecisionRequest,
  workItemHasActiveStepRun,
  workItemIsTerminal,
  workItemLatestStepRunDetail,
  workItemLatestStepRunReason,
  workItemPostponedUntil,
  workItemStateLabel,
  workItemStatus,
  workItemStatusLabel,
  workItemStatusMessage,
} from "./work-item-projection.js"

type AddRepositoryArgs = {
  input: {
    forge: Forge
    forgeHost: string
    projectPath: string
    localPath: string
    isBare: boolean
  }
}

type AddLocalRepositoryArgs = {
  path: string
}

type RefreshRepositoryArgs = {
  repositoryId: string
}

type RemoveRepositoryArgs = {
  repositoryId: string
}

type RepositoryCredentialArgs = {
  repositoryId: string
}

type UpdateConfigArgs = {
  input: {
    selectedAgentBackend: string
    defaultModel?: string | null
    defaultThinkingLevel?: string | null
    reviewModel?: string | null
    reviewThinkingLevel?: string | null
    maxConcurrentAgentTurns: number
    maxConcurrentWorkItems: number
    remoteExecution?: RemoteExecution | null
    /**
     * Undefined leaves the stored maximum unchanged. Null means keep retrying.
     */
    providerRecoveryMaxWaitMs?: number | null
  }
}

type UpdateRepositorySettingsArgs = {
  input: {
    repositoryId: string
    forge?: Forge
    forgeHost?: string
    projectPath?: string
    paused: boolean
    /**
     * Undefined when the client omits the field (leave override unchanged).
     * Null clears the override (inherit harness default).
     */
    selectedAgentBackend?: string | null
    defaultModel: string | null
    defaultThinkingLevel: string | null
    reviewModel: string | null
    reviewThinkingLevel: string | null
    mergePolicy: "OFF" | "CLASSIFY" | "ALWAYS"
    includeAllIssueAuthors: boolean
    waitForReadyForReviewChecks: boolean
    /** Omitted leaves the stored opt-in unchanged. */
    automaticCiRepair?: boolean
    selectedCiGateDefinitionIdentities?: readonly string[] | null
    issueTracker?: string | null
    linearProjectId?: string | null
    linearProjectName?: string | null
    linearWorkflowStatuses?:
      | readonly {
          readonly teamId: string
          readonly teamKey: string
          readonly teamName: string
          readonly inProgressStateId: string
          readonly inProgressStateName: string
          readonly doneStateId: string
          readonly doneStateName: string
        }[]
      | null
  }
}

type GraphqlMergePolicy = "OFF" | "CLASSIFY" | "ALWAYS"

const providerRecoveryFor = (workItem: WorkItemRecord) =>
  Effect.gen(function* () {
    const attached = attachedProviderRecovery(workItem)
    if (attached !== undefined) {
      return attached
    }
    const db = yield* DbService
    return yield* db.getProviderRecoveryEpisode(workItem.id)
  })

const toGraphqlMergePolicy = (policy: MergePolicy): GraphqlMergePolicy => {
  switch (policy) {
    case "off":
      return "OFF"
    case "classify":
      return "CLASSIFY"
    case "always":
      return "ALWAYS"
  }
}

const fromGraphqlMergePolicy = (value: GraphqlMergePolicy): MergePolicy => {
  switch (value) {
    case "OFF":
      return "off"
    case "CLASSIFY":
      return "classify"
    case "ALWAYS":
      return "always"
  }
}

type IssuesArgs = {
  repositoryId: string
}

type WorkItemsArgs = IssuesArgs & {
  nativeId?: string
  includeOffBoard: boolean
  listKind?: "WORKING" | "FAILED" | "COMPLETED"
  limit?: number
}

type CompletedWorkItemsArgs = {
  page?: number | null
  pageSize?: number | null
}

type CommittedPullRequestsCountArgs = {
  from: string
  to: string
}

/** Normalize 1-based page / pageSize for historical Completed pagination. */
const normalizeCompletedWorkItemsPage = (
  page: number | null | undefined,
  pageSize: number | null | undefined,
): { page: number; pageSize: number } => {
  const normalizedPage =
    page === null || page === undefined || !Number.isFinite(page)
      ? 1
      : Math.max(1, Math.trunc(page))
  const normalizedPageSize =
    pageSize === null ||
    pageSize === undefined ||
    !Number.isFinite(pageSize) ||
    pageSize < 1
      ? COMPLETED_WORK_ITEMS_DEFAULT_PAGE_SIZE
      : Math.min(COMPLETED_WORK_ITEMS_MAX_PAGE_SIZE, Math.trunc(pageSize))
  return { page: normalizedPage, pageSize: normalizedPageSize }
}

type SessionArgs = {
  workItemId: string
}

type WorkItemBySessionIdArgs = {
  sessionId: string
}

type KanbanStatusArgs = {
  repositoryId?: string | null
}

const toGraphqlSessionAvailability = (
  availability: SessionTelemetryAvailability,
): "AVAILABLE" | "MISSING" | "UNAVAILABLE" | "UNSUPPORTED" => {
  if (availability === "available") return "AVAILABLE"
  if (availability === "missing") return "MISSING"
  if (availability === "unsupported") return "UNSUPPORTED"
  return "UNAVAILABLE"
}

const toGraphqlBackend = (backend: {
  readonly id: string
  readonly label: string
}) => ({
  id: backend.id,
  label: backend.label,
})

const toGraphqlSession = (
  session: SessionTelemetry,
  agentTurnTailSupported: boolean,
) => ({
  id: session.id,
  availability: toGraphqlSessionAvailability(session.availability),
  backend: toGraphqlBackend(session.backend),
  model:
    session.model === null
      ? null
      : {
          providerId: session.model.providerId,
          id: session.model.id,
          thinkingLevel: session.model.thinkingLevel,
        },
  tokens: session.tokens,
  cost: session.cost,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  diagnostic: session.diagnostic ?? null,
  agentTurnTailSupported,
})

const toGraphqlAgentTurnTailItem = (item: AgentTurnTail["items"][number]) => {
  if (item.kind === "assistant_text") {
    return {
      __typename: "AgentTurnTailAssistantText" as const,
      at: item.at,
      text: item.text,
      truncated: item.truncated,
    }
  }
  return {
    __typename: "AgentTurnTailTool" as const,
    at: item.at,
    name: item.name,
    status: item.status,
  }
}

const toGraphqlAgentTurnTail = (tail: AgentTurnTail) => ({
  availability: toGraphqlSessionAvailability(tail.availability),
  backend: toGraphqlBackend(tail.backend),
  items: tail.items.map(toGraphqlAgentTurnTailItem),
  jumpHint: tail.jumpHint,
  diagnostic: tail.diagnostic ?? null,
})

const agentTurnTailSupportedFor = (backendId: string): boolean => {
  const registration = getBuiltInAgentBackend(backendId)
  if (registration === undefined) {
    return false
  }
  return capabilitySupported(registration, "AgentTurnTail")
}

const toGraphqlProvider = (
  provider: AgentBackendStatus["provider"] | null | undefined,
) =>
  provider === null || provider === undefined
    ? null
    : { id: provider.id, label: provider.label }

const toGraphqlAgentBackendStatus = (
  status: AgentBackendStatus | AgentBackendRuntimeStatus,
) => {
  const singular: AgentBackendStatus =
    "selectedBackend" in status ? status : toAgentBackendStatus(status)
  return {
    backend: toGraphqlBackend(singular.selectedBackend),
    selectedBackend: toGraphqlBackend(singular.selectedBackend),
    activeBackend: toGraphqlBackend(singular.activeBackend),
    kind: singular.kind.toUpperCase(),
    reason: singular.reason,
    models: singular.models,
    provider: toGraphqlProvider(singular.provider),
    warnings: [...singular.warnings],
  }
}

const effectiveAgentBackendId = (
  repositoryOverride: string | null,
  harnessDefault: string,
): string => repositoryOverride ?? harnessDefault

const inspectInput = (cwd: string) =>
  ({
    cwd,
    timeout: "30 seconds" as const,
  }) satisfies { cwd: string; timeout: "30 seconds" }

const toGraphqlAgentBackendPreview = (preview: {
  readonly backend: AgentBackendStatus["selectedBackend"]
  readonly kind: "ready" | "unavailable"
  readonly reason: string | null
  readonly models: AgentBackendStatus["models"]
  readonly provider: AgentBackendStatus["provider"]
  readonly warnings: ReadonlyArray<string>
}) => ({
  backend: toGraphqlBackend(preview.backend),
  kind: preview.kind.toUpperCase(),
  reason: preview.reason,
  models: preview.models,
  provider: toGraphqlProvider(preview.provider),
  warnings: [...preview.warnings],
})

const resolveWorkItemBackend = (agentBackendId: string) => {
  const registration = getBuiltInAgentBackend(agentBackendId)
  if (registration !== undefined) {
    return registration.descriptor
  }
  return { id: agentBackendId, label: agentBackendId }
}

const parseIsoInstantMs = (value: string, field: string): number => {
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) {
    throw new GraphQLError(`Invalid ISO instant for ${field}: ${value}`, {
      extensions: { code: "BAD_USER_INPUT" },
    })
  }
  return ms
}

const parseTimingIdentity = (
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string | null => {
  if (value == null) {
    return null
  }
  if (typeof value !== "string") {
    throw new GraphQLError(`Invalid ${field}`, {
      extensions: { code: "BAD_USER_INPUT" },
    })
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return null
  }
  if (trimmed.length > maxLength) {
    throw new GraphQLError(`${field} is too long`, {
      extensions: { code: "BAD_USER_INPUT" },
    })
  }
  return trimmed
}

const toGraphqlModelHistory = (
  history: "unknown" | "partial" | "complete",
): "UNKNOWN" | "PARTIAL" | "COMPLETE" => {
  switch (history) {
    case "unknown":
      return "UNKNOWN"
    case "partial":
      return "PARTIAL"
    case "complete":
      return "COMPLETE"
    default: {
      const _exhaustive: never = history
      return _exhaustive
    }
  }
}

const toWorkItemsListKind = (
  listKind: WorkItemsArgs["listKind"],
): WorkItemsListKind | undefined => {
  if (listKind === "WORKING") return "working"
  if (listKind === "FAILED") return "failed"
  if (listKind === "COMPLETED") return "completed"
  return undefined
}

type ImplementNowArgs = IssuesArgs & {
  nativeId: string
}

type ImplementWithArgs = ImplementNowArgs & {
  leafOnly: boolean
  profile: {
    readonly agentBackendId: string
    readonly buildModel: string
    readonly buildThinkingLevel?: string | null
    readonly reviewSameAsBuild: boolean
    readonly reviewModel?: string | null
    readonly reviewThinkingLevel?: string | null
  }
  options?: {
    readonly mergePolicy: GraphqlMergePolicy
    readonly implementLocally: boolean
  } | null
}

type WorkItemArgs = {
  workItemId: string
}

type UpdateWorkItemExecutionProfileArgs = WorkItemArgs & {
  readonly repositoryId?: string | null
  readonly profile: {
    readonly buildModel?: string | null
    readonly buildThinkingLevel?: string | null
    readonly reviewSameAsBuild?: boolean | null
    readonly reviewModel?: string | null
    readonly reviewThinkingLevel?: string | null
  }
}

const executionProfileUpdatePatch = (
  profile: UpdateWorkItemExecutionProfileArgs["profile"],
): ExecutionProfileUpdatePatch => ({
  ...(profile.buildModel !== undefined
    ? { buildModel: profile.buildModel ?? "" }
    : {}),
  ...(profile.buildThinkingLevel !== undefined
    ? { buildThinkingLevel: profile.buildThinkingLevel }
    : {}),
  ...(profile.reviewSameAsBuild !== undefined &&
  profile.reviewSameAsBuild !== null
    ? { reviewSameAsBuild: profile.reviewSameAsBuild }
    : {}),
  ...(profile.reviewModel !== undefined
    ? { reviewModel: profile.reviewModel ?? "" }
    : {}),
  ...(profile.reviewThinkingLevel !== undefined
    ? { reviewThinkingLevel: profile.reviewThinkingLevel }
    : {}),
})

type RetryWorkItemsArgs = {
  repositoryId: string
  selector: {
    nativeId?: string | null
    workItemId?: string | null
    allRetryable?: boolean | null
  }
  maxAutonomousRetries?: number | null
}

type ResetWorkItemArgs = WorkItemArgs

type StartRepositoryCiRepairArgs = {
  repositoryId: string
}

const toGraphqlWorkItemOrigin = (
  origin: WorkItemRecord["origin"],
): "ISSUE" | "CI_REPAIR" | "SPEC_VALIDATION" => {
  switch (origin) {
    case "issue":
      return "ISSUE"
    case "ci_repair":
      return "CI_REPAIR"
    case "spec_validation":
      return "SPEC_VALIDATION"
    default: {
      const _exhaustive: never = origin
      return _exhaustive
    }
  }
}

export type GraphqlServices =
  | DbService
  | GitHubService
  | GitLabService
  | AzureDevOpsService
  | LinearService
  | KeymaxxerService
  | ActiveAgentBackend
  | QueueService
  | WorkItemLifecycle
  | LocalGit
  | DirectoryPicker

export type GraphqlRuntime = ManagedRuntime.ManagedRuntime<
  GraphqlServices,
  unknown
>

/** Yoga provides the HTTP Request on context; its signal drives Effect interruption. */
export type GraphqlRequestContext = {
  readonly request: Request
}

export const isSameOriginRequest = (request: Request): boolean => {
  const origin = request.headers.get("origin")
  return origin === null || origin === new URL(request.url).origin
}

/**
 * Forge identity verification at add / identity-change time. GitLab and
 * Azure DevOps revalidate against their APIs before persistence; GitHub
 * still passes through like the identity-defaulting posture below.
 * Ready Issue listing stays in `@ready-for-agent/issue-reconciler`.
 */
const loadCiGateCatalog = Effect.fn("graphql-api.loadCiGateCatalog")(
  function* (repository: {
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
  }) {
    const identity = {
      forge: repository.forge,
      forgeHost: repository.forgeHost,
      projectPath: repository.projectPath,
    }
    const forge = repository.forge
    if (forge !== "github" && forge !== "gitlab" && forge !== "azure-devops") {
      return { kind: "loaded" as const, definitions: [] }
    }
    const observations = yield* forgeObservation({ ...repository, forge })
    return yield* observations
      .listCiGateCatalog(identity, { origin: "operator" })
      .pipe(
        Effect.map((definitions) => ({
          kind: "loaded" as const,
          definitions,
        })),
        Effect.catch((error) =>
          Effect.succeed({
            kind: "unavailable" as const,
            message: ciGateCatalogErrorMessage(error),
            authenticationError:
              error._tag === "GitHubRequestError" &&
              isGitHubAuthenticationError(error)
                ? error
                : undefined,
          }),
        ),
      )
  },
)

const resolveRepositoryCiGateSelection = Effect.fn(
  "graphql-api.resolveRepositoryCiGateSelection",
)(function* (input: {
  readonly repository: {
    readonly id: string
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
  }
  readonly identities: readonly string[] | null | undefined
  readonly identityChanging: boolean
}) {
  if (input.identities == null) return undefined
  const db = yield* DbService
  const existing = yield* db.listCiGateDefinitions(input.repository.id)
  const requested = new Set(input.identities.map((id) => id.trim()))
  if (
    !input.identityChanging &&
    input.identities.length === existing.length &&
    existing.every(({ identity }) => requested.has(identity))
  ) {
    return undefined
  }
  if (input.identities.length === 0) return []
  const catalog = yield* loadCiGateCatalog(input.repository)
  return yield* resolveSelectedCiGateDefinitions({
    requestedIdentities: input.identities,
    existing,
    catalog,
  })
})

const verifyRepositoryIdentity = Effect.fn(
  "graphql-api.verifyRepositoryIdentity",
)(function* (identity: {
  readonly forge: Forge
  readonly forgeHost: string
  readonly projectPath: string
}) {
  if (identity.forge === "gitlab") {
    const gitlab = yield* GitLabService
    const resolved = yield* gitlab.verifyProject(identity)
    return {
      forge: identity.forge,
      forgeHost: resolved.forgeHost,
      projectPath: resolved.projectPath,
    }
  }
  if (identity.forge === "azure-devops") {
    const azureDevOps = yield* AzureDevOpsService
    const resolved = yield* azureDevOps.verifyProject(identity)
    return {
      forge: identity.forge,
      forgeHost: resolved.forgeHost,
      projectPath: resolved.projectPath,
    }
  }
  return identity
})

const toNativeResponse = (response: unknown): Response => {
  if (response instanceof Response) return response

  const compatibleResponse = response as Response
  return new Response(compatibleResponse.body, {
    headers: compatibleResponse.headers,
    status: compatibleResponse.status,
    statusText: compatibleResponse.statusText,
  })
}

/**
 * Bound for GraphQL-facing Keymaxxer metadata (list / find secret).
 * Long enough for an operator unlock dialog; short enough that an abandoned
 * wait does not freeze the Harness UI forever.
 */
export const DEFAULT_KEYMAXXER_METADATA_TIMEOUT = Duration.seconds(60)

export const createGraphqlApi = <R>(
  runtime: ManagedRuntime.ManagedRuntime<GraphqlServices | R, unknown>,
  options: {
    readonly countClock?: Effect.Effect<number>
    readonly agentBackendCwd?: string
    /** @deprecated Use agentBackendCwd */
    readonly opencodeCwd?: string
    readonly commandExists?: (command: string) => boolean
    /**
     * Bound for GraphQL Keymaxxer metadata waits (repositoryCredentials, etc.).
     * Defaults to {@link DEFAULT_KEYMAXXER_METADATA_TIMEOUT}.
     */
    readonly keymaxxerMetadataTimeout?: Duration.Duration
    /**
     * Process environment for Claude Code Bedrock configuration mode (issue
     * #828). Defaults to `process.env`. Tests inject a map so mode metadata
     * does not depend on the host shell.
     */
    readonly environment?: Readonly<Record<string, string | undefined>>
    /**
     * Product version reported by `Query.version`. Defaults to `0.0.0` when
     * the host does not inject a build-time version.
     */
    readonly version?: string
    /**
     * Current GitHub throttle deadline in epoch milliseconds, read from the
     * in-memory coordinator. Null when not throttled.
     */
    readonly githubThrottleRetryAt?: () => number | null
    /**
     * Direct OpenCode Session URL on the resolved agent server.
     * Must not mint a pairing grant. Omitted means the action is unavailable.
     */
    readonly resolveOpenCodeSessionUrl?: (input: {
      readonly sessionId: string
    }) => Promise<string | null>
    readonly resolveClaudeSessionUrl?: (sessionId: string) => string | null
    /**
     * Click-time handoff. Mints a single-use pairing grant for the same
     * server the agent uses. Must not be called from list or poll resolvers.
     */
    readonly prepareOpenCodeSessionHandoff?: (input: {
      readonly sessionId: string
    }) => Promise<
      | {
          readonly connectUrl: string
          readonly sessionUrl: string
        }
      | { readonly unavailableReason: string }
    >
  } = {},
) => {
  const agentBackendCwd =
    options.agentBackendCwd ?? options.opencodeCwd ?? process.cwd()
  const commandExists = options.commandExists ?? commandExistsOnPath
  const keymaxxerMetadataTimeout =
    options.keymaxxerMetadataTimeout ?? DEFAULT_KEYMAXXER_METADATA_TIMEOUT
  const environment =
    options.environment ?? (process.env as Record<string, string | undefined>)
  // Read local profile names only. Never resolve credentials or contact AWS.
  const awsProfiles = async () => {
    const path =
      environment.AWS_CONFIG_FILE || join(getHomeDir(), ".aws", "config")
    const configFilepath = path.startsWith("~/")
      ? join(getHomeDir(), path.slice(2))
      : path
    const { configFile, credentialsFile } = await loadSharedConfigFiles({
      configFilepath,
      filepath: environment.AWS_SHARED_CREDENTIALS_FILE,
      ignoreCache: true,
    })
    // Smithy normalizes [services foo] and [profile services.foo] to the
    // same key. Check the original headers in its cached file for those names.
    // Accept whitespace (including tabs) after "profile". Names containing
    // spaces, even when quoted, are outside Smithy's supported profile syntax.
    const names = Object.keys(configFile)
    const ambiguous = /^(sso-session|services)\./
    const headers = new Set<string>()
    if (names.some((name) => ambiguous.test(name))) {
      const text = await readFile(configFilepath).catch(() => "")
      for (const match of text.matchAll(
        /^\s*\[profile\s+(["']?)([^\s"']+)\1\]\s*(?:[;#].*)?$/gm,
      )) {
        if (match[2]) headers.add(match[2])
      }
    }
    const profiles = names.filter(
      (name) => !ambiguous.test(name) || headers.has(name),
    )
    return [...new Set([...profiles, ...Object.keys(credentialsFile)])].sort()
  }
  const harnessVersion = options.version ?? "0.0.0"
  const prepareOpenCodeSessionHandoff = options.prepareOpenCodeSessionHandoff
  const resolveOpenCodeSessionUrl = async (
    backendId: string,
    sessionId: string | null | undefined,
  ): Promise<string | null> => {
    if (backendId !== AGENT_BACKEND_IDS.opencode || !sessionId?.trim())
      return null
    try {
      return (
        (await options.resolveOpenCodeSessionUrl?.({
          sessionId: sessionId.trim(),
        })) ?? null
      )
    } catch {
      return null
    }
  }
  const tokenProvisioning = Effect.runSync(Semaphore.make(1))

  /**
   * Run a resolver Effect with the HTTP request's AbortSignal so client
   * disconnect or fetch abort interrupts the fiber (and its finalizers).
   * Typed failures stay domain GraphQL errors; interruption is an
   * operation-level `REQUEST_CANCELLED` failure, not result data.
   */
  const runGraphql = <A>(
    effect: Effect.Effect<A, unknown, GraphqlServices>,
    context: GraphqlRequestContext,
  ): Promise<A> =>
    runtime
      .runPromiseExit(Effect.result(effect), {
        signal: context.request.signal,
      })
      .then((exit) => {
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) {
            throw new GraphQLError("Request cancelled", {
              extensions: { code: "REQUEST_CANCELLED" },
            })
          }
          throw toGraphQLError(Cause.squash(exit.cause))
        }
        const result = exit.value
        if (Result.isFailure(result)) {
          throw toGraphQLError(result.failure)
        }
        return result.success
      })

  const authoritativeCount = Effect.fn(
    "graphql-api.Repository.pullRequestCount",
  )(function* (repository: RepositoryRecord) {
    const forgeRepository = {
      forge: repository.forge,
      forgeHost: repository.forgeHost,
      projectPath: repository.projectPath,
    }
    // Forge is authoritative: open non-draft PRs/MRs regardless of
    // Work Item ownership. GitHub observation failures must reach
    // the dedicated query cache: converting one to zero would
    // overwrite a last-known count with false data. Azure DevOps
    // is not implemented and stays zero without a live call.
    const forge = repository.forge
    if (forge !== "github" && forge !== "gitlab") {
      return 0
    }
    const observations = yield* forgeObservation({
      ...repository,
      forge,
    })
    if (forge === "gitlab") {
      return yield* observations
        .countOpenNonDraftPullRequests(forgeRepository)
        .pipe(
          Effect.catchTags({
            GitLabProjectUnavailableError: () => Effect.succeed(0),
            GitLabRequestError: () => Effect.succeed(0),
          }),
        )
    }
    return yield* observations.countOpenNonDraftPullRequests(forgeRepository)
  })

  const countClock = options.countClock ?? Clock.currentTimeMillis
  type Observation = {
    repository: Pick<RepositoryRecord, "forge" | "forgeHost" | "projectPath">
    generation: number | undefined
    count: number | null
    refreshing: boolean
    nextAttempt: number
  }
  const counts = new Map<string, Observation>()
  const observeCount = Effect.fn(
    "graphql-api.Repository.pullRequestCountObservation",
  )(function* (repository: RepositoryRecord) {
    if (repository.forge !== "github") {
      return { count: yield* authoritativeCount(repository), refreshing: false }
    }
    const github = yield* GitHubService
    const now = yield* countClock
    const generation = github.pullRequestCountGeneration?.(repository)
    const previous = counts.get(repository.id)
    const entry: Observation =
      previous &&
      previous.generation === generation &&
      previous.repository.forgeHost === repository.forgeHost &&
      previous.repository.projectPath === repository.projectPath
        ? previous
        : {
            repository,
            generation,
            count: null,
            refreshing: false,
            nextAttempt: 0,
          }
    counts.set(repository.id, entry)
    if (!entry.refreshing && now >= entry.nextAttempt) {
      entry.refreshing = true
      // The runtime owns this lookup across request aborts. Only mutate the
      // captured entry: removal or credential replacement detaches it permanently.
      runtime.runFork(
        Effect.gen(function* () {
          const result = yield* Effect.result(
            github.countOpenNonDraftPullRequests({
              forge: "github",
              forgeHost: repository.forgeHost,
              projectPath: repository.projectPath,
            }),
          )
          const completed = yield* countClock
          if (Result.isSuccess(result)) {
            entry.count = result.success
            entry.nextAttempt = completed + 90_000
          } else {
            entry.nextAttempt =
              result.failure._tag === "GitHubThrottledError"
                ? result.failure.retryAt
                : completed + 10_000
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              entry.refreshing = false
            }),
          ),
        ),
      )
    }
    return {
      count: entry.count,
      refreshing: entry.refreshing,
      refreshAfterMs: entry.refreshing
        ? 2_000
        : Math.max(1_000, Math.min(120_000, entry.nextAttempt - now)),
    }
  })

  const listModels = Effect.fn("graphql-api.models")(function* () {
    const active = yield* ActiveAgentBackend
    const db = yield* DbService
    const config = yield* db.getConfig
    if (isSelectableAgentBackendId(config.selectedAgentBackend)) {
      const status = yield* active.getBackendStatus(
        config.selectedAgentBackend as AgentBackendId,
      )
      if (status !== null) {
        return status.models
      }
    }
    // Fall back to proxy status when default is not yet Active.
    return (yield* active.getStatus).models
  })

  const yoga = createYoga({
    schema: createSchema({
      typeDefs,
      resolvers: {
        Query: {
          remoteExecutionOptions: async () => ({
            profiles: await awsProfiles(),
            regions: RemoteExecution.fields.region.literals,
            sizesMiB: RemoteExecution.fields.memoryMiB.literals,
          }),
          health: () => true,
          version: () => harnessVersion,
          addRepositoryCommand: () =>
            resolveAddRepositoryCommand(commandExists),
          directoryPickerAvailable: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const picker = yield* DirectoryPicker
                return yield* picker.available
              }).pipe(Effect.withSpan("graphql-api.directoryPickerAvailable")),
              context,
            ),
          repositories: async (
            _parent: unknown,
            args: { repositoryId?: string | null },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const repositories = yield* db.listRepositories
                return args.repositoryId == null
                  ? repositories
                  : repositories.filter((repo) => repo.id === args.repositoryId)
              }).pipe(Effect.withSpan("graphql-api.repositories")),
              context,
            ),
          githubConnection: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const keymaxxer = yield* KeymaxxerService
                const source =
                  keymaxxer.enabled === false ? "ambient" : "keymaxxer"
                return {
                  authenticationError:
                    (yield* db.listGitHubAuthenticationFailures(source))
                      .length > 0
                      ? githubAuthenticationRemediation(source)
                      : null,
                  throttleRetryAtMs: options.githubThrottleRetryAt?.() ?? null,
                }
              }).pipe(Effect.withSpan("graphql-api.githubConnection")),
              context,
            ),
          repositoryCredentials: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const repositories = yield* db.listRepositories
                const keymaxxer = yield* KeymaxxerService
                const ambientAuthentication = keymaxxer.enabled === false
                const githubRepositories = repositories.filter(
                  ({ forge }) => forge === "github",
                )
                const gitlabRepositories = repositories.filter(
                  ({ forge }) => forge === "gitlab",
                )
                const azureDevOpsRepositories = repositories.filter(
                  ({ forge }) => forge === "azure-devops",
                )
                const githubTokenNames = ambientAuthentication
                  ? githubRepositories.map(() => null)
                  : githubRepositories.length === 0
                    ? []
                    : yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecrets(
                          githubRepositories.map((repository) => ({
                            provider: "github",
                            account: repository.projectPath,
                          })),
                        ),
                        keymaxxerMetadataTimeout,
                        "findSecrets",
                      )
                if (!ambientAuthentication) {
                  const github = yield* GitHubService
                  for (const [index, repo] of githubRepositories.entries()) {
                    github.pullRequestCountGeneration?.(
                      repo,
                      githubTokenNames[index] ?? null,
                    )
                  }
                }
                // GitLab vault batch: on timeout/error, treat every repo as a
                // vault miss and fall through to ambient hasCredentials so
                // ambient-only GitLab stays usable when the vault is locked.
                const gitlabTokenNames = ambientAuthentication
                  ? gitlabRepositories.map(() => null)
                  : gitlabRepositories.length === 0
                    ? []
                    : yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecrets(
                          gitlabRepositories.map((repository) => ({
                            provider: "gitlab",
                            account: gitlabVaultAccount(repository),
                          })),
                        ),
                        keymaxxerMetadataTimeout,
                        "findSecrets",
                      ).pipe(
                        Effect.catchTag("KeymaxxerError", () =>
                          Effect.succeed(
                            gitlabRepositories.map(() => null as string | null),
                          ),
                        ),
                      )
                // Azure DevOps vault batch: on timeout/error, treat every repo
                // as a vault miss and fall through to ambient PAT so
                // ambient-only Azure stays usable when the vault is locked.
                const azureDevOpsTokenNames = ambientAuthentication
                  ? azureDevOpsRepositories.map(() => null)
                  : azureDevOpsRepositories.length === 0
                    ? []
                    : yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecrets(
                          azureDevOpsRepositories.map((repository) => ({
                            provider: "azure-devops",
                            account: azureDevOpsVaultAccount(repository),
                          })),
                        ),
                        keymaxxerMetadataTimeout,
                        "findSecrets",
                      ).pipe(
                        Effect.catchTag("KeymaxxerError", () =>
                          Effect.succeed(
                            azureDevOpsRepositories.map(
                              () => null as string | null,
                            ),
                          ),
                        ),
                      )
                // Keyed by Repository id (not positional index): repositories
                // may include Forges other than github/gitlab (e.g. Azure
                // DevOps), so a shared running counter over the unfiltered
                // list would misalign with these batches once such a
                // Repository sits between two github/gitlab ones.
                const githubTokenNameById = new Map(
                  githubRepositories.map((repository, index) => [
                    repository.id,
                    githubTokenNames[index] ?? null,
                  ]),
                )
                const gitlabTokenNameById = new Map(
                  gitlabRepositories.map((repository, index) => [
                    repository.id,
                    gitlabTokenNames[index] ?? null,
                  ]),
                )
                const azureDevOpsTokenNameById = new Map(
                  azureDevOpsRepositories.map((repository, index) => [
                    repository.id,
                    azureDevOpsTokenNames[index] ?? null,
                  ]),
                )
                return yield* Effect.forEach(
                  repositories,
                  (repository) => {
                    if (repository.forge === "gitlab") {
                      const vaultTokenName =
                        gitlabTokenNameById.get(repository.id) ?? null
                      if (vaultTokenName !== null) {
                        return Effect.succeed(
                          repositoryCredential(
                            repository,
                            vaultTokenName,
                            true,
                          ),
                        )
                      }
                      // Ambient-only: vault already probed (batch miss or
                      // timeout) — do not re-enter findSecret or re-apply the
                      // full metadata timeout (avoids stacking waits).
                      return gitlabHasAmbientCredentialsBounded(
                        repository,
                      ).pipe(
                        Effect.map((configured) =>
                          repositoryCredential(repository, null, configured),
                        ),
                      )
                    }
                    if (repository.forge === "github") {
                      const tokenName =
                        githubTokenNameById.get(repository.id) ?? null
                      return Effect.succeed(
                        repositoryCredential(
                          repository,
                          tokenName,
                          ambientAuthentication || tokenName !== null,
                        ),
                      )
                    }
                    if (repository.forge === "azure-devops") {
                      const vaultTokenName =
                        azureDevOpsTokenNameById.get(repository.id) ?? null
                      if (vaultTokenName !== null) {
                        return Effect.succeed(
                          repositoryCredential(
                            repository,
                            vaultTokenName,
                            true,
                          ),
                        )
                      }
                      // Ambient-only: vault already probed (batch miss or
                      // timeout) — do not re-enter findSecret.
                      return Effect.succeed(
                        repositoryCredential(
                          repository,
                          null,
                          hasAzureDevOpsAmbientCredential(),
                        ),
                      )
                    }
                    // Unrecognized/legacy forge: report unconfigured unless
                    // Keymaxxer is disabled entirely, rather than borrowing
                    // another Repository's github/gitlab/azure probe result.
                    return Effect.succeed(
                      repositoryCredential(
                        repository,
                        null,
                        ambientAuthentication,
                      ),
                    )
                  },
                  { concurrency: "unbounded" },
                )
              }).pipe(Effect.withSpan("graphql-api.repositoryCredentials")),
              context,
            ),
          config: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const [
                  config,
                  unfinishedWorkItemCount,
                  blockingUnfinishedWorkItemCount,
                ] = yield* Effect.all([
                  db.getConfig,
                  db.countUnfinishedWorkItems,
                  db.countBlockingUnfinishedForGlobalDefault,
                ])
                return {
                  ...config,
                  unfinishedWorkItemCount,
                  blockingUnfinishedWorkItemCount,
                }
              }).pipe(Effect.withSpan("graphql-api.config")),
              context,
            ),
          agentBackends: () =>
            listSelectableAgentBackendInfos(environment).map((entry) => ({
              id: entry.id,
              label: entry.label,
              configurationMode: entry.configurationMode,
            })),
          agentBackendStatuses: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const active = yield* ActiveAgentBackend
                const statuses = yield* active.listStatuses
                return statuses.map((status) =>
                  toGraphqlAgentBackendStatus(status),
                )
              }).pipe(Effect.withSpan("graphql-api.agentBackendStatuses")),
              context,
            ),
          agentBackendStatus: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const active = yield* ActiveAgentBackend
                const db = yield* DbService
                const config = yield* db.getConfig
                if (isSelectableAgentBackendId(config.selectedAgentBackend)) {
                  const runtime = yield* active.getBackendStatus(
                    config.selectedAgentBackend as AgentBackendId,
                  )
                  if (runtime !== null) {
                    return toGraphqlAgentBackendStatus(runtime)
                  }
                }
                return toGraphqlAgentBackendStatus(yield* active.getStatus)
              }).pipe(Effect.withSpan("graphql-api.agentBackendStatus")),
              context,
            ),
          previewAgentBackend: async (
            _parent: unknown,
            args: { backendId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const backendId = args.backendId.trim()
                if (!isSelectableAgentBackendId(backendId)) {
                  return {
                    backend: {
                      id: args.backendId,
                      label: args.backendId,
                    },
                    kind: "UNAVAILABLE",
                    reason: `Unknown Agent Backend: ${args.backendId}`,
                    models: [],
                    provider: null,
                    warnings: [] as const,
                  }
                }
                const active = yield* ActiveAgentBackend
                const preview = yield* active.preview(backendId, {
                  cwd: agentBackendCwd,
                  timeout: "30 seconds",
                })
                return toGraphqlAgentBackendPreview(preview)
              }).pipe(Effect.withSpan("graphql-api.previewAgentBackend")),
              context,
            ),
          harnessModelPrefs: async (
            _parent: unknown,
            args: { backendId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                return yield* db.getBackendModelPrefs(args.backendId)
              }).pipe(Effect.withSpan("graphql-api.harnessModelPrefs")),
              context,
            ),
          repositoryModelPrefs: async (
            _parent: unknown,
            args: { repositoryId: string; backendId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                return yield* db.getRepositoryBackendModelPrefs(
                  args.repositoryId,
                  args.backendId,
                )
              }).pipe(Effect.withSpan("graphql-api.repositoryModelPrefs")),
              context,
            ),
          ciGateCatalog: async (
            _parent: unknown,
            args: { repositoryId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const repositories = yield* db.listRepositories
                const repository = repositories.find(
                  ({ id }) => id === args.repositoryId,
                )
                if (repository === undefined) {
                  return yield* new RepositoryNotFoundError({
                    repositoryId: args.repositoryId,
                  })
                }
                const catalog = yield* loadCiGateCatalog(repository)
                if (
                  catalog.kind === "unavailable" &&
                  catalog.authenticationError !== undefined
                ) {
                  return yield* catalog.authenticationError
                }
                return catalog.kind === "loaded"
                  ? { definitions: catalog.definitions, error: null }
                  : { definitions: [], error: catalog.message }
              }).pipe(Effect.withSpan("graphql-api.ciGateCatalog")),
              context,
            ),
          linearCredential: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const keymaxxer = yield* KeymaxxerService
                if (keymaxxer.enabled === false) {
                  return linearCredential(
                    null,
                    hasLinearAmbientCredential(environment),
                  )
                }
                const existingToken = yield* withKeymaxxerMetadataTimeout(
                  keymaxxer.findSecret({
                    provider: LINEAR_VAULT_PROVIDER,
                    account: LINEAR_VAULT_ACCOUNT,
                  }),
                  keymaxxerMetadataTimeout,
                  "findSecret",
                )
                return linearCredential(
                  existingToken,
                  existingToken !== null ||
                    hasLinearAmbientCredential(environment),
                )
              }).pipe(Effect.withSpan("graphql-api.linearCredential")),
              context,
            ),
          linearProjects: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const linear = yield* LinearService
                return yield* linear.listProjects()
              }).pipe(Effect.withSpan("graphql-api.linearProjects")),
              context,
            ),
          linearProjectWorkflow: async (
            _parent: unknown,
            args: { projectId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const linear = yield* LinearService
                return yield* linear.listProjectWorkflow(args.projectId)
              }).pipe(Effect.withSpan("graphql-api.linearProjectWorkflow")),
              context,
            ),
          models: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) => runGraphql(listModels(), context),
          issues: async (
            _parent: unknown,
            args: IssuesArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const issues = yield* db.listIssues(args.repositoryId, {
                  includeBacklog: true,
                })
                return workIssueProjection(issues)
              }).pipe(Effect.withSpan("graphql-api.issues")),
              context,
            ),
          repositoryIssueCards: (
            _parent: unknown,
            args: IssuesArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const lifecycle = yield* WorkItemLifecycle
                const issues = workIssueProjection(
                  yield* db.listIssues(args.repositoryId, {
                    includeBacklog: true,
                  }),
                )
                // A parent group displays its children's attempts.
                const issueCards = issues.filter(
                  (issue) => !issue.hasChildren || issue.parent !== null,
                )
                const workItems = yield* lifecycle.listWorkItemsForRepository(
                  args.repositoryId,
                  { issueCards },
                )
                return { issues, workItems }
              }).pipe(Effect.withSpan("graphql-api.repositoryIssueCards")),
              context,
            ),
          intakeCandidates: async (
            _parent: unknown,
            args: IssuesArgs & { preflightDefaults: boolean },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const lifecycle = yield* WorkItemLifecycle
                const repositories = yield* db.listRepositories
                const repository = repositories.find(
                  ({ id }) => id === args.repositoryId,
                )
                if (repository === undefined) {
                  return yield* new RepositoryNotFoundError({
                    repositoryId: args.repositoryId,
                  })
                }
                // Current Issue projection only — never request or wait for Refresh.
                const [issues, workItems] = yield* Effect.all([
                  db.listIssues(repository.id),
                  lifecycle.listWorkItemsForRepository(repository.id),
                ])
                const candidates = classifyIntakeCandidates(
                  issues,
                  issueSyncWorkItems(workItems),
                  repository.issueTracker,
                )

                // Empty classification is a successful no-op and skips preflight.
                if (args.preflightDefaults && candidates.length > 0) {
                  // Preflight re-reads Repository under Config coordination.
                  yield* preflightRepositoryIntake(repository.id)
                }

                const blockers = new Map(
                  issues
                    .filter(
                      (issue) =>
                        (issue.issueTracker ?? repository.issueTracker) ===
                        repository.issueTracker,
                    )
                    .map((issue) => [issue.nativeId, issue.blockedBy]),
                )
                return {
                  repository,
                  candidates: candidates.map((candidate) => ({
                    ...candidate,
                    blockedBy: blockers.get(candidate.nativeId) ?? [],
                  })),
                }
              }).pipe(Effect.withSpan("graphql-api.intakeCandidates")),
              context,
            ),
          workItem: (
            _parent: unknown,
            args: WorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              WorkItemLifecycle.use((lifecycle) =>
                lifecycle.getWorkItem(args.workItemId),
              ),
              context,
            ),
          workItems: async (
            _parent: unknown,
            args: WorkItemsArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const db = yield* DbService
                const listKind = toWorkItemsListKind(args.listKind)
                const limit = args.limit
                const nowMs = Date.now()
                const episodes = yield* db.listProviderRecoveryEpisodes
                let workItems =
                  args.nativeId !== undefined
                    ? yield* lifecycle.listWorkItemsForIssue(
                        args.repositoryId,
                        args.nativeId,
                      )
                    : yield* lifecycle.listWorkItemsForRepository(
                        args.repositoryId,
                      )
                if (args.nativeId === undefined && !args.includeOffBoard) {
                  const issues = yield* db.listIssues(args.repositoryId, {
                    includeBacklog: true,
                  })
                  const relevantNativeIds = new Set(
                    issues.map(
                      (issue) => persistedIssueIdentity(issue).nativeId,
                    ),
                  )
                  workItems = workItems.filter((workItem) =>
                    includeWorkItemOnIssueBoard(workItem, relevantNativeIds),
                  )
                }
                return attachProviderRecovery(
                  filterWorkItemsByListKind(workItems, listKind, limit, nowMs),
                  episodes,
                )
              }).pipe(Effect.withSpan("graphql-api.workItems")),
              context,
            ),
          completedWorkItems: async (
            _parent: unknown,
            args: CompletedWorkItemsArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const { page, pageSize } = normalizeCompletedWorkItemsPage(
                  args.page,
                  args.pageSize,
                )
                const lifecycle = yield* WorkItemLifecycle
                const db = yield* DbService
                const result = yield* lifecycle.listCompletedWorkItems({
                  page,
                  pageSize,
                })
                const episodes = yield* db.listProviderRecoveryEpisodes
                const hasPreviousPage = result.page > 1
                const hasNextPage =
                  result.page * result.pageSize < result.totalCount
                return {
                  items: attachProviderRecovery(result.items, episodes),
                  page: result.page,
                  pageSize: result.pageSize,
                  totalCount: result.totalCount,
                  hasNextPage,
                  hasPreviousPage,
                }
              }).pipe(Effect.withSpan("graphql-api.completedWorkItems")),
              context,
            ),
          timingHistory: async (
            _parent: unknown,
            args: {
              repositoryId?: string | null
              from?: string | null
              to: string
              agentBackend?: string | null
              model?: string | null
              unknownModel?: boolean | null
            },
            context: GraphqlRequestContext,
          ) => {
            const fromMs =
              args.from == null ? null : parseIsoInstantMs(args.from, "from")
            const toMs = parseIsoInstantMs(args.to, "to")
            if (fromMs !== null && toMs < fromMs) {
              throw new GraphQLError(
                "`to` must be greater than or equal to `from`",
                { extensions: { code: "BAD_USER_INPUT" } },
              )
            }
            const agentBackend = parseTimingIdentity(
              args.agentBackend,
              "agentBackend",
              TIMING_AGENT_BACKEND_MAX_LENGTH,
            )
            const model = parseTimingIdentity(
              args.model,
              "model",
              TIMING_MODEL_MAX_LENGTH,
            )
            if (
              args.unknownModel !== undefined &&
              args.unknownModel !== null &&
              typeof args.unknownModel !== "boolean"
            ) {
              throw new GraphQLError("Invalid unknownModel", {
                extensions: { code: "BAD_USER_INPUT" },
              })
            }
            const unknownModel = args.unknownModel === true
            if (unknownModel && model !== null) {
              throw new GraphQLError(
                "`unknownModel` cannot be combined with `model`",
                { extensions: { code: "BAD_USER_INPUT" } },
              )
            }
            return runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const history = yield* lifecycle.timingHistory({
                  repositoryId: args.repositoryId ?? null,
                  fromMs,
                  toMs,
                  agentBackend,
                  model,
                  unknownModel,
                })
                return {
                  items: history.items.map((item) => ({
                    ...item,
                    modelHistory: toGraphqlModelHistory(item.modelHistory),
                  })),
                  choices: history.choices,
                }
              }).pipe(Effect.withSpan("graphql-api.timingHistory")),
              context,
            )
          },
          committedPullRequestsCount: async (
            _parent: unknown,
            args: CommittedPullRequestsCountArgs,
            context: GraphqlRequestContext,
          ) => {
            const fromMs = parseIsoInstantMs(args.from, "from")
            const toMs = parseIsoInstantMs(args.to, "to")
            if (toMs < fromMs) {
              throw new GraphQLError(
                "`to` must be greater than or equal to `from`",
                {
                  extensions: { code: "BAD_USER_INPUT" },
                },
              )
            }
            return runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.countCommittedPullRequests(fromMs, toMs)
              }).pipe(
                Effect.withSpan("graphql-api.committedPullRequestsCount"),
              ),
              context,
            )
          },
          session: async (
            _parent: unknown,
            args: SessionArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const workItem = yield* lifecycle
                  .getWorkItem(args.workItemId)
                  .pipe(
                    Effect.catchTag("WorkItemNotFoundError", () =>
                      Effect.succeed(null),
                    ),
                  )
                if (workItem === null) {
                  return null
                }
                const active = yield* ActiveAgentBackend
                const session = yield* active.getSessionTelemetry({
                  backendId: workItem.agentBackend,
                  sessionId: workItem.sessionId,
                })
                // GraphQL calls only selected fields. Share one lookup per Session.
                let url: Promise<string | null> | undefined
                const openCodeSessionUrl = () => {
                  url ??= resolveOpenCodeSessionUrl(
                    workItem.agentBackend,
                    workItem.sessionId,
                  )
                  return url
                }
                return {
                  ...toGraphqlSession(
                    session,
                    agentTurnTailSupportedFor(workItem.agentBackend),
                  ),
                  canOpenInOpenCode: async () =>
                    (await openCodeSessionUrl()) !== null,
                  openCodeSessionUrl,
                }
              }).pipe(Effect.withSpan("graphql-api.session")),
              context,
            ),
          claudeSessionUrl: async (
            _parent: unknown,
            args: SessionArgs & { sessionId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const workItem = yield* lifecycle
                  .getWorkItem(args.workItemId)
                  .pipe(
                    Effect.catchTag("WorkItemNotFoundError", () =>
                      Effect.succeed(null),
                    ),
                  )
                if (
                  workItem?.agentBackend !== AGENT_BACKEND_IDS.claude ||
                  !workItem.sessionId ||
                  workItem.sessionId !== args.sessionId
                )
                  return null
                return (
                  options.resolveClaudeSessionUrl?.(workItem.sessionId) ?? null
                )
              }).pipe(Effect.withSpan("graphql-api.claudeSessionUrl")),
              context,
            ),
          agentTurnTail: async (
            _parent: unknown,
            args: SessionArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const workItem = yield* lifecycle
                  .getWorkItem(args.workItemId)
                  .pipe(
                    Effect.catchTag("WorkItemNotFoundError", () =>
                      Effect.succeed(null),
                    ),
                  )
                if (workItem === null) {
                  return null
                }
                const active = yield* ActiveAgentBackend
                const tail = yield* active.getAgentTurnTail({
                  backendId: workItem.agentBackend,
                  sessionId: workItem.sessionId,
                })
                return toGraphqlAgentTurnTail(tail)
              }).pipe(Effect.withSpan("graphql-api.agentTurnTail")),
              context,
            ),
          workItemBySessionId: async (
            _parent: unknown,
            args: WorkItemBySessionIdArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const found = yield* lifecycle.findWorkItemBySessionId(
                  args.sessionId,
                )
                return {
                  agentBackend: toGraphqlBackend(
                    resolveWorkItemBackend(found.agentBackend),
                  ),
                  sessionId: found.sessionId,
                  worktreePath: found.worktreePath,
                  agentModel: found.agentModel,
                  thinkingLevel: found.thinkingLevel,
                }
              }).pipe(Effect.withSpan("graphql-api.workItemBySessionId")),
              context,
            ),
          kanbanStatus: async (
            _parent: unknown,
            args: KanbanStatusArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const lifecycle = yield* WorkItemLifecycle
                const repositories = yield* db.listRepositories
                const filterRepositoryId = args.repositoryId ?? null
                const filteredRepository =
                  filterRepositoryId === null
                    ? null
                    : (repositories.find(
                        (repository) => repository.id === filterRepositoryId,
                      ) ?? null)
                if (
                  filterRepositoryId !== null &&
                  filteredRepository === null
                ) {
                  return yield* new RepositoryNotFoundError({
                    repositoryId: filterRepositoryId,
                  })
                }

                // Shared global source set first; optional Repository filter
                // applies after failed/completed windows are built.
                const perRepository = yield* Effect.forEach(
                  repositories,
                  (repository) =>
                    Effect.gen(function* () {
                      const [workItems, issues] = yield* Effect.all([
                        lifecycle.listWorkItemsForRepository(repository.id),
                        db.listIssues(repository.id, { includeBacklog: true }),
                      ])
                      const relevantNativeIds = new Set(
                        issues.map(
                          (issue) => persistedIssueIdentity(issue).nativeId,
                        ),
                      )
                      return workItems.filter((workItem) =>
                        includeWorkItemOnIssueBoard(
                          workItem,
                          relevantNativeIds,
                        ),
                      )
                    }),
                  { concurrency: "unbounded" },
                )
                const nowMs = Date.now()
                const episodes = yield* db.listProviderRecoveryEpisodes
                const source = buildKanbanSourceSet(perRepository.flat(), nowMs)
                const visible =
                  filterRepositoryId === null
                    ? source
                    : source.filter(
                        (workItem) =>
                          workItem.repositoryId === filterRepositoryId,
                      )
                const repositoryById = new Map<
                  string,
                  (typeof repositories)[number]
                >(repositories.map((repository) => [repository.id, repository]))
                const recoveryByWorkItemId = new Map(
                  episodes.map((episode) => [episode.workItemId, episode]),
                )
                const classifiable = visible.flatMap((workItem) => {
                  const repository = repositoryById.get(workItem.repositoryId)
                  if (repository === undefined) {
                    return []
                  }
                  const episode = recoveryByWorkItemId.get(workItem.id) ?? null
                  const withRecovery = {
                    ...workItem,
                    providerRecoveryEpisode: episode,
                  }
                  return [
                    {
                      id: workItem.id,
                      repositoryId: workItem.repositoryId,
                      state: workItem.state,
                      status: workItemStatus(
                        workItem,
                        toProviderRecoverySnapshot(episode),
                      ),
                      failureCode: workItem.failureCode,
                      createdAt: workItem.createdAt,
                      stateReadyAt: workItem.stateReadyAt,
                      repository,
                      workItem: withRecovery,
                    },
                  ]
                })
                const lanes = projectKanbanLanes(classifiable).map((lane) => ({
                  id: lane.id,
                  label: lane.label,
                  count: lane.count,
                  workItems: lane.workItems.map((entry) => ({
                    repository: entry.repository,
                    workItem: entry.workItem,
                  })),
                }))
                return {
                  repository: filteredRepository,
                  lanes,
                }
              }).pipe(Effect.withSpan("graphql-api.kanbanStatus")),
              context,
            ),
        },
        Issue: {
          githubCreatedAt: (issue: { githubCreatedAt: Date }) =>
            issue.githubCreatedAt.toISOString(),
          issueTracker: (issue: { issueTracker?: string }) =>
            issue.issueTracker,
          nativeId: (issue: { nativeId: string }) => issue.nativeId,
          displayId: (issue: { displayId: string }) => issue.displayId,
        },
        IssueReference: {
          nativeId: (reference: { nativeId: string }) => reference.nativeId,
          displayId: (reference: { displayId: string }) => reference.displayId,
        },
        IntakeCandidate: {
          nativeId: (candidate: { nativeId: string }) => candidate.nativeId,
          displayId: (candidate: { displayId: string }) => candidate.displayId,
        },
        RepositoryIntakeCreated: {
          nativeId: (result: { nativeId: string }) => result.nativeId,
          displayId: (result: { displayId: string }) => result.displayId,
        },
        RepositoryIntakeFailed: {
          nativeId: (result: { nativeId: string }) => result.nativeId,
          displayId: (result: { displayId: string }) => result.displayId,
        },
        Repository: {
          mergePolicy: (repository: { mergePolicy: MergePolicy }) =>
            toGraphqlMergePolicy(repository.mergePolicy),
          issuesReconciledAt: (repository: {
            issuesReconciledAt: Date | null
          }) => repository.issuesReconciledAt?.toISOString() ?? null,
          effectiveAgentBackend: async (
            repository: {
              selectedAgentBackend: string | null
            },
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const config = yield* db.getConfig
                return effectiveAgentBackendId(
                  repository.selectedAgentBackend,
                  config.selectedAgentBackend,
                )
              }).pipe(
                Effect.withSpan("graphql-api.Repository.effectiveAgentBackend"),
              ),
              context,
            ),
          blockingUnfinishedWorkItemCount: async (
            repository: { id: string },
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                return yield* db.countBlockingUnfinishedForRepository(
                  repository.id,
                )
              }).pipe(
                Effect.withSpan(
                  "graphql-api.Repository.blockingUnfinishedWorkItemCount",
                ),
              ),
              context,
            ),
          pullRequestCount: (
            repository: RepositoryRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) => runGraphql(authoritativeCount(repository), context),
          pullRequestCountObservation: (
            repository: RepositoryRecord,
            args: { github?: boolean | null },
            context: GraphqlRequestContext,
          ) =>
            args.github != null &&
            args.github !== (repository.forge === "github")
              ? null
              : runGraphql(observeCount(repository), context),
          selectedCiGateDefinitions: async (
            repository: { id: string },
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                return yield* db.listCiGateDefinitions(repository.id)
              }).pipe(
                Effect.withSpan(
                  "graphql-api.Repository.selectedCiGateDefinitions",
                ),
              ),
              context,
            ),
          ciGate: async (
            repository: RepositoryRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const lifecycle = yield* WorkItemLifecycle
                const definitions = yield* db.listCiGateDefinitions(
                  repository.id,
                )
                const snapshot = yield* db.loadCiGateSnapshot(repository.id)
                const nowMs = yield* Clock.currentTimeMillis
                const resolvedIncidents =
                  yield* db.listResolvedCiFailureIncidents(repository.id, {
                    resolvedSinceMs:
                      resolvedCiFailureIncidentHistorySinceMs(nowMs),
                  })
                const status = deriveRepositoryCiGateStatus({
                  selectedCount: definitions.length,
                  observations: snapshot.observations,
                })
                const unfinished = yield* lifecycle.unfinishedCiRepairWorkItem(
                  repository.id,
                )
                const retry =
                  unfinished?.origin === "ci_repair" &&
                  unfinished.state === "implement" &&
                  !unfinished.paused &&
                  unfinished.retryProgress != null
                    ? {
                        runId: String(unfinished.retryProgress.runId),
                        originalAttempt: unfinished.retryProgress.attempt,
                        phase: unfinished.retryProgress.phase,
                        replacementAttempt:
                          unfinished.retryProgress.replacementAttempt,
                        waitingForOriginalRun:
                          unfinished.retryWaitingForOriginalRun,
                      }
                    : null
                return {
                  ...projectRepositoryCiGate({ definitions, snapshot }),
                  incidentHistory: resolvedIncidents.flatMap((incident) => {
                    const projected = projectCiFailureIncident(
                      incident,
                      definitions,
                    )
                    return projected === null ? [] : [projected]
                  }),
                  activeRepair:
                    unfinished === null
                      ? null
                      : {
                          workItemId: unfinished.id,
                          stateLabel: workItemStateLabel(unfinished),
                          statusLabel: workItemStatusLabel(unfinished),
                          retry,
                          htmlUrl: ciRepairPullRequestUrl({
                            forge: repository.forge,
                            forgeHost: repository.forgeHost,
                            projectPath: repository.projectPath,
                            pullRequestNumber: unfinished.pullRequestNumber,
                          }),
                        },
                  canStartCiRepair: status === "closed" && unfinished === null,
                }
              }).pipe(Effect.withSpan("graphql-api.Repository.ciGate")),
              context,
            ),
        },
        Config: {
          providerRecoveryMaxWaitMs: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.flatMap(
                DbService,
                (db) => db.getProviderRecoveryMaxWaitMs,
              ).pipe(
                Effect.withSpan("graphql-api.Config.providerRecoveryMaxWaitMs"),
              ),
              context,
            ),
        },
        WorkItem: {
          origin: (workItem: WorkItemRecord) =>
            toGraphqlWorkItemOrigin(workItem.origin),
          issueNumber: (workItem: WorkItemRecord) =>
            workItem.origin === "issue" ? workItem.issueNumber : null,
          issueSource: (workItem: WorkItemRecord) =>
            workItem.origin === "issue" ? workItem.issueSource : null,
          ciRepairDefaultBranch: (workItem: WorkItemRecord) =>
            workItem.ciRepairDefaultBranch ?? null,
          ciRepairHeadSha: (workItem: WorkItemRecord) =>
            workItem.ciRepairHeadSha ?? null,
          ciRepairFailingRuns: (workItem: WorkItemRecord) => [
            ...(workItem.ciRepairFailingRuns ?? []),
          ],
          agentBackend: (workItem: WorkItemRecord) =>
            toGraphqlBackend(resolveWorkItemBackend(workItem.agentBackend)),
          mergeMode: (workItem: { mergeMode: string }) =>
            workItem.mergeMode.toUpperCase(),
          mergePolicy: (workItem: WorkItemRecord) => {
            const pin = decodeWorkItemMergePolicy({
              workItemMergeMode: workItem.mergeMode,
              workItemAutoMergeOverride: workItem.autoMergeOverride,
            })
            return pin === null ? null : toGraphqlMergePolicy(pin)
          },
          executionProfile: (workItem: WorkItemRecord) => {
            const profile = workItem.executionProfile
            if (profile === null || profile === undefined) return null
            const selection = resolveExecutionProfileSelection(profile)
            return {
              backend: toGraphqlBackend(
                resolveWorkItemBackend(profile.agentBackend),
              ),
              buildModel: profile.build.model,
              buildThinkingLevel: profile.build.thinkingLevel,
              reviewSameAsBuild: profile.review.kind === "same_as_build",
              reviewModel: selection.reviewModel,
              reviewThinkingLevel: selection.reviewThinkingLevel,
            }
          },
          pauseBeforeStep: (workItem: WorkItemRecord) =>
            workItem.pauseBeforeStep == null
              ? null
              : workItem.pauseBeforeStep.toUpperCase(),
          state: (workItem: { state: string }) => workItem.state.toUpperCase(),
          stateLabel: (workItem: WorkItemRecord) =>
            workItemStateLabel(workItem),
          status: async (
            workItem: WorkItemRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const episode = toProviderRecoverySnapshot(
                  yield* providerRecoveryFor(workItem),
                )
                return workItemStatus(workItem, episode).toUpperCase()
              }).pipe(Effect.withSpan("graphql-api.WorkItem.status")),
              context,
            ),
          statusLabel: async (
            workItem: WorkItemRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const episode = toProviderRecoverySnapshot(
                  yield* providerRecoveryFor(workItem),
                )
                return workItemStatusLabel(workItem, episode)
              }).pipe(Effect.withSpan("graphql-api.WorkItem.statusLabel")),
              context,
            ),
          statusMessage: async (
            workItem: WorkItemRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) => {
            return runGraphql(
              Effect.gen(function* () {
                const episode = toProviderRecoverySnapshot(
                  yield* providerRecoveryFor(workItem),
                )
                if (
                  workItemIsTerminal(workItem) ||
                  (!workItem.waitingForBlockers && !workItem.waitingForCiRepair)
                ) {
                  return workItemStatusMessage(workItem, {
                    providerRecovery: episode,
                  })
                }
                const db = yield* DbService
                const issues = workItem.waitingForBlockers
                  ? yield* db.listIssues(workItem.repositoryId, {
                      includeBacklog: true,
                    })
                  : []
                const issue =
                  workItem.origin === "issue"
                    ? issues.find(
                        (candidate) =>
                          (candidate.issueTracker ??
                            workItem.issueSource.tracker) ===
                            workItem.issueSource.tracker &&
                          persistedIssueIdentity(candidate).nativeId ===
                            workItem.issueSource.nativeId,
                      )
                    : undefined
                const snapshot = workItem.waitingForCiRepair
                  ? yield* db.loadCiGateSnapshot(workItem.repositoryId)
                  : null
                const failedCiGateDefinitionLabels =
                  snapshot?.activeIncident?.definitions.map(
                    (definition) => definition.displayLabel,
                  ) ??
                  snapshot?.observations
                    .filter((observation) => observation.failureLatched)
                    .map((observation) => observation.identity) ??
                  []
                return workItemStatusMessage(workItem, {
                  blockerDisplayIds:
                    issue?.blockedBy.map((blocker) => blocker.displayId) ?? [],
                  failedCiGateDefinitionLabels,
                  ciFailureIncidentSummary:
                    snapshot?.activeIncident?.summary ?? null,
                  providerRecovery: episode,
                })
              }).pipe(Effect.withSpan("graphql-api.WorkItem.statusMessage")),
              context,
            )
          },
          providerRecovery: async (
            workItem: WorkItemRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                return toGraphqlProviderRecovery(
                  yield* providerRecoveryFor(workItem),
                )
              }).pipe(Effect.withSpan("graphql-api.WorkItem.providerRecovery")),
              context,
            ),
          latestStepRunDetail: (workItem: WorkItemRecord) =>
            workItemLatestStepRunDetail(workItem),
          latestStepRunReason: (workItem: WorkItemRecord) =>
            workItemLatestStepRunReason(workItem),
          postponedUntil: (workItem: WorkItemRecord) =>
            workItemPostponedUntil(workItem)?.toISOString() ?? null,
          paused: (workItem: WorkItemRecord) => workItem.paused,
          hasActiveStepRun: workItemHasActiveStepRun,
          canRetry: workItemCanRetry,
          canResume: workItemCanResume,
          decisionRequest: workItemDecisionRequest,
          specWaiverDecision: projectSpecWaiverDecision,
          isTerminal: workItemIsTerminal,
          lifecycleLabels,
          stateReadyAt: (workItem: { stateReadyAt: Date }) =>
            workItem.stateReadyAt.toISOString(),
          createdAt: (workItem: { createdAt: Date }) =>
            workItem.createdAt.toISOString(),
          updatedAt: (workItem: { updatedAt: Date }) =>
            workItem.updatedAt.toISOString(),
          ciRepair: async (
            workItem: WorkItemRecord,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const authorizations = yield* db.listCiRepairAuthorizations(
                  workItem.id,
                )
                const definitions = yield* db.listCiGateDefinitions(
                  workItem.repositoryId,
                )
                const snapshot = yield* db.loadCiGateSnapshot(
                  workItem.repositoryId,
                )
                const gateStatus = deriveRepositoryCiGateStatus({
                  selectedCount: definitions.length,
                  observations: snapshot.observations,
                })
                return projectWorkItemCiRepair({
                  workItem,
                  authorizations,
                  definitions,
                  gateStatus,
                  activeIncidentId: snapshot.activeIncident?.id ?? null,
                })
              }).pipe(Effect.withSpan("graphql-api.WorkItem.ciRepair")),
              context,
            ),
        },
        Subscription: {
          repositoriesChanged: {
            subscribe: async (
              _parent: unknown,
              _args: unknown,
              context: GraphqlRequestContext,
            ) =>
              runGraphql(
                Effect.gen(function* () {
                  const db = yield* DbService
                  return yield* Stream.toAsyncIterableEffect(
                    db.repositoryChanges,
                  )
                }).pipe(Effect.withSpan("graphql-api.repositoriesChanged")),
                context,
              ),
            resolve: () => true,
          },
          issuesChanged: {
            subscribe: async (
              _parent: unknown,
              args: RefreshRepositoryArgs,
              context: GraphqlRequestContext,
            ) =>
              runGraphql(
                Effect.gen(function* () {
                  const db = yield* DbService
                  return yield* Stream.toAsyncIterableEffect(
                    db.issueChanges.pipe(
                      Stream.filter(
                        (repositoryId) => repositoryId === args.repositoryId,
                      ),
                    ),
                  )
                }).pipe(Effect.withSpan("graphql-api.issuesChanged")),
                context,
              ),
            resolve: () => true,
          },
          repositoryIssuesChanged: {
            subscribe: async (
              _parent: unknown,
              _args: unknown,
              context: GraphqlRequestContext,
            ) =>
              runGraphql(
                Effect.gen(function* () {
                  const db = yield* DbService
                  return yield* Stream.toAsyncIterableEffect(db.issueChanges)
                }).pipe(Effect.withSpan("graphql-api.repositoryIssuesChanged")),
                context,
              ),
            resolve: (repositoryId: string) => repositoryId,
          },
          repositoryWorkItemsChanged: {
            subscribe: async (
              _parent: unknown,
              _args: unknown,
              context: GraphqlRequestContext,
            ) =>
              runGraphql(
                Effect.gen(function* () {
                  const db = yield* DbService
                  return yield* Stream.toAsyncIterableEffect(db.workItemChanges)
                }).pipe(
                  Effect.withSpan("graphql-api.repositoryWorkItemsChanged"),
                ),
                context,
              ),
            resolve: (repositoryId: string) => repositoryId,
          },
        },
        Mutation: {
          openOpenCodeSession: async (
            _parent: unknown,
            args: { readonly workItemId: string },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const workItem = yield* lifecycle
                  .getWorkItem(args.workItemId)
                  .pipe(
                    Effect.catchTag("WorkItemNotFoundError", () =>
                      Effect.succeed(null),
                    ),
                  )
                const sessionId = workItem?.sessionId?.trim() ?? ""
                if (
                  workItem === null ||
                  workItem.agentBackend !== AGENT_BACKEND_IDS.opencode ||
                  sessionId.length === 0
                ) {
                  return {
                    connectUrl: null,
                    sessionUrl: null,
                    unavailableReason:
                      "This Session cannot be opened in OpenCode.",
                  }
                }
                if (prepareOpenCodeSessionHandoff === undefined) {
                  return {
                    connectUrl: null,
                    sessionUrl: null,
                    unavailableReason:
                      "OpenCode is not available for this Session. The window was not opened.",
                  }
                }
                const prepared = yield* Effect.promise(async () => {
                  try {
                    return await prepareOpenCodeSessionHandoff({
                      sessionId,
                    })
                  } catch {
                    return {
                      unavailableReason:
                        "Could not connect this browser to the OpenCode server for this Session. Try again.",
                    }
                  }
                })
                if ("unavailableReason" in prepared) {
                  return {
                    connectUrl: null,
                    sessionUrl: null,
                    unavailableReason: prepared.unavailableReason,
                  }
                }
                return {
                  connectUrl: prepared.connectUrl,
                  sessionUrl: prepared.sessionUrl,
                  unavailableReason: null,
                }
              }).pipe(Effect.withSpan("graphql-api.openOpenCodeSession")),
              context,
            ),
          updateConfig: async (
            _parent: unknown,
            args: UpdateConfigArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const active = yield* ActiveAgentBackend
                // Serialize config commit + activate with Work Item creation so
                // Implement Now cannot capture pre-activate Active provenance.
                const updated = yield* active.withConfigCoordination(
                  Effect.gen(function* () {
                    // Catalog-only Agent Models (issue #838): validate against
                    // the backend this Save is about to select, inside the same
                    // coordinated section that commits and activates it.
                    const submitted = {
                      defaultModel: args.input.defaultModel ?? null,
                      defaultThinkingLevel:
                        args.input.defaultThinkingLevel ?? null,
                      reviewModel: args.input.reviewModel ?? null,
                      reviewThinkingLevel:
                        args.input.reviewThinkingLevel ?? null,
                    }
                    const remote = args.input.remoteExecution
                    if (
                      remote != null &&
                      (!Schema.is(RemoteExecution)(remote) ||
                        !(yield* Effect.promise(awsProfiles)).includes(
                          remote.profile,
                        ))
                    ) {
                      return yield* new InvalidConfigInputError({
                        field: "remoteExecution",
                        message:
                          "Select an available AWS profile, supported region, architecture and size, and a lifetime of 1 to 28800 seconds.",
                      })
                    }
                    if (args.input.providerRecoveryMaxWaitMs !== undefined) {
                      const maxWait = args.input.providerRecoveryMaxWaitMs
                      if (
                        maxWait !== null &&
                        (!Number.isSafeInteger(maxWait) || maxWait < 1)
                      ) {
                        return yield* new InvalidConfigInputError({
                          field: "providerRecoveryMaxWaitMs",
                          message:
                            "providerRecoveryMaxWaitMs must be a positive integer or null",
                        })
                      }
                    }
                    yield* validateAgentModelsAgainstCatalog({
                      backendId: args.input.selectedAgentBackend,
                      inspectInput: inspectInput(agentBackendCwd),
                      models: {
                        defaultModel: submitted.defaultModel,
                        reviewModel: submitted.reviewModel,
                      },
                      thinking: {
                        scope: "harness",
                        submitted,
                        harness: submitted,
                      },
                      onInvalid: (field, message) =>
                        new InvalidConfigInputError({ field, message }),
                    })
                    const next = yield* db.updateConfig({
                      ...(remote === undefined
                        ? {}
                        : { remoteExecution: remote }),
                      selectedAgentBackend: args.input.selectedAgentBackend,
                      defaultModel: args.input.defaultModel ?? null,
                      defaultThinkingLevel:
                        args.input.defaultThinkingLevel ?? null,
                      reviewModel: args.input.reviewModel ?? null,
                      reviewThinkingLevel:
                        args.input.reviewThinkingLevel ?? null,
                      maxConcurrentAgentTurns:
                        args.input.maxConcurrentAgentTurns,
                      maxConcurrentWorkItems: args.input.maxConcurrentWorkItems,
                    })
                    if (args.input.providerRecoveryMaxWaitMs !== undefined) {
                      yield* db.setProviderRecoveryMaxWaitMs(
                        args.input.providerRecoveryMaxWaitMs,
                      )
                    }
                    // Sync Active set to selected-or-in-use after Save (activate
                    // missing, drop unused). Same-backend members skip re-inspect.
                    const selectedOrInUse =
                      yield* db.listSelectedOrInUseBackendIds
                    const backendIds = selectedOrInUse.filter(
                      (id): id is AgentBackendId =>
                        isSelectableAgentBackendId(id),
                    )
                    yield* active.setSelectedOrInUse(
                      backendIds,
                      inspectInput(agentBackendCwd),
                    )
                    // Process-wide proxy tracks Config selected backend so
                    // legacy singular status and proxy turns stay aligned.
                    if (isSelectableAgentBackendId(next.selectedAgentBackend)) {
                      const backendId =
                        next.selectedAgentBackend as AgentBackendId
                      const proxyStatus = yield* active.getStatus
                      if (proxyStatus.activeBackend.id !== backendId) {
                        yield* active.activate(
                          backendId,
                          inspectInput(agentBackendCwd),
                        )
                      }
                    }
                    return next
                  }),
                )
                const [
                  unfinishedWorkItemCount,
                  blockingUnfinishedWorkItemCount,
                ] = yield* Effect.all([
                  db.countUnfinishedWorkItems,
                  db.countBlockingUnfinishedForGlobalDefault,
                ])
                return {
                  ...updated,
                  unfinishedWorkItemCount,
                  blockingUnfinishedWorkItemCount,
                }
              }).pipe(Effect.withSpan("graphql-api.updateConfig")),
              context,
            ),
          recheckAgentBackend: async (
            _parent: unknown,
            args: { backendId?: string | null },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const active = yield* ActiveAgentBackend
                // Null/undefined omits the arg → recheck harness default.
                // Explicit empty/whitespace is an invalid id, not omit.
                const rawArg = args.backendId
                const backendId =
                  rawArg === undefined || rawArg === null
                    ? (yield* db.getConfig).selectedAgentBackend
                    : rawArg.trim()
                if (
                  backendId.length === 0 ||
                  !isSelectableAgentBackendId(backendId)
                ) {
                  // Return GraphQL shape directly — do not construct a branded
                  // AgentBackendDescriptor for unknown ids.
                  const displayId =
                    backendId.length > 0 ? backendId : (rawArg ?? "")
                  return {
                    backend: { id: displayId, label: displayId },
                    selectedBackend: { id: displayId, label: displayId },
                    activeBackend: { id: displayId, label: displayId },
                    kind: "UNAVAILABLE",
                    reason: `Unknown Agent Backend: ${displayId}`,
                    models: [] as const,
                    provider: null,
                    warnings: [] as const,
                  }
                }
                const status = yield* active.recheck(
                  backendId,
                  inspectInput(agentBackendCwd),
                )
                return toGraphqlAgentBackendStatus(status)
              }).pipe(Effect.withSpan("graphql-api.recheckAgentBackend")),
              context,
            ),
          updateRepositorySettings: async (
            _parent: unknown,
            args: UpdateRepositorySettingsArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const active = yield* ActiveAgentBackend
                const repositories = yield* db.listRepositories
                const repository = repositories.find(
                  ({ id }) => id === args.input.repositoryId,
                )
                if (repository === undefined) {
                  return yield* new RepositoryNotFoundError({
                    repositoryId: args.input.repositoryId,
                  })
                }
                const nextIdentity = {
                  forge: args.input.forge ?? repository.forge,
                  forgeHost: args.input.forgeHost ?? repository.forgeHost,
                  projectPath: args.input.projectPath ?? repository.projectPath,
                }
                const identityChanging =
                  nextIdentity.forge !== repository.forge ||
                  nextIdentity.forgeHost !== repository.forgeHost ||
                  nextIdentity.projectPath.toLowerCase() !==
                    repository.projectPath.toLowerCase()
                // Verify (and resolve canonical API host) before persisting
                // identity changes so SSH remote hosts do not become Forge Host.
                const resolvedIdentity = identityChanging
                  ? yield* verifyRepositoryIdentity(nextIdentity)
                  : nextIdentity
                // Coordinate with Work Item creation when the effective backend
                // may change so Implement Now cannot capture a pre-activate id.
                const saved = yield* active.withConfigCoordination(
                  Effect.gen(function* () {
                    // Catalog-only Agent Models (issue #838): validate explicit
                    // overrides against the next Effective Agent Backend —
                    // the repository override when set, else the harness
                    // default. Empty overrides inherit and assert nothing.
                    const nextSelected =
                      args.input.selectedAgentBackend === undefined
                        ? repository.selectedAgentBackend
                        : args.input.selectedAgentBackend
                    const nextEffective =
                      nextSelected ?? (yield* db.getConfig).selectedAgentBackend
                    const harnessPrefs =
                      yield* db.getBackendModelPrefs(nextEffective)
                    const submitted = {
                      defaultModel: args.input.defaultModel ?? null,
                      defaultThinkingLevel:
                        args.input.defaultThinkingLevel ?? null,
                      reviewModel: args.input.reviewModel ?? null,
                      reviewThinkingLevel:
                        args.input.reviewThinkingLevel ?? null,
                    }
                    yield* validateAgentModelsAgainstCatalog({
                      backendId: nextEffective,
                      inspectInput: inspectInput(agentBackendCwd),
                      models: {
                        defaultModel: submitted.defaultModel,
                        reviewModel: submitted.reviewModel,
                      },
                      thinking: {
                        scope: "repository",
                        submitted,
                        harness: harnessPrefs,
                      },
                      onInvalid: (field, message) =>
                        new InvalidRepositorySettingsError({
                          field,
                          message,
                        }),
                    })
                    if (
                      args.input.issueTracker !== undefined &&
                      args.input.issueTracker !== null &&
                      !isIssueTracker(args.input.issueTracker)
                    ) {
                      return yield* new InvalidRepositorySettingsError({
                        field: "issueTracker",
                        message:
                          "issueTracker must be a supported Issue Tracker",
                      })
                    }
                    const selection = yield* resolveRepositoryCiGateSelection({
                      repository: {
                        id: repository.id,
                        ...resolvedIdentity,
                      },
                      identities: args.input.selectedCiGateDefinitionIdentities,
                      identityChanging,
                    })
                    const updated = yield* db.updateRepositorySettings({
                      repositoryId: args.input.repositoryId,
                      ...(args.input.forge === undefined && !identityChanging
                        ? {}
                        : { forge: resolvedIdentity.forge }),
                      ...(args.input.forgeHost === undefined &&
                      !identityChanging
                        ? {}
                        : { forgeHost: resolvedIdentity.forgeHost }),
                      ...(args.input.projectPath === undefined &&
                      !identityChanging
                        ? {}
                        : { projectPath: resolvedIdentity.projectPath }),
                      paused: args.input.paused,
                      ...(args.input.selectedAgentBackend !== undefined
                        ? {
                            selectedAgentBackend:
                              args.input.selectedAgentBackend,
                          }
                        : {}),
                      defaultModel: args.input.defaultModel ?? null,
                      defaultThinkingLevel:
                        args.input.defaultThinkingLevel ?? null,
                      reviewModel: args.input.reviewModel ?? null,
                      reviewThinkingLevel:
                        args.input.reviewThinkingLevel ?? null,
                      mergePolicy: fromGraphqlMergePolicy(
                        args.input.mergePolicy,
                      ),
                      includeAllIssueAuthors: args.input.includeAllIssueAuthors,
                      waitForReadyForReviewChecks:
                        args.input.waitForReadyForReviewChecks,
                      ...(args.input.automaticCiRepair !== undefined
                        ? { automaticCiRepair: args.input.automaticCiRepair }
                        : {}),
                      ...(args.input.issueTracker !== undefined &&
                      args.input.issueTracker !== null
                        ? { issueTracker: args.input.issueTracker }
                        : {}),
                      ...(args.input.linearProjectId !== undefined
                        ? { linearProjectId: args.input.linearProjectId }
                        : {}),
                      ...(args.input.linearProjectName !== undefined
                        ? { linearProjectName: args.input.linearProjectName }
                        : {}),
                      ...(args.input.linearWorkflowStatuses !== undefined &&
                      args.input.linearWorkflowStatuses !== null
                        ? {
                            linearWorkflowStatuses:
                              args.input.linearWorkflowStatuses,
                          }
                        : {}),
                      ...(selection === undefined
                        ? {}
                        : { selectedCiGateDefinitions: selection }),
                    })
                    if (identityChanging && repository.forge === "github") {
                      // Removal can only see the new path after this save.
                      counts.delete(repository.id)
                      const github = yield* GitHubService
                      github.resetPullRequestCount?.(repository)
                    }
                    // Sync Active set (activate missing, drop unused). Prefer
                    // setSelectedOrInUse over activate so repository Saves do
                    // not retarget the process-wide proxy (harness default).
                    const selectedOrInUse =
                      yield* db.listSelectedOrInUseBackendIds
                    const backendIds = selectedOrInUse.filter(
                      (id): id is AgentBackendId =>
                        isSelectableAgentBackendId(id),
                    )
                    yield* active.setSelectedOrInUse(
                      backendIds,
                      inspectInput(agentBackendCwd),
                    )
                    // Pin the revision before another save can replace it. A
                    // failed refresh read must not fail the persisted save.
                    const refreshSelection =
                      selection !== undefined || identityChanging
                        ? yield* Effect.exit(db.loadCiGateSelection(updated.id))
                        : undefined
                    return { updated, refreshSelection }
                  }),
                )
                const { updated, refreshSelection } = saved
                if (refreshSelection !== undefined) {
                  const refresh = refreshSelection.pipe(
                    Effect.flatMap(({ revision }) =>
                      observeRepositoryCiGate({
                        repository: updated,
                        origin: "operator",
                        expectedRevision: revision,
                      }),
                    ),
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "CI Gate observation after settings save failed",
                        { repositoryId: updated.id, cause },
                      ),
                    ),
                  )
                  // Resolve incidents and wake held merges immediately on clear.
                  // Remote observation belongs to the runtime, not the request.
                  if (
                    Exit.isSuccess(refreshSelection) &&
                    refreshSelection.value.definitions.length === 0
                  ) {
                    yield* refresh
                  } else {
                    runtime.runFork(refresh)
                  }
                } else if (
                  updated.automaticCiRepair &&
                  !repository.automaticCiRepair
                ) {
                  const lifecycle = yield* WorkItemLifecycle
                  runtime.runFork(
                    lifecycle.considerAutomaticCiRepair(updated.id),
                  )
                }
                if (
                  identityChanging ||
                  updated.issueTracker !== repository.issueTracker
                ) {
                  yield* suspendRepositoryPolling(updated.id).pipe(
                    Effect.andThen(
                      activatePollingIfCredentialed(updated, {
                        metadataTimeout: keymaxxerMetadataTimeout,
                      }),
                    ),
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "Repository polling was not updated after settings save",
                        { repositoryId: updated.id, cause },
                      ),
                    ),
                  )
                }
                return updated
              }).pipe(Effect.withSpan("graphql-api.updateRepositorySettings")),
              context,
            ),
          pauseRepository: async (
            _parent: unknown,
            args: RefreshRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                return yield* db.pauseRepository(args.repositoryId)
              }).pipe(Effect.withSpan("graphql-api.pauseRepository")),
              context,
            ),
          unpauseRepository: async (
            _parent: unknown,
            args: RefreshRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                return yield* db.unpauseRepository(args.repositoryId)
              }).pipe(Effect.withSpan("graphql-api.unpauseRepository")),
              context,
            ),
          addRepository: async (
            _parent: unknown,
            args: AddRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const resolved = yield* verifyRepositoryIdentity(args.input)
                const db = yield* DbService
                const added = yield* db.addRepository({
                  ...args.input,
                  forge: resolved.forge,
                  forgeHost: resolved.forgeHost,
                  projectPath: resolved.projectPath,
                })
                yield* activatePollingIfCredentialed(added, {
                  metadataTimeout: keymaxxerMetadataTimeout,
                }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Automatic Repository polling was not activated",
                      {
                        repositoryId: added.id,
                        error,
                      },
                    ),
                  ),
                )
                return added
              }).pipe(Effect.withSpan("graphql-api.addRepository")),
              context,
            ),
          addLocalRepository: async (
            _parent: unknown,
            args: AddLocalRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const path = args.path.trim()
                if (path.length === 0) {
                  return yield* Effect.fail(
                    new GraphQLError("Path is required", {
                      extensions: { code: "BAD_USER_INPUT" },
                    }),
                  )
                }
                const localGit = yield* LocalGit
                const db = yield* DbService
                const inspected = yield* localGit.inspect(path)
                const resolved = yield* verifyRepositoryIdentity(inspected)
                const added = yield* db.addRepository({
                  forge: resolved.forge,
                  forgeHost: resolved.forgeHost,
                  projectPath: resolved.projectPath,
                  localPath: inspected.localPath,
                  isBare: inspected.isBare,
                })
                yield* activatePollingIfCredentialed(added, {
                  metadataTimeout: keymaxxerMetadataTimeout,
                }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Automatic Repository polling was not activated",
                      {
                        repositoryId: added.id,
                        error,
                      },
                    ),
                  ),
                )
                return added
              }).pipe(Effect.withSpan("graphql-api.addLocalRepository")),
              context,
            ),
          inspectLocalRepository: async (
            _parent: unknown,
            args: AddLocalRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const path = args.path.trim()
                if (path.length === 0) {
                  return yield* Effect.fail(
                    new GraphQLError("Path is required", {
                      extensions: { code: "BAD_USER_INPUT" },
                    }),
                  )
                }
                const localGit = yield* LocalGit
                return yield* localGit.inspect(path)
              }).pipe(Effect.withSpan("graphql-api.inspectLocalRepository")),
              context,
            ),
          pickLocalDirectory: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const picker = yield* DirectoryPicker
                return yield* picker.pick
              }).pipe(Effect.withSpan("graphql-api.pickLocalDirectory")),
              context,
            ),
          addRepositoryGitHubToken: async (
            _parent: unknown,
            args: RepositoryCredentialArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              tokenProvisioning
                .withPermits(1)(
                  Effect.gen(function* () {
                    const db = yield* DbService
                    const repositories = yield* db.listRepositories
                    const repository = repositories.find(
                      ({ id }) => id === args.repositoryId,
                    )
                    if (repository === undefined) {
                      return yield* new RepositoryNotFoundError({
                        repositoryId: args.repositoryId,
                      })
                    }
                    if (repository.forge !== "github") {
                      return yield* new RepositoryCredentialError({
                        message:
                          "addRepositoryGitHubToken is only valid for GitHub Repositories",
                      })
                    }

                    const keymaxxer = yield* KeymaxxerService
                    const account = repository.projectPath
                    const existingToken = yield* withKeymaxxerMetadataTimeout(
                      keymaxxer.findSecret({
                        provider: "github",
                        account,
                      }),
                      keymaxxerMetadataTimeout,
                      "findSecret",
                    )
                    let tokenName = existingToken
                    if (tokenName === null) {
                      tokenName = githubTokenSecretName(repository)
                      if (
                        yield* withKeymaxxerMetadataTimeout(
                          keymaxxer.hasSecret(tokenName),
                          keymaxxerMetadataTimeout,
                          "hasSecret",
                        )
                      ) {
                        return yield* new RepositoryCredentialError({
                          message: `Keymaxxer secret ${tokenName} already exists for another account`,
                        })
                      }
                      // Interactive secret entry/approval: intentionally not
                      // wrapped in the short metadata timeout. Holds
                      // tokenProvisioning until the operator finishes or cancels.
                      const added = yield* keymaxxer.addSecret({
                        name: tokenName,
                        provider: "github",
                        account,
                        environment: "prod",
                        access: "read-write",
                        description: `Fine-grained GitHub token for Ready for Agent on ${account}`,
                        tags: "ready-for-agent,harness,github",
                      })
                      if (!added) {
                        return yield* new RepositoryCredentialError({
                          message: "Keymaxxer GitHub token setup was cancelled",
                        })
                      }
                      tokenName = yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecret({
                          provider: "github",
                          account,
                        }),
                        keymaxxerMetadataTimeout,
                        "findSecret",
                      )
                      if (tokenName === null) {
                        return yield* new RepositoryCredentialError({
                          message:
                            "The saved Keymaxxer secret does not match this GitHub repository",
                        })
                      }
                    }
                    counts.delete(repository.id)
                    const github = yield* GitHubService
                    github.resetPullRequestCount?.(repository, tokenName)
                    yield* activateRepositoryPolling(repository.id).pipe(
                      Effect.catch((error) =>
                        Effect.logWarning(
                          "Automatic Repository polling was not activated",
                          {
                            repositoryId: repository.id,
                            error,
                          },
                        ),
                      ),
                    )
                    return repositoryCredential(repository, tokenName)
                  }),
                )
                .pipe(Effect.withSpan("graphql-api.addRepositoryGitHubToken")),
              context,
            ),
          addRepositoryGitLabToken: async (
            _parent: unknown,
            args: RepositoryCredentialArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              tokenProvisioning
                .withPermits(1)(
                  Effect.gen(function* () {
                    const db = yield* DbService
                    const repositories = yield* db.listRepositories
                    const repository = repositories.find(
                      ({ id }) => id === args.repositoryId,
                    )
                    if (repository === undefined) {
                      return yield* new RepositoryNotFoundError({
                        repositoryId: args.repositoryId,
                      })
                    }
                    if (repository.forge !== "gitlab") {
                      return yield* new RepositoryCredentialError({
                        message:
                          "addRepositoryGitLabToken is only valid for GitLab Repositories",
                      })
                    }

                    const keymaxxer = yield* KeymaxxerService
                    const account = gitlabVaultAccount(repository)
                    const existingToken = yield* withKeymaxxerMetadataTimeout(
                      keymaxxer.findSecret({
                        provider: "gitlab",
                        account,
                      }),
                      keymaxxerMetadataTimeout,
                      "findSecret",
                    )
                    let tokenName = existingToken
                    if (tokenName === null) {
                      tokenName = gitlabTokenSecretName(repository)
                      if (
                        yield* withKeymaxxerMetadataTimeout(
                          keymaxxer.hasSecret(tokenName),
                          keymaxxerMetadataTimeout,
                          "hasSecret",
                        )
                      ) {
                        return yield* new RepositoryCredentialError({
                          message: `Keymaxxer secret ${tokenName} already exists for another account`,
                        })
                      }
                      // Interactive secret entry/approval: intentionally not
                      // wrapped in the short metadata timeout. Holds
                      // tokenProvisioning until the operator finishes or cancels.
                      const added = yield* keymaxxer.addSecret({
                        name: tokenName,
                        provider: "gitlab",
                        account,
                        environment: "prod",
                        access: "read-write",
                        description: `GitLab personal access token for Ready for Agent on ${account}`,
                        tags: "ready-for-agent,harness,gitlab",
                      })
                      if (!added) {
                        return yield* new RepositoryCredentialError({
                          message: "Keymaxxer GitLab token setup was cancelled",
                        })
                      }
                      tokenName = yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecret({
                          provider: "gitlab",
                          account,
                        }),
                        keymaxxerMetadataTimeout,
                        "findSecret",
                      )
                      if (tokenName === null) {
                        return yield* new RepositoryCredentialError({
                          message:
                            "The saved Keymaxxer secret does not match this GitLab repository",
                        })
                      }
                    }
                    yield* activateRepositoryPolling(repository.id).pipe(
                      Effect.catch((error) =>
                        Effect.logWarning(
                          "Automatic Repository polling was not activated",
                          {
                            repositoryId: repository.id,
                            error,
                          },
                        ),
                      ),
                    )
                    return repositoryCredential(repository, tokenName)
                  }),
                )
                .pipe(Effect.withSpan("graphql-api.addRepositoryGitLabToken")),
              context,
            ),
          addRepositoryAzureDevOpsToken: async (
            _parent: unknown,
            args: RepositoryCredentialArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              tokenProvisioning
                .withPermits(1)(
                  Effect.gen(function* () {
                    const db = yield* DbService
                    const repositories = yield* db.listRepositories
                    const repository = repositories.find(
                      ({ id }) => id === args.repositoryId,
                    )
                    if (repository === undefined) {
                      return yield* new RepositoryNotFoundError({
                        repositoryId: args.repositoryId,
                      })
                    }
                    if (repository.forge !== "azure-devops") {
                      return yield* new RepositoryCredentialError({
                        message:
                          "addRepositoryAzureDevOpsToken is only valid for Azure DevOps Repositories",
                      })
                    }

                    const keymaxxer = yield* KeymaxxerService
                    const account = azureDevOpsVaultAccount(repository)
                    const existingToken = yield* withKeymaxxerMetadataTimeout(
                      keymaxxer.findSecret({
                        provider: "azure-devops",
                        account,
                      }),
                      keymaxxerMetadataTimeout,
                      "findSecret",
                    )
                    let tokenName = existingToken
                    if (tokenName === null) {
                      tokenName = azureDevOpsTokenSecretName(repository)
                      if (
                        yield* withKeymaxxerMetadataTimeout(
                          keymaxxer.hasSecret(tokenName),
                          keymaxxerMetadataTimeout,
                          "hasSecret",
                        )
                      ) {
                        return yield* new RepositoryCredentialError({
                          message: `Keymaxxer secret ${tokenName} already exists for another account`,
                        })
                      }
                      // Interactive secret entry/approval: intentionally not
                      // wrapped in the short metadata timeout. Holds
                      // tokenProvisioning until the operator finishes or cancels.
                      const added = yield* keymaxxer.addSecret({
                        name: tokenName,
                        provider: "azure-devops",
                        account,
                        environment: "prod",
                        access: "read-write",
                        description: `Azure DevOps personal access token for Ready for Agent on ${account}`,
                        tags: "ready-for-agent,harness,azure-devops",
                      })
                      if (!added) {
                        return yield* new RepositoryCredentialError({
                          message:
                            "Keymaxxer Azure DevOps token setup was cancelled",
                        })
                      }
                      tokenName = yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecret({
                          provider: "azure-devops",
                          account,
                        }),
                        keymaxxerMetadataTimeout,
                        "findSecret",
                      )
                      if (tokenName === null) {
                        return yield* new RepositoryCredentialError({
                          message:
                            "The saved Keymaxxer secret does not match this Azure DevOps repository",
                        })
                      }
                    }
                    yield* activateRepositoryPolling(repository.id).pipe(
                      Effect.catch((error) =>
                        Effect.logWarning(
                          "Automatic Repository polling was not activated",
                          {
                            repositoryId: repository.id,
                            error,
                          },
                        ),
                      ),
                    )
                    return repositoryCredential(repository, tokenName)
                  }),
                )
                .pipe(
                  Effect.withSpan("graphql-api.addRepositoryAzureDevOpsToken"),
                ),
              context,
            ),
          addLinearApiKey: async (
            _parent: unknown,
            _args: unknown,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              tokenProvisioning
                .withPermits(1)(
                  Effect.gen(function* () {
                    const keymaxxer = yield* KeymaxxerService
                    const existingToken = yield* withKeymaxxerMetadataTimeout(
                      keymaxxer.findSecret({
                        provider: LINEAR_VAULT_PROVIDER,
                        account: LINEAR_VAULT_ACCOUNT,
                      }),
                      keymaxxerMetadataTimeout,
                      "findSecret",
                    )
                    let tokenName = existingToken
                    if (tokenName === null) {
                      tokenName = LINEAR_API_KEY_SECRET_NAME
                      if (
                        yield* withKeymaxxerMetadataTimeout(
                          keymaxxer.hasSecret(tokenName),
                          keymaxxerMetadataTimeout,
                          "hasSecret",
                        )
                      ) {
                        return yield* new RepositoryCredentialError({
                          message: `Keymaxxer secret ${tokenName} already exists for another account`,
                        })
                      }
                      const added = yield* keymaxxer.addSecret({
                        name: tokenName,
                        provider: LINEAR_VAULT_PROVIDER,
                        account: LINEAR_VAULT_ACCOUNT,
                        environment: "prod",
                        access: "read-write",
                        description:
                          "Linear personal API key for Ready for Agent",
                        tags: "ready-for-agent,harness,linear",
                      })
                      if (!added) {
                        return yield* new RepositoryCredentialError({
                          message:
                            "Keymaxxer Linear API key setup was cancelled",
                        })
                      }
                      tokenName = yield* withKeymaxxerMetadataTimeout(
                        keymaxxer.findSecret({
                          provider: LINEAR_VAULT_PROVIDER,
                          account: LINEAR_VAULT_ACCOUNT,
                        }),
                        keymaxxerMetadataTimeout,
                        "findSecret",
                      )
                      if (tokenName === null) {
                        return yield* new RepositoryCredentialError({
                          message:
                            "The saved Keymaxxer secret does not match the Linear API key account",
                        })
                      }
                    }
                    const db = yield* DbService
                    const repositories = yield* db.listRepositories
                    for (const repository of repositories) {
                      if (repository.issueTracker === "linear") {
                        yield* activateRepositoryPolling(repository.id).pipe(
                          Effect.catch((error) =>
                            Effect.logWarning(
                              "Automatic Repository polling was not activated",
                              {
                                repositoryId: repository.id,
                                error,
                              },
                            ),
                          ),
                        )
                      }
                    }
                    return linearCredential(tokenName)
                  }),
                )
                .pipe(Effect.withSpan("graphql-api.addLinearApiKey")),
              context,
            ),
          removeRepository: async (
            _parent: unknown,
            args: RemoveRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                // A UI observation may predate a settings change. Retire the
                // current Forge path, including any authoritative-only cache.
                const repository = (yield* db.listRepositories).find(
                  ({ id }) => id === args.repositoryId,
                )
                yield* db.removeRepository(args.repositoryId)
                counts.delete(args.repositoryId)
                if (repository?.forge === "github") {
                  const github = yield* GitHubService
                  github.resetPullRequestCount?.(repository)
                }
                yield* suspendRepositoryPolling(args.repositoryId).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning(
                      "Repository polling was not suspended after removal",
                      {
                        repositoryId: args.repositoryId,
                        error,
                      },
                    ),
                  ),
                )
                return args.repositoryId
              }).pipe(Effect.withSpan("graphql-api.removeRepository")),
              context,
            ),
          resetWorkItem: async (
            _parent: unknown,
            args: ResetWorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.reset(args.workItemId)
              }).pipe(Effect.withSpan("graphql-api.resetWorkItem")),
              context,
            ),
          refreshRepository: async (
            _parent: unknown,
            args: RefreshRepositoryArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const db = yield* DbService
                const repositories = yield* db.listRepositories
                const repository = repositories.find(
                  ({ id }) => id === args.repositoryId,
                )
                if (repository === undefined) {
                  return yield* new RepositoryNotFoundError({
                    repositoryId: args.repositoryId,
                  })
                }

                // Accept promptly after Repository validation. Credential
                // availability and reconciliation outcomes belong to job
                // execution — do not block GraphQL on Keymaxxer dialogs.
                // Acceptance is intentionally non-blocking; the Refresh Job
                // worker may still wait on vault unlock or secret-use approval
                // while reconciling (failure/progress is job status, not this
                // mutation).
                const jobId = yield* enqueueRefreshRepositoryJob(repository.id)
                return {
                  id: jobId,
                  repositoryId: repository.id,
                }
              }).pipe(Effect.withSpan("graphql-api.refreshRepository")),
              context,
            ),
          implementNow: async (
            _parent: unknown,
            args: ImplementNowArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.implementNow(
                  args.repositoryId,
                  args.nativeId,
                )
              }).pipe(Effect.withSpan("graphql-api.implementNow")),
              context,
            ),
          startRepositoryCiRepair: async (
            _parent: unknown,
            args: StartRepositoryCiRepairArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.startCiRepair(args.repositoryId)
              }).pipe(Effect.withSpan("graphql-api.startRepositoryCiRepair")),
              context,
            ),
          implementCiRepair: async (
            _parent: unknown,
            args: ImplementNowArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.implementCiRepair(
                  args.repositoryId,
                  args.nativeId,
                )
              }).pipe(Effect.withSpan("graphql-api.implementCiRepair")),
              context,
            ),
          authorizeWorkItemAsCiRepair: async (
            _parent: unknown,
            args: WorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.authorizeAsCiRepair(args.workItemId)
              }).pipe(
                Effect.withSpan("graphql-api.authorizeWorkItemAsCiRepair"),
              ),
              context,
            ),
          implementWith: async (
            _parent: unknown,
            args: ImplementWithArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.implementWith(
                  args.repositoryId,
                  args.nativeId,
                  {
                    agentBackendId: args.profile.agentBackendId,
                    buildModel: args.profile.buildModel,
                    buildThinkingLevel: args.profile.buildThinkingLevel ?? null,
                    reviewSameAsBuild: args.profile.reviewSameAsBuild,
                    reviewModel: args.profile.reviewModel ?? null,
                    reviewThinkingLevel:
                      args.profile.reviewThinkingLevel ?? null,
                  },
                  args.options === undefined || args.options === null
                    ? undefined
                    : {
                        mergePolicy: fromGraphqlMergePolicy(
                          args.options.mergePolicy,
                        ),
                        implementLocally: args.options.implementLocally,
                      },
                  args.leafOnly,
                )
              }).pipe(Effect.withSpan("graphql-api.implementWith")),
              context,
            ),
          implementLocally: async (
            _parent: unknown,
            args: ImplementNowArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.implementLocally(
                  args.repositoryId,
                  args.nativeId,
                )
              }).pipe(Effect.withSpan("graphql-api.implementLocally")),
              context,
            ),
          implementAllWithAutoMerge: async (
            _parent: unknown,
            args: ImplementNowArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.implementAllWithAutoMerge(
                  args.repositoryId,
                  args.nativeId,
                )
              }).pipe(Effect.withSpan("graphql-api.implementAllWithAutoMerge")),
              context,
            ),
          queue: async (
            _parent: unknown,
            args: ImplementNowArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.queue(args.repositoryId, args.nativeId)
              }).pipe(Effect.withSpan("graphql-api.queue")),
              context,
            ),
          startRepositoryIntake: async (
            _parent: unknown,
            args: IssuesArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              startRepositoryIntake(args.repositoryId).pipe(
                Effect.withSpan("graphql-api.startRepositoryIntake"),
              ),
              context,
            ),
          retryWorkItems: async (
            _parent: unknown,
            args: RetryWorkItemsArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              retryWorkItems(
                args.repositoryId,
                args.selector,
                args.maxAutonomousRetries,
              ).pipe(Effect.withSpan("graphql-api.retryWorkItems")),
              context,
            ),
          retryWorkItem: async (
            _parent: unknown,
            args: WorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.retry(args.workItemId)
              }).pipe(Effect.withSpan("graphql-api.retryWorkItem")),
              context,
            ),
          updateWorkItemExecutionProfile: async (
            _parent: unknown,
            args: UpdateWorkItemExecutionProfileArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                const repositoryId = args.repositoryId?.trim() ?? ""
                if (repositoryId.length > 0) {
                  const current = yield* lifecycle.getWorkItem(args.workItemId)
                  if (current.repositoryId !== repositoryId) {
                    return yield* new WorkItemNotInRepositoryError({
                      workItemId: args.workItemId,
                      repositoryId,
                    })
                  }
                }
                return yield* lifecycle.updateWorkItemExecutionProfile(
                  args.workItemId,
                  executionProfileUpdatePatch(args.profile),
                )
              }).pipe(
                Effect.withSpan("graphql-api.updateWorkItemExecutionProfile"),
              ),
              context,
            ),
          resumeWorkItem: async (
            _parent: unknown,
            args: WorkItemArgs & {
              specWaiver?: SpecWaiverConfirmation | null
              answer?: string | null
            },
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.resume(
                  args.workItemId,
                  args.specWaiver ?? undefined,
                  args.answer ?? undefined,
                )
              }).pipe(Effect.withSpan("graphql-api.resumeWorkItem")),
              context,
            ),
          pauseWorkItem: async (
            _parent: unknown,
            args: WorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.pause(args.workItemId)
              }).pipe(Effect.withSpan("graphql-api.pauseWorkItem")),
              context,
            ),
          interruptWorkItem: async (
            _parent: unknown,
            args: WorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.interrupt(args.workItemId)
              }).pipe(Effect.withSpan("graphql-api.interruptWorkItem")),
              context,
            ),
          startWorkItem: async (
            _parent: unknown,
            args: WorkItemArgs,
            context: GraphqlRequestContext,
          ) =>
            runGraphql(
              Effect.gen(function* () {
                const lifecycle = yield* WorkItemLifecycle
                return yield* lifecycle.start(args.workItemId)
              }).pipe(Effect.withSpan("graphql-api.startWorkItem")),
              context,
            ),
        },
      },
    }),
    batching: true,
    cors: false,
    fetchAPI: { Response },
    graphqlEndpoint: "/graphql",
    graphiql: true,
    // Yoga defaults to info and logs every request ("Request processed").
    // The UI polls /graphql, so that line floods the terminal in dev and
    // production. Warn keeps warnings and errors; false would hide them.
    logging: "warn",
  })

  return {
    fetch: async (request: Request): Promise<Response> => {
      if (!isSameOriginRequest(request)) {
        return new Response("Cross-origin GraphQL requests are not allowed", {
          status: 403,
        })
      }
      return toNativeResponse(await yoga.fetch(request))
    },
  }
}

export type GraphqlApi = ReturnType<typeof createGraphqlApi>
