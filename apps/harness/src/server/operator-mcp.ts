import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { z } from "zod"
import { repositoryEventTypes } from "@ready-for-agent/db-service"
import { isSameOriginRequest } from "@ready-for-agent/graphql-api"
import { GenqlError, createClient } from "@ready-for-agent/graphql-client"
import {
  describeRepositoryIdentityFailure,
  resolveRepositoryIdentity,
} from "@ready-for-agent/graphql-client/repository-identity"
import { resolveAgentModelSelection } from "@ready-for-agent/work-item-lifecycle"
import type { ApplicationRequestContext } from "../application-request-context.js"
import { canShowWorkItemResetAction } from "../work-item-job-actions.js"
import { operatorResults } from "./operator-mcp-results.js"

const text = z.string().trim().min(1)
const repository = text.describe(
  "Repository selector, e.g. host://owner/project, unique project name, or repositoryId from a webhook",
)
const issue = text.describe(
  "Tracker-native issue identity (nativeId from candidates)",
)
const workItemId = text.describe("Work Item ID")
const level = text.nullable().optional()
const modelFields = {
  buildModel: text,
  buildThinkingLevel: level,
  reviewSameAsBuild: z.boolean(),
  reviewModel: text.optional(),
  reviewThinkingLevel: level,
}
const profile = z.strictObject({ agentBackendId: text, ...modelFields })
const modelUpdate = z.strictObject(modelFields).partial()
const identity = {
  id: true,
  forgeHost: true,
  projectPath: true,
  issueTracker: true,
} as const
const modelPrefs = {
  defaultModel: true,
  defaultThinkingLevel: true,
  reviewModel: true,
  reviewThinkingLevel: true,
} as const
const summary = {
  id: true,
  repositoryId: true,
  state: true,
  status: true,
  issueSource: { nativeId: true, displayId: true, tracker: true, url: true },
} as const
const itemStatus = {
  ...summary,
  isTerminal: true,
  paused: true,
  canRetry: true,
  canResume: true,
  statusMessage: true,
  failureCode: true,
  decisionRequest: true,
  latestStepRunReason: { code: true, message: true },
  executionProfile: {
    backend: { id: true },
    buildModel: true,
    buildThinkingLevel: true,
    reviewSameAsBuild: true,
    reviewModel: true,
    reviewThinkingLevel: true,
  },
} as const
const gate = {
  status: true,
  diagnostic: true,
  defaultBranch: true,
  definitions: {
    identity: true,
    kind: true,
    displayLabel: true,
    failureLatched: true,
    diagnostic: true,
    failingRun: { runIdentity: true, htmlUrl: true },
  },
} as const
const errorFields = { code: true, message: true } as const
const retryItem = { __typename: true, workItem: summary } as const
const read = { readOnlyHint: true }
const write = { readOnlyHint: false }

class OperatorError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

async function result(operation: () => Promise<object>) {
  let document: Record<string, unknown>
  let isError = false
  try {
    document = { version: 1, result: await operation() }
  } catch (cause) {
    isError = true
    const code =
      cause instanceof GenqlError
        ? cause.errors[0]?.extensions?.code
        : cause instanceof OperatorError
          ? cause.code
          : undefined
    document = {
      version: 1,
      result: {
        error: {
          code: code ?? "OPERATION_FAILED",
          message:
            cause instanceof Error ? cause.message : "Harness operation failed",
        },
      },
    }
  }
  return {
    isError,
    structuredContent: document,
    content: [{ type: "text" as const, text: JSON.stringify(document) }],
  }
}

/** Stateless calls share the application's GraphQL runtime, never a network callback. */
export async function handleOperatorMcp(
  request: Request,
  {
    graphqlApi: api,
    webhookSubscriptions: subscriptions,
  }: ApplicationRequestContext,
) {
  if (!isSameOriginRequest(request))
    return new Response("Invalid Origin", { status: 403 })
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } })
  const client = createClient({
    url: new URL("/graphql", request.url).href,
    fetch: (url: string, init: RequestInit) =>
      api.fetch(new Request(url, { ...init, signal: request.signal })),
  })
  async function selected(selector: string) {
    const { repositories } = await client.query({ repositories: identity })
    const byId = repositories.find(({ id }) => id === selector)
    if (byId) return byId
    const match = resolveRepositoryIdentity(selector, repositories)
    if (match._tag === "matched") return match.repository
    const { code, message } = describeRepositoryIdentityFailure(match)
    throw new OperatorError(code, message)
  }
  async function candidates(repositoryId: string) {
    const { intakeCandidates } = await client.query({
      intakeCandidates: {
        __args: { repositoryId, preflightDefaults: false },
        repository: identity,
        candidates: {
          nativeId: true,
          displayId: true,
          issueNumber: true,
          title: true,
          url: true,
          action: true,
          blockedBy: {
            nativeId: true,
            displayId: true,
            issueNumber: true,
            issueUrl: true,
          },
        },
      },
    })
    return intakeCandidates
  }

  const server = new McpServer({ name: "ready-for-agent", version: "1" })
  if (subscriptions) {
    server.registerTool(
      "subscribe",
      {
        description:
          "Watch future Repository events at a paired destination. Repeating a filter keeps the existing subscription.",
        annotations: write,
        inputSchema: z.strictObject({
          repository,
          destination: text,
          events: z.array(z.enum(repositoryEventTypes)).min(1),
        }),
      },
      (args) =>
        result(async () => ({
          subscriptions: await subscriptions.subscribe(
            (await selected(args.repository)).id,
            args.destination,
            args.events,
          ),
        })),
    )
    server.registerTool(
      "list-subscriptions",
      {
        description:
          "List paired destination names and active event filters for a Repository.",
        annotations: read,
        inputSchema: z.strictObject({ repository }),
      },
      (args) =>
        result(async () => ({
          destinations: subscriptions.destinations,
          subscriptions: await subscriptions.list(
            (await selected(args.repository)).id,
          ),
        })),
    )
    server.registerTool(
      "cancel-subscription",
      {
        description:
          "Cancel a Repository event filter by subscription ID and discard its pending deliveries.",
        annotations: write,
        inputSchema: z.strictObject({ repository, subscriptionId: text }),
      },
      (args) =>
        result(async () =>
          subscriptions.cancel(
            (await selected(args.repository)).id,
            args.subscriptionId,
          ),
        ),
    )
  }
  server.registerTool(
    "candidates",
    {
      description:
        "List implementable and blocked Repository intake candidates.",
      outputSchema: operatorResults.candidates,
      annotations: read,
      inputSchema: z.strictObject({ repository }),
    },
    (args) =>
      result(async () => candidates((await selected(args.repository)).id)),
  )

  server.registerTool(
    "models",
    {
      description:
        "Discover Repository defaults and supported build/review models and thinking levels by backend.",
      outputSchema: operatorResults.models,
      annotations: read,
      inputSchema: z.strictObject({ repository }),
    },
    (args) =>
      result(async () => {
        const repo = await selected(args.repository)
        const { repositories, agentBackends } = await client.query({
          repositories: {
            __args: { repositoryId: repo.id },
            effectiveAgentBackend: true,
            ...modelPrefs,
          },
          agentBackends: { id: true },
        })
        const [settings] = repositories
        if (!settings)
          throw new OperatorError("REPOSITORY_NOT_FOUND", args.repository)
        const backendId = settings.effectiveAgentBackend
        const { harnessModelPrefs } = await client.query({
          harnessModelPrefs: { __args: { backendId }, ...modelPrefs },
        })
        const backends = await Promise.all(
          agentBackends.map(async ({ id }) => {
            const { previewAgentBackend } = await client.query({
              previewAgentBackend: {
                __args: { backendId: id },
                backend: { id: true, label: true },
                kind: true,
                reason: true,
                models: { id: true, thinkingLevels: true },
              },
            })
            return previewAgentBackend
          }),
        )
        return {
          repository: repo,
          defaults: {
            backendId,
            selection: resolveAgentModelSelection(settings, harnessModelPrefs),
          },
          backends,
        }
      }),
  )

  server.registerTool(
    "intake",
    {
      description:
        "Start one issue or explicitly all current candidates. Only one unblocked issue may take a profile override. An already_started result identifies an existing Work Item; the requested override was not applied. Use status to inspect its profile. Set remote: true to implement one unblocked issue on a billed AWS MicroVM, only when the operator asks for it. Remote requests use default models and fail instead of starting locally or queueing; already_started may identify local work.",
      outputSchema: operatorResults.intake,
      annotations: write,
      inputSchema: z.strictObject({
        repository,
        issue: issue.optional(),
        all: z.literal(true).optional(),
        profile: profile.optional(),
        remote: z
          .literal(true)
          .optional()
          .describe(
            "Implement remotely: one unblocked issue only, without all or profile. Omit for a default start",
          ),
      }),
    },
    (args) =>
      result(async () => {
        if (
          (args.issue === undefined) === (args.all === undefined) ||
          (args.all && args.profile)
        )
          throw new OperatorError(
            "INVALID_SELECTOR",
            "Select one issue or all: true; bulk intake uses defaults",
          )
        if (args.remote && (args.all || args.profile))
          throw new OperatorError(
            "INVALID_SELECTOR",
            "remote: true requires one issue and cannot be combined with all or profile",
          )
        const repo = await selected(args.repository)
        const repositoryId = repo.id
        if (args.issue === undefined) {
          const { startRepositoryIntake } = await client.mutation({
            startRepositoryIntake: {
              __args: { repositoryId },
              repository: identity,
              results: {
                on_RepositoryIntakeCreated: {
                  __typename: true,
                  nativeId: true,
                  action: true,
                  workItem: summary,
                },
                on_RepositoryIntakeFailed: {
                  __typename: true,
                  nativeId: true,
                  action: true,
                  error: errorFields,
                },
              },
            },
          })
          return startRepositoryIntake
        }
        const nativeId = args.issue
        const __args = { repositoryId, nativeId }
        const candidate = (await candidates(repositoryId)).candidates.find(
          (c) => c.nativeId === nativeId,
        )
        if (!candidate) {
          const { workItems } = await client.query({
            workItems: {
              __args: { ...__args, listKind: "WORKING" },
              ...summary,
            },
          })
          const existing = workItems
            .filter((w) => w.issueSource?.tracker === repo.issueTracker)
            .at(-1)
          if (existing)
            return { outcome: "already_started", workItemId: existing.id }
          throw new OperatorError(
            "NOT_INTAKE_CANDIDATE",
            `Issue ${nativeId} is not a current intake candidate`,
          )
        }
        if (candidate.action === "QUEUE" && args.profile)
          throw new OperatorError(
            "INVALID_EXECUTION_PROFILE",
            "Blocked issues can only be queued with defaults",
          )
        try {
          let id: string
          if (args.remote) {
            // Blocked issues go here too: the mutation rejects them with a reason.
            id = (
              await client.mutation({
                implementRemotely: { __args, id: true },
              })
            ).implementRemotely.id
          } else if (args.profile) {
            const { implementWith } = await client.mutation({
              implementWith: {
                __args: { ...__args, profile: args.profile, leafOnly: true },
                id: true,
              },
            })
            const [created] = implementWith
            if (!created)
              throw new Error("Implement With returned no Work Item")
            id = created.id
          } else if (candidate.action === "QUEUE") {
            id = (await client.mutation({ queue: { __args, id: true } })).queue
              .id
          } else {
            id = (await client.mutation({ implementNow: { __args, id: true } }))
              .implementNow.id
          }
          return { outcome: "created", workItemId: id }
        } catch (cause) {
          const extensions =
            cause instanceof GenqlError && cause.errors[0]?.extensions
          if (
            extensions &&
            extensions.code === "UNFINISHED_WORK_ITEM_EXISTS" &&
            typeof extensions.workItemId === "string"
          )
            return {
              outcome: "already_started",
              workItemId: extensions.workItemId,
            }
          throw cause
        }
      }),
  )

  server.registerTool(
    "status",
    {
      description:
        "Poll Work Items and default-branch Repository CI gates. Only CLOSED holds ordinary merges. Issue lookup requires a Repository.",
      outputSchema: operatorResults.status,
      annotations: read,
      inputSchema: z.strictObject({
        repository: repository.optional(),
        issue: issue.optional(),
        workItemId: workItemId.optional(),
        needsHuman: z.boolean().optional(),
      }),
    },
    (args) =>
      result(async () => {
        if (args.issue && (!args.repository || args.workItemId))
          throw new OperatorError(
            "INVALID_SELECTOR",
            "Issue lookup requires a Repository and no Work Item ID",
          )
        const repo = args.repository ? await selected(args.repository) : null
        const byId = args.workItemId
          ? (
              await client.query({
                workItem: {
                  __args: { workItemId: args.workItemId },
                  ...itemStatus,
                },
              })
            ).workItem
          : null
        if (byId && repo && repo.id !== byId.repositoryId)
          throw new OperatorError(
            "WORK_ITEM_NOT_IN_REPOSITORY",
            "Work Item does not belong to this Repository",
          )
        const repositoryId = byId?.repositoryId ?? repo?.id
        const { repositories: gates } = await client.query({
          repositories: { __args: { repositoryId }, ...identity, ciGate: gate },
        })
        const groups = await Promise.all(
          gates.map(async (repo) => {
            if (byId) return [byId]
            const { workItems } = await client.query({
              workItems: {
                __args: {
                  repositoryId: repo.id,
                  nativeId: args.issue,
                  includeOffBoard: true,
                },
                ...itemStatus,
              },
            })
            return args.issue
              ? workItems
                  .filter((w) => w.issueSource?.tracker === repo.issueTracker)
                  .slice(-1)
              : workItems
          }),
        )
        return {
          repositories: gates,
          workItems: groups
            .flat()
            .filter((w) => !args.needsHuman || w.state === "NEEDS_HUMAN"),
        }
      }),
  )

  server.registerTool(
    "authorize-ci-gate-bypass",
    {
      description:
        "Authorize one existing unfinished ordinary Work Item to merge across its Closed Repository CI Gate for the active CI Failure Incident. Paused Work Items stay paused; PR checks and Merge Policy still apply. Use status to find the Work Item ID.",
      outputSchema: operatorResults.authorizeCiGateBypass,
      annotations: { ...write, destructiveHint: false },
      inputSchema: z.strictObject({ workItemId }),
    },
    ({ workItemId }) =>
      result(async () => {
        const { authorizeWorkItemAsCiRepair: item } = await client.mutation({
          authorizeWorkItemAsCiRepair: {
            __args: { workItemId },
            id: true,
            status: true,
            ciRepair: {
              active: {
                incident: { id: true },
                authorizedAt: true,
                sourceAction: true,
              },
            },
          },
        })
        const active = item.ciRepair.active
        return {
          workItemId: item.id,
          status: item.status,
          activeAuthorization: active
            ? {
                incidentId: active.incident.id,
                authorizedAt: active.authorizedAt,
                sourceAction: active.sourceAction,
              }
            : null,
        }
      }),
  )

  server.registerTool(
    "cancel",
    {
      description:
        "Cancel a Work Item by ID using the same operation as Delete in the UI. Stops queued or running work and deletes its Work Item, Step Run history and worktree. Use status to find Work Item IDs.",
      outputSchema: operatorResults.cancel,
      annotations: { ...write, destructiveHint: true, idempotentHint: true },
      inputSchema: z.strictObject({ workItemId }),
    },
    ({ workItemId }) =>
      result(async () => {
        const __args = { workItemId }
        try {
          const { workItem } = await client.query({
            workItem: { __args, isTerminal: true, status: true },
          })
          if (
            !canShowWorkItemResetAction({
              compact: true,
              isTerminal: workItem.isTerminal,
              isNeedsHuman: workItem.status === "NEEDS_HUMAN",
              isFailed: workItem.status === "FAILED",
            })
          )
            throw new OperatorError(
              "CANCEL_NOT_ELIGIBLE",
              `Work Item ${workItemId} cannot be cancelled in status ${workItem.status}. Choose an eligible Work Item from status.`,
            )
          const { resetWorkItem } = await client.mutation({
            resetWorkItem: { __args },
          })
          return { outcome: "cancelled", workItemId: resetWorkItem }
        } catch (cause) {
          if (
            cause instanceof GenqlError &&
            cause.errors[0]?.extensions?.code === "WORK_ITEM_NOT_FOUND"
          )
            throw new OperatorError(
              "WORK_ITEM_NOT_FOUND",
              `Work Item ${workItemId} was not found. It may already have been cancelled; use status to find current Work Item IDs.`,
            )
          throw cause
        }
      }),
  )

  const pauseToolConfig = {
    inputSchema: z.strictObject({ workItemId }),
    outputSchema: operatorResults.updatedWorkItem,
    annotations: { ...write, destructiveHint: false, idempotentHint: true },
  }
  server.registerTool(
    "pause",
    {
      ...pauseToolConfig,
      description:
        "Pause one Work Item without interrupting its running Step Run. Use status to find the Work Item ID.",
    },
    (args) =>
      result(async () => {
        const { pauseWorkItem: workItem } = await client.mutation({
          pauseWorkItem: { __args: args, ...itemStatus },
        })
        return { workItem }
      }),
  )
  server.registerTool(
    "interrupt",
    {
      inputSchema: pauseToolConfig.inputSchema,
      outputSchema: operatorResults.updatedWorkItem,
      annotations: { ...write, destructiveHint: true, idempotentHint: false },
      description:
        "Stop the running Step Run of a paused Work Item, including its agent session. Call pause first. Keeps the worktree and session and clears the pause; continue with retry. If latestStepRunReason says the session may still be running, retry starts no new turn until it is idle.",
    },
    (args) =>
      result(async () => {
        try {
          const { interruptWorkItem: workItem } = await client.mutation({
            interruptWorkItem: { __args: args, ...itemStatus },
          })
          return { workItem }
        } catch (cause) {
          const extensions =
            cause instanceof GenqlError && cause.errors[0]?.extensions
          if (extensions && extensions.code === "INTERRUPT_NOT_ELIGIBLE")
            throw new OperatorError(
              "INTERRUPT_NOT_ELIGIBLE",
              extensions.reason === "not_paused"
                ? `Work Item ${args.workItemId} is not paused. Call pause first, then interrupt.`
                : `Work Item ${args.workItemId} has no running Step Run to interrupt. Use unpause to continue it.`,
            )
          throw cause
        }
      }),
  )
  // Unpause uses Start; only resume can answer a Needs Human handoff.
  server.registerTool(
    "unpause",
    {
      ...pauseToolConfig,
      description:
        "Start a paused Work Item when eligible. Use retry for failed work and resume for a Needs Human handoff.",
    },
    (args) =>
      result(async () => {
        const { startWorkItem: workItem } = await client.mutation({
          startWorkItem: { __args: args, ...itemStatus },
        })
        return { workItem }
      }),
  )

  server.registerTool(
    "resume",
    {
      description:
        "Resume an eligible Needs Human handoff in the existing agent session. Use status to find a Work Item with canResume and read its decision request. Include an operator answer when needed.",
      outputSchema: operatorResults.updatedWorkItem,
      annotations: { ...write, destructiveHint: false },
      inputSchema: z.strictObject({
        workItemId,
        answer: z.string().optional().describe("Answer for the resume prompt"),
      }),
    },
    (args) =>
      result(async () => {
        const { resumeWorkItem: workItem } = await client.mutation({
          resumeWorkItem: { __args: args, ...itemStatus },
        })
        return { workItem }
      }),
  )

  server.registerTool(
    "retry",
    {
      description:
        "Retry one issue, one Work Item or explicitly all autonomously retryable Repository items (skips paused and enforces the per-step budget).",
      outputSchema: operatorResults.retry,
      annotations: write,
      inputSchema: z.strictObject({
        repository,
        issue: issue.optional(),
        workItemId: workItemId.optional(),
        all: z.literal(true).optional(),
        maxAutonomousRetries: z
          .int()
          .nonnegative()
          .optional()
          .describe("Per-step budget for all: true only; defaults to 3"),
      }),
    },
    (args) =>
      result(async () => {
        if (
          [args.issue, args.workItemId, args.all].filter(
            (value) => value !== undefined,
          ).length !== 1
        )
          throw new OperatorError(
            "INVALID_RETRY_SELECTOR",
            "Choose exactly one of issue, workItemId, or all: true",
          )
        if (args.maxAutonomousRetries !== undefined && !args.all)
          throw new OperatorError(
            "INVALID_RETRY_SELECTOR",
            "maxAutonomousRetries requires all: true",
          )
        const { retryWorkItems } = await client.mutation({
          retryWorkItems: {
            __args: {
              repositoryId: (await selected(args.repository)).id,
              maxAutonomousRetries: args.maxAutonomousRetries,
              selector: {
                nativeId: args.issue,
                workItemId: args.workItemId,
                allRetryable: args.all,
              },
            },
            repository: identity,
            results: {
              on_RetryWorkItemsRetried: retryItem,
              on_RetryWorkItemsSkipped: { ...retryItem, reason: errorFields },
              on_RetryWorkItemsFailed: { ...retryItem, error: errorFields },
              on_RetryWorkItemsLimitReached: {
                ...retryItem,
                reason: errorFields,
              },
              on_RetryWorkItemsDeferred: {
                ...retryItem,
                reason: errorFields,
                retryAt: true,
              },
            },
          },
        })
        return retryWorkItems
      }),
  )
  server.registerTool(
    "set-model",
    {
      description:
        "Change the model profile from the next Step Run. Does not unpause a Work Item.",
      outputSchema: operatorResults.updatedWorkItem,
      annotations: write,
      inputSchema: z.strictObject({
        repository,
        workItemId,
        profile: modelUpdate,
      }),
    },
    (args) =>
      result(async () => {
        if (
          !Object.keys(args.profile).length ||
          (args.profile.reviewSameAsBuild &&
            (args.profile.reviewModel !== undefined ||
              args.profile.reviewThinkingLevel !== undefined))
        )
          throw new OperatorError(
            "INVALID_EXECUTION_PROFILE",
            "Provide a model change; same-as-build excludes separate review choices",
          )
        const { updateWorkItemExecutionProfile: workItem } =
          await client.mutation({
            updateWorkItemExecutionProfile: {
              __args: {
                repositoryId: (await selected(args.repository)).id,
                workItemId: args.workItemId,
                profile: args.profile,
              },
              ...itemStatus,
            },
          })
        return { workItem }
      }),
  )
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await server.close()
  }
}
