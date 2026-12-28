import { useQuery } from "@tanstack/react-query"
import { Banner } from "./banner.js"
import { createHarnessGraphqlClient } from "./harness-graphql.js"

// Unbatched: must not wait for co-batched reads that need Keymaxxer themselves.
const graphql = createHarnessGraphqlClient({ batch: false, timeoutMs: 10_000 })

/** Polled: the Keymaxxer Sidecar has no way to push to the Harness. */
const keymaxxerWaitingPromptQuery = {
  queryKey: ["keymaxxer-waiting-prompt"],
  networkMode: "always",
  retry: false,
  staleTime: 0,
  refetchInterval: 2_000,
  queryFn: async () =>
    (await graphql.query({ keymaxxerWaitingPrompt: true }))
      .keymaxxerWaitingPrompt ?? null,
} as const

export function KeymaxxerPromptBanner() {
  const prompt = useQuery(keymaxxerWaitingPromptQuery)
  // After a failed read the last message may already be answered.
  if (prompt.isError || prompt.data == null) return null
  return (
    <Banner tone="alarm" tag="Keymaxxer" role="alert">
      {prompt.data}
    </Banner>
  )
}
