import { createHarnessGraphqlClient } from "./harness-graphql.js"
import { liveReadOptions } from "./refresh-lists.js"

// Unbatched: must not wait for co-batched Keymaxxer credential reads.
const graphql = createHarnessGraphqlClient({ batch: false, timeoutMs: 10_000 })

export const githubConnectionQueryKey = ["github-connection"] as const

/** GitHub sign-in and throttle status held by the server. */
export const githubConnectionQuery = {
  ...liveReadOptions,
  queryKey: githubConnectionQueryKey,
  queryFn: async () => {
    const result = await graphql.query({
      githubConnection: { authenticationError: true, throttleRetryAtMs: true },
    })
    return result.githubConnection
  },
}
