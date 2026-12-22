import { generateSubscriptionOp } from "@ready-for-agent/graphql-client"
import { readRepositoryChanges } from "./read-repository-changes.js"

export const parseIssuesSubscriptionEvent = (event: string): string | null => {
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
    data?: { repositoryIssuesChanged?: string }
    errors?: unknown
  }
  if (result.errors !== undefined) {
    throw new Error("Issue change subscription failed")
  }
  return result.data?.repositoryIssuesChanged ?? null
}

/** Minimal fetch surface used by the Issues subscription stream. */
export type IssuesLiveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>

export const streamIssuesChanged = async ({
  signal,
  onConnected,
  onChange,

  fetch: fetchRequest = fetch,
}: {
  signal: AbortSignal
  onConnected: () => void | Promise<void>
  onChange: (repositoryId: string) => void | Promise<void>

  fetch?: IssuesLiveFetch
}): Promise<void> => {
  const operation = generateSubscriptionOp({
    repositoryIssuesChanged: true,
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
    throw new Error(`Issue change subscription returned ${response.status}`)
  }

  await onConnected()

  return readRepositoryChanges(
    response.body,
    signal,
    parseIssuesSubscriptionEvent,
    onChange,
  )
}
