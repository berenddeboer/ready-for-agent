import { generateSubscriptionOp } from "@ready-for-agent/graphql-client"
import { readRepositoryChanges } from "./read-repository-changes.js"

export const parseWorkItemsSubscriptionEvent = (
  event: string,
): string | null => {
  let eventType = "message"
  const data: string[] = []

  for (const line of event.split(/\r?\n/)) {
    if (line.startsWith("event:")) eventType = line.slice(6).trim()
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart())
  }

  if (eventType === "complete") return null
  if (eventType !== "next" && eventType !== "message") return null
  if (data.length === 0) return null

  const result = JSON.parse(data.join("\n")) as {
    data?: { repositoryWorkItemsChanged?: string }
    errors?: unknown
  }
  if (result.errors !== undefined) {
    throw new Error("Work Item change subscription failed")
  }
  return result.data?.repositoryWorkItemsChanged ?? null
}

/** Minimal fetch surface used by the Work Items subscription stream. */
export type WorkItemsLiveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>

export const streamWorkItemsChanged = async ({
  signal,
  onConnected,
  onChange,

  fetch: fetchRequest = fetch,
}: {
  signal: AbortSignal
  onConnected: () => void | Promise<void>
  onChange: (repositoryId: string) => void | Promise<void>

  fetch?: WorkItemsLiveFetch
}): Promise<void> => {
  const operation = generateSubscriptionOp({
    repositoryWorkItemsChanged: true,
  })

  const response = await fetchRequest("/graphql", {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(operation),
    signal,
  })

  if (!response.ok || response.body === null) {
    throw new Error(`Work Item change subscription returned ${response.status}`)
  }

  await onConnected()

  return readRepositoryChanges(
    response.body,
    signal,
    parseWorkItemsSubscriptionEvent,
    onChange,
  )
}
