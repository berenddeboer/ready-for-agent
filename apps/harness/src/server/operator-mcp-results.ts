import { z } from "zod"
import {
  enumAgentBackendPreviewKind,
  enumCiRepairSourceAction,
  enumRepositoryCiGateStatus,
  enumRepositoryIntakeAction,
  enumWorkItemState,
  enumWorkItemStatus,
} from "@ready-for-agent/graphql-client"

const string = z.string()
const nullable = string.nullable()
const version = z.literal(1)
const reason = z.object({ code: string, message: string })
const document = <T extends z.ZodType>(result: T) =>
  z.object({ version, result: z.union([result, z.object({ error: reason })]) })
const repository = z.object({
  id: string,
  forgeHost: string,
  projectPath: string,
  issueTracker: string,
})
const action = z.enum(enumRepositoryIntakeAction)
const issueSource = z.object({
  nativeId: string,
  displayId: string,
  tracker: string,
  url: string,
})
const workItem = z.object({
  id: string,
  repositoryId: string,
  issueSource: issueSource.nullable(),
  state: z.enum(enumWorkItemState),
  status: z.enum(enumWorkItemStatus),
})
const status = workItem.extend({
  paused: z.boolean(),
  canResume: z.boolean(),
  canRetry: z.boolean(),
  isTerminal: z.boolean(),
  statusMessage: nullable,
  failureCode: nullable,
  decisionRequest: nullable,
  latestStepRunReason: z
    .object({ code: nullable, message: nullable })
    .nullable(),
  executionProfile: z
    .object({
      backend: z.object({ id: string }),
      buildModel: string,
      buildThinkingLevel: nullable,
      reviewSameAsBuild: z.boolean(),
      reviewModel: string,
      reviewThinkingLevel: nullable,
    })
    .nullable(),
})
const ciGate = z.object({
  status: z.enum(enumRepositoryCiGateStatus),
  diagnostic: nullable,
  defaultBranch: nullable,
  definitions: z.array(
    z.object({
      identity: string,
      kind: string,
      displayLabel: string,
      failureLatched: z.boolean(),
      diagnostic: nullable,
      failingRun: z
        .object({ runIdentity: string, htmlUrl: nullable })
        .nullable(),
    }),
  ),
})
const bulkIntake = z.discriminatedUnion("__typename", [
  z.object({
    __typename: z.literal("RepositoryIntakeCreated"),
    nativeId: string,
    action,
    workItem,
  }),
  z.object({
    __typename: z.literal("RepositoryIntakeFailed"),
    nativeId: string,
    action,
    error: reason,
  }),
])
const retry = z.discriminatedUnion("__typename", [
  z.object({ __typename: z.literal("RetryWorkItemsRetried"), workItem }),
  z.object({
    __typename: z.literal("RetryWorkItemsFailed"),
    workItem,
    error: reason,
  }),
  z.object({
    __typename: z.literal([
      "RetryWorkItemsSkipped",
      "RetryWorkItemsLimitReached",
    ]),
    workItem,
    reason,
  }),
  z.object({
    __typename: z.literal("RetryWorkItemsDeferred"),
    workItem,
    reason,
    retryAt: string,
  }),
])

export const operatorResults = {
  candidates: document(
    z.object({
      repository,
      candidates: z.array(
        z.object({
          issueNumber: z.int(),
          nativeId: string,
          displayId: string,
          title: string,
          url: string,
          action,
          blockedBy: z.array(
            z.object({
              issueNumber: z.int(),
              nativeId: string,
              displayId: string,
              issueUrl: string,
            }),
          ),
        }),
      ),
    }),
  ),
  models: document(
    z.object({
      repository,
      defaults: z.object({
        backendId: string,
        selection: z
          .object({
            model: string,
            thinkingLevel: nullable,
            reviewModel: string,
            reviewThinkingLevel: nullable,
          })
          .nullable(),
      }),
      backends: z.array(
        z.object({
          backend: z.object({ id: string, label: string }),
          kind: z.enum(enumAgentBackendPreviewKind),
          reason: nullable,
          models: z.array(
            z.object({ id: string, thinkingLevels: z.array(string) }),
          ),
        }),
      ),
    }),
  ),
  intake: document(
    z.union([
      z.object({
        outcome: z.enum(["created", "already_started"]),
        workItemId: string,
      }),
      z.object({ repository, results: z.array(bulkIntake) }),
    ]),
  ),
  status: document(
    z.object({
      repositories: z.array(repository.extend({ ciGate })),
      workItems: z.array(status),
    }),
  ),
  authorizeCiGateBypass: document(
    z.object({
      workItemId: string,
      status: workItem.shape.status,
      activeAuthorization: z
        .object({
          incidentId: string,
          authorizedAt: string,
          sourceAction: z.enum(enumCiRepairSourceAction),
        })
        .nullable(),
    }),
  ),
  cancel: document(
    z.object({ outcome: z.literal("cancelled"), workItemId: string }),
  ),
  resume: document(z.object({ workItem: status })),
  retry: document(z.object({ repository, results: z.array(retry) })),
  setModel: document(z.object({ workItem: status })),
}
