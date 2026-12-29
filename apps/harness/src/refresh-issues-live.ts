import type { QueryClient } from "@tanstack/react-query"
import {
  type VisibilitySource,
  followLiveChanges,
} from "./follow-live-changes.js"
import {
  type LiveChangeStream,
  streamIssuesChanged,
} from "./live-connection.js"
import { refreshLists } from "./refresh-lists.js"

/**
 * Keeps Repository Issues and reconciliation metadata fresh via the
 * Issues-changed invalidation subscription, with reconnect and tab-visibility
 * refetch as fallback for missed ephemeral notifications.
 */
export const followRepositoryIssuesLive = ({
  onRepositoryChanged,
  queryClient,
  signal,
  stream = streamIssuesChanged,
  documentRef,
  retryDelayMs,
}: {
  onRepositoryChanged?: (repositoryId: string) => void
  queryClient: QueryClient
  signal: AbortSignal
  stream?: (...input: Parameters<LiveChangeStream>) => Promise<unknown>
  documentRef?: VisibilitySource
  retryDelayMs?: number
}): Promise<void> => {
  const refresh = async (id?: string) => {
    if (signal.aborted) return
    if (id !== undefined) onRepositoryChanged?.(id)
    const scope = id === undefined ? [] : [id]
    await Promise.all([
      refreshLists(queryClient, ["repositories"]),
      refreshLists(queryClient, ["issues", ...scope]),
      refreshLists(queryClient, ["work-items", ...scope]),
    ])
  }

  return followLiveChanges({
    stream,
    onChange: refresh,
    catchUp: () => refresh(),
    signal,
    documentRef,
    retryDelayMs,
  })
}
