import { Context, Effect, Layer, Runtime, Schema } from "effect"
import { createClient } from "@ready-for-agent/graphql-client"
import {
  type CanonicalRepositoryIdentity,
  type IntakeCandidateAction,
  type IntakeIssueResult,
  type RetryWorkItemResult,
  type StatusCiGate,
  type StatusLane,
  type StatusLaneId,
  type StatusStepRunReason,
  type StatusWorkItemRow,
  toCanonicalRepositoryIdentity,
} from "../cli-json.ts"
import type { LocalRepository, RepositorySummary } from "../domain.ts"
import {
  GraphqlUrlNotEndpointError,
  HARNESS_VERSION_MISMATCH_CODE,
  describeGraphqlFailure,
} from "../graphql-error.ts"
import type { SandboxSettings } from "../sandbox/target.ts"
import { ApplicationConfig } from "./application-config.ts"

const jsonMediaType = (contentType: string | null): string | undefined => {
  if (contentType === null) {
    return undefined
  }
  return contentType.split(";")[0]?.trim().toLowerCase()
}

const isJsonContentType = (contentType: string | null): boolean => {
  const mediaType = jsonMediaType(contentType)
  return (
    mediaType === "application/json" || mediaType?.endsWith("+json") === true
  )
}

/** Reject HTML (and other non-JSON) before genql parses the response body. */
const createGraphqlEndpointFetch =
  (configuredUrl: string) =>
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await fetch(input, init)
    if (!isJsonContentType(response.headers.get("content-type"))) {
      throw new GraphqlUrlNotEndpointError(configuredUrl)
    }
    return response
  }

/**
 * Expected GraphQL operator failures. Marked as already reported so
 * `BunRuntime.runMain` does not pretty-print a multi-frame stack after the
 * CLI writes the versioned JSON error once (harness-down and similar).
 * `code` is the Harness `extensions.code` or a CLI-owned transport code.
 */
export class GraphqlRequestFailed extends Schema.TaggedError<GraphqlRequestFailed>()(
  "GraphqlRequestFailed",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {
  override readonly [Runtime.errorReported] = false
}

export type ConfiguredRepository = {
  readonly id: string
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
}

export type IntakeCandidatesResult = {
  readonly repository: {
    readonly id: string
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
    readonly issuesReconciledAt: string | null
  }
  readonly candidates: readonly {
    readonly issueNumber: number
    readonly nativeId: string
    readonly displayId: string
    readonly title: string
    readonly url: string
    readonly action: IntakeCandidateAction
  }[]
}

export type RepositoryIntakeResult = {
  readonly repository: {
    readonly id: string
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
    readonly issuesReconciledAt: string | null
  }
  readonly results: readonly IntakeIssueResult[]
}

export type RetryWorkItemsSelector =
  | { readonly nativeId: string }
  | { readonly workItemId: string }
  | { readonly allRetryable: true }

export type RetryWorkItemsResult = {
  readonly repository: {
    readonly id: string
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
  }
  readonly results: readonly RetryWorkItemResult[]
}

export type UpdateWorkItemExecutionProfilePatch = {
  readonly buildModel?: string
  readonly buildThinkingLevel?: string | null
  readonly reviewSameAsBuild?: boolean
  readonly reviewModel?: string
  readonly reviewThinkingLevel?: string | null
}

export type SetModelWorkItem = {
  readonly id: string
  readonly state: string
  readonly paused: boolean
  readonly executionProfile: {
    readonly buildModel: string
    readonly buildThinkingLevel: string | null
    readonly reviewSameAsBuild: boolean
    readonly reviewModel: string
    readonly reviewThinkingLevel: string | null
  } | null
}

export type KanbanStatusResult = {
  readonly repository: CanonicalRepositoryIdentity | null
  readonly ciGate?: StatusCiGate | null
  readonly lanes: readonly StatusLane[]
}

export type SessionWorkItemLookup = {
  readonly agentBackend: {
    readonly id: string
    readonly label: string
  }
  readonly sessionId: string
  readonly worktreePath: string | null
  readonly agentModel: string | null
  readonly thinkingLevel: string | null
}

const isStatusLaneId = (value: string): value is StatusLaneId => {
  switch (value) {
    case "QUEUE":
    case "BUILD":
    case "REVIEW":
    case "PR":
    case "ATTENTION":
    case "MERGED":
      return true
    default:
      return false
  }
}

type GraphqlCauseChainLink = {
  readonly name?: string | null
  readonly code?: string | null
  readonly message?: string | null
}

type GraphqlStepRunReason = {
  readonly code?: string | null
  readonly message?: string | null
  readonly retryAt?: string | null
  readonly detail?: {
    readonly code?: string | null
    readonly classification?: string | null
    readonly providerCode?: string | null
    readonly model?: string | null
    readonly provider?: {
      readonly id: string
      readonly label: string
    } | null
    readonly causeChain?: readonly GraphqlCauseChainLink[] | null
  } | null
}

type GraphqlStatusWorkItem = {
  readonly id: string
  readonly issueNumber: number | null
  readonly issueTitle: string | null
  readonly state: string
  readonly status: string
  readonly statusLabel: string
  readonly statusMessage: string | null
  readonly paused: boolean
  readonly canRetry: boolean
  readonly latestStepRunReason?: GraphqlStepRunReason | null
  readonly pullRequestNumber: number | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly stateReadyAt: string
  readonly postponedUntil: string | null
}

const toStatusCauseChainLink = (link: GraphqlCauseChainLink) => ({
  ...(link.name != null ? { name: link.name } : {}),
  ...(link.code != null ? { code: link.code } : {}),
  ...(link.message != null ? { message: link.message } : {}),
})

const toStatusStepRunReason = (
  reason: GraphqlStepRunReason | null | undefined,
): StatusStepRunReason | null => {
  if (reason === null || reason === undefined) {
    return null
  }
  const detail = reason.detail
  return {
    code: reason.code ?? null,
    message: reason.message ?? null,
    detail:
      detail === null || detail === undefined
        ? null
        : {
            causeChain: (detail.causeChain ?? []).map(toStatusCauseChainLink),
            ...(detail.code != null ? { code: detail.code } : {}),
            ...(detail.classification != null
              ? { classification: detail.classification }
              : {}),
            ...(detail.providerCode != null
              ? { providerCode: detail.providerCode }
              : {}),
            ...(detail.model != null ? { model: detail.model } : {}),
            ...(detail.provider != null ? { provider: detail.provider } : {}),
          },
    retryAt: reason.retryAt ?? null,
  }
}

const toStatusWorkItemRow = (row: {
  readonly repository: {
    readonly id: string
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
  }
  readonly workItem: GraphqlStatusWorkItem
}): StatusWorkItemRow => ({
  repository: toCanonicalRepositoryIdentity(row.repository),
  id: row.workItem.id,
  issueNumber: row.workItem.issueNumber,
  issueTitle: row.workItem.issueTitle,
  state: row.workItem.state,
  status: row.workItem.status,
  statusLabel: row.workItem.statusLabel,
  statusMessage: row.workItem.statusMessage,
  paused: row.workItem.paused,
  canRetry: row.workItem.canRetry,
  latestStepRunReason: toStatusStepRunReason(row.workItem.latestStepRunReason),
  pullRequestNumber: row.workItem.pullRequestNumber,
  createdAt: row.workItem.createdAt,
  updatedAt: row.workItem.updatedAt,
  stateReadyAt: row.workItem.stateReadyAt,
  postponedUntil: row.workItem.postponedUntil,
})

const toStatusCiGate = (
  ciGate:
    | {
        readonly enabled: boolean
        readonly status: string
        readonly observedAt?: string | null
        readonly defaultBranch?: string | null
        readonly diagnostic?: string | null
        readonly definitions?: readonly {
          readonly identity: string
          readonly displayLabel: string
          readonly failureLatched: boolean
          readonly diagnostic?: string | null
          readonly latestRun?: { readonly htmlUrl?: string | null } | null
        }[]
        readonly activeIncident?: {
          readonly status: string
          readonly summary: string
        } | null
        readonly latestResolvedIncident?: {
          readonly status: string
          readonly summary: string
          readonly recoveryReason?: string | null
        } | null
      }
    | null
    | undefined,
): StatusCiGate | null => {
  if (ciGate === null || ciGate === undefined) {
    return null
  }
  if (
    ciGate.status !== "DISABLED" &&
    ciGate.status !== "OPEN" &&
    ciGate.status !== "CLOSED" &&
    ciGate.status !== "DEGRADED"
  ) {
    return null
  }
  return {
    enabled: ciGate.enabled,
    status: ciGate.status,
    observedAt: ciGate.observedAt ?? null,
    defaultBranch: ciGate.defaultBranch ?? null,
    diagnostic: ciGate.diagnostic ?? null,
    definitions: (ciGate.definitions ?? []).map((definition) => ({
      identity: definition.identity,
      displayLabel: definition.displayLabel,
      failureLatched: definition.failureLatched,
      diagnostic: definition.diagnostic ?? null,
      htmlUrl: definition.latestRun?.htmlUrl ?? null,
    })),
    activeIncident:
      ciGate.activeIncident === null || ciGate.activeIncident === undefined
        ? null
        : {
            status: ciGate.activeIncident.status,
            summary: ciGate.activeIncident.summary,
          },
    latestResolvedIncident:
      ciGate.latestResolvedIncident === null ||
      ciGate.latestResolvedIncident === undefined
        ? null
        : {
            status: ciGate.latestResolvedIncident.status,
            summary: ciGate.latestResolvedIncident.summary,
            recoveryReason:
              ciGate.latestResolvedIncident.recoveryReason ?? null,
          },
  }
}

const toStatusLanes = (
  lanes: readonly {
    readonly id: string
    readonly label: string
    readonly count: number
    readonly workItems: readonly {
      readonly repository: {
        readonly id: string
        readonly forge: string
        readonly forgeHost: string
        readonly projectPath: string
      }
      readonly workItem: GraphqlStatusWorkItem
    }[]
  }[],
): readonly StatusLane[] =>
  lanes.map((lane) => {
    if (!isStatusLaneId(lane.id)) {
      throw new Error(`Unexpected Kanban lane id from GraphQL: ${lane.id}`)
    }
    return {
      id: lane.id,
      label: lane.label,
      count: lane.count,
      workItems: lane.workItems.map(toStatusWorkItemRow),
    }
  })

export class GraphqlApi extends Context.Service<
  GraphqlApi,
  {
    readonly addRepository: (
      repository: LocalRepository,
    ) => Effect.Effect<RepositorySummary, GraphqlRequestFailed>
    readonly listRepositories: Effect.Effect<
      readonly ConfiguredRepository[],
      GraphqlRequestFailed
    >
    readonly intakeCandidates: (
      repositoryId: string,
    ) => Effect.Effect<IntakeCandidatesResult, GraphqlRequestFailed>
    readonly startRepositoryIntake: (
      repositoryId: string,
    ) => Effect.Effect<RepositoryIntakeResult, GraphqlRequestFailed>
    readonly retryWorkItems: (
      repositoryId: string,
      selector: RetryWorkItemsSelector,
      maxAutonomousRetries?: number,
    ) => Effect.Effect<RetryWorkItemsResult, GraphqlRequestFailed>
    readonly updateWorkItemExecutionProfile: (
      repositoryId: string,
      workItemId: string,
      patch: UpdateWorkItemExecutionProfilePatch,
    ) => Effect.Effect<SetModelWorkItem, GraphqlRequestFailed>
    readonly kanbanStatus: (
      repositoryId: string | null,
    ) => Effect.Effect<KanbanStatusResult, GraphqlRequestFailed>
    readonly workItemBySessionId: (
      sessionId: string,
    ) => Effect.Effect<SessionWorkItemLookup, GraphqlRequestFailed>
    /** The saved Remote execution settings, or null when not configured. */
    readonly remoteExecution: Effect.Effect<
      SandboxSettings | null,
      GraphqlRequestFailed
    >
  }
>()("ready-for-agent/GraphqlApi") {
  static readonly layer = Layer.effect(
    GraphqlApi,
    Effect.gen(function* () {
      const config = yield* ApplicationConfig
      const client = createClient({
        url: config.graphqlUrl,
        fetch: createGraphqlEndpointFetch(config.graphqlUrl),
      })

      const mapFailure = (cause: unknown): GraphqlRequestFailed => {
        if (cause instanceof GraphqlRequestFailed) {
          return cause
        }
        const failure = describeGraphqlFailure(cause, {
          graphqlUrl: config.graphqlUrl,
        })
        return new GraphqlRequestFailed({
          code: failure.code,
          message: failure.message,
        })
      }

      const readHarnessVersion = async (): Promise<string | undefined> => {
        try {
          const response = await fetch(config.graphqlUrl, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ query: "{ version }" }),
          })
          if (!isJsonContentType(response.headers.get("content-type"))) {
            return undefined
          }
          const payload: unknown = await response.json()
          if (typeof payload !== "object" || payload === null) {
            return undefined
          }
          if (!("data" in payload)) {
            return undefined
          }
          const data = payload.data
          if (typeof data !== "object" || data === null) {
            return undefined
          }
          if (!("version" in data) || typeof data.version !== "string") {
            return undefined
          }
          const version = data.version.trim()
          return version.length > 0 ? version : undefined
        } catch {
          return undefined
        }
      }

      const executeGraphql = async <A>(run: () => Promise<A>): Promise<A> => {
        try {
          return await run()
        } catch (cause) {
          const initial = describeGraphqlFailure(cause, {
            graphqlUrl: config.graphqlUrl,
          })
          if (initial.code !== HARNESS_VERSION_MISMATCH_CODE) {
            throw new GraphqlRequestFailed({
              code: initial.code,
              message: initial.message,
            })
          }
          const harnessVersion = await readHarnessVersion()
          const enriched = describeGraphqlFailure(cause, {
            graphqlUrl: config.graphqlUrl,
            harnessVersion,
          })
          throw new GraphqlRequestFailed({
            code: enriched.code,
            message: enriched.message,
          })
        }
      }

      const addRepository = Effect.fn("GraphqlApi.addRepository")(function* (
        repository: LocalRepository,
      ) {
        return yield* Effect.tryPromise({
          try: () =>
            executeGraphql(async () => {
              const result = await client.mutation({
                addRepository: {
                  __args: {
                    input: {
                      forge: repository.forge,
                      forgeHost: repository.forgeHost,
                      projectPath: repository.projectPath,
                      localPath: repository.localPath,
                      isBare: repository.isBare,
                    },
                  },
                  id: true,
                  forge: true,
                  forgeHost: true,
                  projectPath: true,
                  localPath: true,
                  isBare: true,
                },
              })
              const added = result.addRepository
              if (!added) {
                throw new Error("addRepository returned null")
              }
              return added
            }),
          catch: mapFailure,
        })
      })

      const listRepositories = Effect.tryPromise({
        try: () =>
          executeGraphql(async () => {
            const result = await client.query({
              repositories: {
                id: true,
                forge: true,
                forgeHost: true,
                projectPath: true,
              },
            })
            return result.repositories ?? []
          }),
        catch: mapFailure,
      }).pipe(Effect.withSpan("GraphqlApi.listRepositories"))

      const intakeCandidates = Effect.fn("GraphqlApi.intakeCandidates")(
        function* (repositoryId: string) {
          return yield* Effect.tryPromise({
            try: () =>
              executeGraphql(async () => {
                const result = await client.query({
                  intakeCandidates: {
                    __args: { repositoryId },
                    repository: {
                      id: true,
                      forge: true,
                      forgeHost: true,
                      projectPath: true,
                      issuesReconciledAt: true,
                    },
                    candidates: {
                      issueNumber: true,
                      nativeId: true,
                      displayId: true,
                      title: true,
                      url: true,
                      action: true,
                    },
                  },
                })
                const payload = result.intakeCandidates
                if (!payload) {
                  throw new Error("intakeCandidates returned null")
                }
                return {
                  repository: {
                    id: payload.repository.id,
                    forge: payload.repository.forge,
                    forgeHost: payload.repository.forgeHost,
                    projectPath: payload.repository.projectPath,
                    issuesReconciledAt:
                      payload.repository.issuesReconciledAt ?? null,
                  },
                  candidates: payload.candidates.map(
                    (candidate: {
                      readonly issueNumber: number
                      readonly nativeId: string
                      readonly displayId: string
                      readonly title: string
                      readonly url: string
                      readonly action: IntakeCandidateAction
                    }) => ({
                      issueNumber: candidate.issueNumber,
                      nativeId: candidate.nativeId,
                      displayId: candidate.displayId,
                      title: candidate.title,
                      url: candidate.url,
                      action: candidate.action,
                    }),
                  ),
                }
              }),
            catch: mapFailure,
          })
        },
      )

      const startRepositoryIntake = Effect.fn(
        "GraphqlApi.startRepositoryIntake",
      )(function* (repositoryId: string) {
        return yield* Effect.tryPromise({
          try: () =>
            executeGraphql(async () => {
              const result = await client.mutation({
                startRepositoryIntake: {
                  __args: { repositoryId },
                  repository: {
                    id: true,
                    forge: true,
                    forgeHost: true,
                    projectPath: true,
                    issuesReconciledAt: true,
                  },
                  results: {
                    on_RepositoryIntakeCreated: {
                      __typename: true,
                      issueNumber: true,
                      title: true,
                      url: true,
                      action: true,
                      workItem: {
                        id: true,
                        state: true,
                        status: true,
                      },
                    },
                    on_RepositoryIntakeFailed: {
                      __typename: true,
                      issueNumber: true,
                      title: true,
                      url: true,
                      action: true,
                      error: {
                        code: true,
                        message: true,
                      },
                    },
                  },
                },
              })
              const payload = result.startRepositoryIntake
              if (!payload) {
                throw new Error("startRepositoryIntake returned null")
              }
              const results: IntakeIssueResult[] = []
              for (const entry of payload.results ?? []) {
                // Genql union selection uses on_* fragments; __typename discriminates.
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RepositoryIntakeCreated" &&
                  "workItem" in entry &&
                  entry.workItem !== null &&
                  entry.workItem !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    title: entry.title,
                    url: entry.url,
                    action: entry.action,
                    outcome: "CREATED",
                    workItem: {
                      id: entry.workItem.id,
                      state: entry.workItem.state,
                      status: entry.workItem.status,
                    },
                  })
                  continue
                }
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RepositoryIntakeFailed" &&
                  "error" in entry &&
                  entry.error !== null &&
                  entry.error !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    title: entry.title,
                    url: entry.url,
                    action: entry.action,
                    outcome: "FAILED",
                    error: {
                      code: entry.error.code,
                      message: entry.error.message,
                    },
                  })
                  continue
                }
                throw new Error(
                  "startRepositoryIntake returned an unexpected result shape",
                )
              }
              return {
                repository: {
                  id: payload.repository.id,
                  forge: payload.repository.forge,
                  forgeHost: payload.repository.forgeHost,
                  projectPath: payload.repository.projectPath,
                  issuesReconciledAt:
                    payload.repository.issuesReconciledAt ?? null,
                },
                results,
              }
            }),
          catch: mapFailure,
        })
      })

      const retryWorkItems = Effect.fn("GraphqlApi.retryWorkItems")(function* (
        repositoryId: string,
        selector: RetryWorkItemsSelector,
        maxAutonomousRetries?: number,
      ) {
        return yield* Effect.tryPromise({
          try: () =>
            executeGraphql(async () => {
              const allRetryable =
                "allRetryable" in selector && selector.allRetryable === true
              const result = await client.mutation({
                retryWorkItems: {
                  __args: {
                    repositoryId,
                    selector,
                    ...(allRetryable
                      ? {
                          maxAutonomousRetries: maxAutonomousRetries ?? 3,
                        }
                      : {}),
                  },
                  repository: {
                    id: true,
                    forge: true,
                    forgeHost: true,
                    projectPath: true,
                  },
                  results: {
                    on_RetryWorkItemsRetried: {
                      __typename: true,
                      issueNumber: true,
                      workItem: {
                        id: true,
                        state: true,
                        status: true,
                      },
                    },
                    on_RetryWorkItemsSkipped: {
                      __typename: true,
                      issueNumber: true,
                      workItem: {
                        id: true,
                        state: true,
                        status: true,
                      },
                      reason: {
                        code: true,
                        message: true,
                      },
                    },
                    on_RetryWorkItemsFailed: {
                      __typename: true,
                      issueNumber: true,
                      workItem: {
                        id: true,
                        state: true,
                        status: true,
                      },
                      error: {
                        code: true,
                        message: true,
                      },
                    },
                    on_RetryWorkItemsLimitReached: {
                      __typename: true,
                      issueNumber: true,
                      workItem: {
                        id: true,
                        state: true,
                        status: true,
                      },
                      reason: {
                        code: true,
                        message: true,
                      },
                    },
                    on_RetryWorkItemsDeferred: {
                      __typename: true,
                      issueNumber: true,
                      workItem: {
                        id: true,
                        state: true,
                        status: true,
                      },
                      reason: {
                        code: true,
                        message: true,
                      },
                      retryAt: true,
                    },
                  },
                },
              })
              const payload = result.retryWorkItems
              if (!payload) {
                throw new Error("retryWorkItems returned null")
              }
              const results: RetryWorkItemResult[] = []
              for (const entry of payload.results ?? []) {
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RetryWorkItemsRetried" &&
                  "workItem" in entry &&
                  entry.workItem !== null &&
                  entry.workItem !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    outcome: "RETRIED",
                    workItem: {
                      id: entry.workItem.id,
                      state: entry.workItem.state,
                      status: entry.workItem.status,
                    },
                  })
                  continue
                }
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RetryWorkItemsSkipped" &&
                  "reason" in entry &&
                  entry.reason !== null &&
                  entry.reason !== undefined &&
                  "workItem" in entry &&
                  entry.workItem !== null &&
                  entry.workItem !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    outcome: "SKIPPED",
                    workItem: {
                      id: entry.workItem.id,
                      state: entry.workItem.state,
                      status: entry.workItem.status,
                    },
                    reason: {
                      code: entry.reason.code,
                      message: entry.reason.message,
                    },
                  })
                  continue
                }
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RetryWorkItemsFailed" &&
                  "error" in entry &&
                  entry.error !== null &&
                  entry.error !== undefined &&
                  "workItem" in entry &&
                  entry.workItem !== null &&
                  entry.workItem !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    outcome: "FAILED",
                    workItem: {
                      id: entry.workItem.id,
                      state: entry.workItem.state,
                      status: entry.workItem.status,
                    },
                    error: {
                      code: entry.error.code,
                      message: entry.error.message,
                    },
                  })
                  continue
                }
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RetryWorkItemsLimitReached" &&
                  "reason" in entry &&
                  entry.reason !== null &&
                  entry.reason !== undefined &&
                  "workItem" in entry &&
                  entry.workItem !== null &&
                  entry.workItem !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    outcome: "LIMIT_REACHED",
                    workItem: {
                      id: entry.workItem.id,
                      state: entry.workItem.state,
                      status: entry.workItem.status,
                    },
                    reason: {
                      code: entry.reason.code,
                      message: entry.reason.message,
                    },
                  })
                  continue
                }
                if (
                  entry !== null &&
                  typeof entry === "object" &&
                  "__typename" in entry &&
                  entry.__typename === "RetryWorkItemsDeferred" &&
                  "reason" in entry &&
                  entry.reason !== null &&
                  entry.reason !== undefined &&
                  "retryAt" in entry &&
                  typeof entry.retryAt === "string" &&
                  "workItem" in entry &&
                  entry.workItem !== null &&
                  entry.workItem !== undefined
                ) {
                  results.push({
                    issueNumber: entry.issueNumber,
                    outcome: "DEFERRED",
                    workItem: {
                      id: entry.workItem.id,
                      state: entry.workItem.state,
                      status: entry.workItem.status,
                    },
                    reason: {
                      code: entry.reason.code,
                      message: entry.reason.message,
                    },
                    retryAt: entry.retryAt,
                  })
                  continue
                }
                throw new Error(
                  "retryWorkItems returned an unexpected result shape",
                )
              }
              return {
                repository: {
                  id: payload.repository.id,
                  forge: payload.repository.forge,
                  forgeHost: payload.repository.forgeHost,
                  projectPath: payload.repository.projectPath,
                },
                results,
              }
            }),
          catch: mapFailure,
        })
      })

      const kanbanStatus = Effect.fn("GraphqlApi.kanbanStatus")(function* (
        repositoryId: string | null,
      ) {
        return yield* Effect.tryPromise({
          try: () =>
            executeGraphql(async () => {
              const result = await client.query({
                kanbanStatus: {
                  __args: repositoryId === null ? {} : { repositoryId },
                  repository: {
                    id: true,
                    forge: true,
                    forgeHost: true,
                    projectPath: true,
                    ciGate: {
                      enabled: true,
                      status: true,
                      observedAt: true,
                      defaultBranch: true,
                      diagnostic: true,
                      definitions: {
                        identity: true,
                        displayLabel: true,
                        failureLatched: true,
                        diagnostic: true,
                        latestRun: {
                          htmlUrl: true,
                        },
                      },
                      activeIncident: {
                        status: true,
                        summary: true,
                      },
                      latestResolvedIncident: {
                        status: true,
                        summary: true,
                        recoveryReason: true,
                      },
                    },
                  },
                  lanes: {
                    id: true,
                    label: true,
                    count: true,
                    workItems: {
                      repository: {
                        id: true,
                        forge: true,
                        forgeHost: true,
                        projectPath: true,
                      },
                      workItem: {
                        id: true,
                        issueNumber: true,
                        issueTitle: true,
                        state: true,
                        status: true,
                        statusLabel: true,
                        statusMessage: true,
                        paused: true,
                        canRetry: true,
                        latestStepRunReason: {
                          code: true,
                          message: true,
                          retryAt: true,
                          detail: {
                            code: true,
                            classification: true,
                            providerCode: true,
                            model: true,
                            provider: {
                              id: true,
                              label: true,
                            },
                            causeChain: {
                              name: true,
                              code: true,
                              message: true,
                            },
                          },
                        },
                        pullRequestNumber: true,
                        createdAt: true,
                        updatedAt: true,
                        stateReadyAt: true,
                        postponedUntil: true,
                      },
                    },
                  },
                },
              })
              const status = result.kanbanStatus
              if (!status) {
                throw new Error("kanbanStatus returned null")
              }
              return {
                repository:
                  status.repository === null || status.repository === undefined
                    ? null
                    : toCanonicalRepositoryIdentity(status.repository),
                ciGate: toStatusCiGate(status.repository?.ciGate),
                lanes: toStatusLanes(status.lanes ?? []),
              }
            }),
          catch: mapFailure,
        })
      })

      const updateWorkItemExecutionProfile = Effect.fn(
        "GraphqlApi.updateWorkItemExecutionProfile",
      )(function* (
        repositoryId: string,
        workItemId: string,
        patch: UpdateWorkItemExecutionProfilePatch,
      ) {
        return yield* Effect.tryPromise({
          try: () =>
            executeGraphql(async () => {
              const profile: {
                buildModel?: string
                buildThinkingLevel?: string | null
                reviewSameAsBuild?: boolean
                reviewModel?: string
                reviewThinkingLevel?: string | null
              } = {}
              if (patch.buildModel !== undefined) {
                profile.buildModel = patch.buildModel
              }
              if (patch.buildThinkingLevel !== undefined) {
                profile.buildThinkingLevel = patch.buildThinkingLevel
              }
              if (patch.reviewSameAsBuild !== undefined) {
                profile.reviewSameAsBuild = patch.reviewSameAsBuild
              }
              if (patch.reviewModel !== undefined) {
                profile.reviewModel = patch.reviewModel
              }
              if (patch.reviewThinkingLevel !== undefined) {
                profile.reviewThinkingLevel = patch.reviewThinkingLevel
              }
              const result = await client.mutation({
                updateWorkItemExecutionProfile: {
                  __args: {
                    repositoryId,
                    workItemId,
                    profile,
                  },
                  id: true,
                  state: true,
                  paused: true,
                  executionProfile: {
                    buildModel: true,
                    buildThinkingLevel: true,
                    reviewSameAsBuild: true,
                    reviewModel: true,
                    reviewThinkingLevel: true,
                  },
                },
              })
              const payload = result.updateWorkItemExecutionProfile
              if (!payload) {
                throw new Error("updateWorkItemExecutionProfile returned null")
              }
              const executionProfile = payload.executionProfile
              return {
                id: payload.id,
                state: payload.state,
                paused: payload.paused,
                executionProfile:
                  executionProfile === null || executionProfile === undefined
                    ? null
                    : {
                        buildModel: executionProfile.buildModel,
                        buildThinkingLevel:
                          executionProfile.buildThinkingLevel ?? null,
                        reviewSameAsBuild: executionProfile.reviewSameAsBuild,
                        reviewModel: executionProfile.reviewModel,
                        reviewThinkingLevel:
                          executionProfile.reviewThinkingLevel ?? null,
                      },
              }
            }),
          catch: mapFailure,
        })
      })

      const workItemBySessionId = Effect.fn("GraphqlApi.workItemBySessionId")(
        function* (sessionId: string) {
          return yield* Effect.tryPromise({
            try: () =>
              executeGraphql(async () => {
                const result = await client.query({
                  workItemBySessionId: {
                    __args: { sessionId },
                    agentBackend: {
                      id: true,
                      label: true,
                    },
                    sessionId: true,
                    worktreePath: true,
                    agentModel: true,
                    thinkingLevel: true,
                  },
                })
                const payload = result.workItemBySessionId
                if (!payload) {
                  throw new Error("workItemBySessionId returned null")
                }
                return {
                  agentBackend: {
                    id: payload.agentBackend.id,
                    label: payload.agentBackend.label,
                  },
                  sessionId: payload.sessionId,
                  worktreePath: payload.worktreePath ?? null,
                  agentModel: payload.agentModel ?? null,
                  thinkingLevel: payload.thinkingLevel ?? null,
                }
              }),
            catch: mapFailure,
          })
        },
      )

      const remoteExecution = Effect.tryPromise({
        try: () =>
          executeGraphql(async () => {
            const { config } = await client.query({
              config: {
                remoteExecution: {
                  profile: true,
                  region: true,
                  architecture: true,
                  memoryMiB: true,
                },
              },
            })
            return config.remoteExecution ?? null
          }),
        catch: mapFailure,
      }).pipe(Effect.withSpan("GraphqlApi.remoteExecution"))

      return {
        remoteExecution,
        addRepository,
        listRepositories,
        intakeCandidates,
        startRepositoryIntake,
        retryWorkItems,
        updateWorkItemExecutionProfile,
        kanbanStatus,
        workItemBySessionId,
      }
    }),
  )
}
