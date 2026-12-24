import type { QueryClient } from "@tanstack/react-query"
import {
  type LiveChangeStream,
  streamIssuesChanged,
} from "./live-connection.js"
import { kanbanStatusQueryKeyPrefix, refreshLists } from "./refresh-lists.js"

/**
 * Keeps Repository Issues and reconciliation metadata fresh via the
 * Issues-changed invalidation subscription, with reconnect and tab-visibility
 * refetch as fallback for missed ephemeral notifications.
 */
export const followRepositoryIssuesLive = async ({
  onRepositoryChanged,
  queryClient,
  signal,
  stream = streamIssuesChanged,
  documentRef = typeof document === "undefined" ? undefined : document,
  retryDelayMs = 1_000,
}: {
  onRepositoryChanged?: (repositoryId: string) => void
  queryClient: QueryClient
  signal: AbortSignal
  stream?: (...input: Parameters<LiveChangeStream>) => Promise<unknown>
  documentRef?: Pick<
    Document,
    "visibilityState" | "addEventListener" | "removeEventListener"
  >
  retryDelayMs?: number
}): Promise<void> => {
  const refresh = async (id?: string) => {
    if (signal.aborted) return
    if (id !== undefined) onRepositoryChanged?.(id)
    const scope = id === undefined ? [] : [id]
    void refreshLists(queryClient, kanbanStatusQueryKeyPrefix)
    await Promise.all([
      refreshLists(queryClient, ["repositories"]),
      refreshLists(queryClient, ["issues", ...scope]),
      refreshLists(queryClient, ["work-items", ...scope]),
    ])
  }

  const refreshWhenVisible = () => {
    if (documentRef?.visibilityState === "visible") {
      void refresh().catch(() => undefined)
    }
  }

  documentRef?.addEventListener("visibilitychange", refreshWhenVisible)

  try {
    while (!signal.aborted) {
      const attempt = new AbortController()
      const onAbort = () => attempt.abort()
      signal.addEventListener("abort", onAbort, { once: true })
      try {
        await stream({
          signal: attempt.signal,
          onConnected: refresh,
          onChange: (id) => {
            void refresh(id)
          },
        })
      } catch {
        if (signal.aborted) return
      } finally {
        signal.removeEventListener("abort", onAbort)
        attempt.abort()
      }

      if (signal.aborted) return
      await new Promise<void>((resolve) => {
        const finish = () => {
          signal.removeEventListener("abort", cancel)
          resolve()
        }
        const timer = setTimeout(finish, retryDelayMs)
        const cancel = () => {
          clearTimeout(timer)
          finish()
        }
        signal.addEventListener("abort", cancel, { once: true })
      })
    }
  } finally {
    documentRef?.removeEventListener("visibilitychange", refreshWhenVisible)
  }
}
