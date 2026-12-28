/**
 * Shared Harness Config query for Home and Harness Settings.
 *
 * Lives outside any single route module so Settings chrome and Repository
 * settings share one cache shape. Home passes its batched live-read client;
 * Settings uses a separate, time-bounded client for this read.
 */

import { createHarnessGraphqlClient } from "./harness-graphql.js"
import { liveReadOptions } from "./refresh-lists.js"

export const configQueryKey = ["config"] as const

export const configSelection = {
  selectedAgentBackend: true,
  defaultModel: true,
  defaultThinkingLevel: true,
  reviewModel: true,
  reviewThinkingLevel: true,
  maxConcurrentAgentTurns: true,
  maxConcurrentWorkItems: true,
  providerRecoveryMaxWaitMs: true,
  experimental: true,
  remoteExecution: {
    profile: true,
    region: true,
    architecture: true,
    memoryMiB: true,
    lifetimeSeconds: true,
  },
  unfinishedWorkItemCount: true,
  blockingUnfinishedWorkItemCount: true,
} as const

export const createConfigQuery = (
  graphql: Pick<
    ReturnType<typeof createHarnessGraphqlClient>,
    "query"
  > = createHarnessGraphqlClient({ timeoutMs: 10_000 }),
) => ({
  refetchInterval: liveReadOptions.refetchInterval,
  queryKey: configQueryKey,
  queryFn: async () => {
    const result = await graphql.query({
      config: configSelection,
    })
    return result.config
  },
})
