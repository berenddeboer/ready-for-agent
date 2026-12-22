import type { QueryClient } from "@tanstack/react-query"
import { configQueryKey } from "./config-query.js"
import { kanbanStatusQueryKeyPrefix, refreshLists } from "./refresh-lists.js"
import {
  countQueryKey,
  refreshOpenPullRequestCounts,
} from "./refresh-open-pull-request-count-live.js"
import { streamWorkItemsChanged } from "./work-items-live.js"

export const committedPullRequestsCountQueryKeyPrefix = [
  "committed-pull-requests-count",
] as const

/** Historical Completed page (all repos); not scoped by repositoryId. */
export const completedWorkItemsHistoryQueryKeyPrefix = [
  "completed-work-items",
] as const

export { kanbanStatusQueryKeyPrefix }

/**
 * Per-repo unfinished gate (`blockingUnfinishedWorkItemCount`) lives here.
 * GitHub-authoritative open non-draft PR count is a dedicated projection
 * (`openPullRequestCountsQuery`).
 * Work Item events may invalidate that projection fire-and-forget for faster
 * harness-owned PR freshness, but never cancel, await, or couple their
 * completion or subscription lifetime to count refresh.
 */
const repositoriesQueryKey = ["repositories"] as const

/**
 * Keeps Work Items fresh via the Work-Items-changed invalidation subscription,
 * with reconnect and tab-visibility refetch as fallback for missed ephemeral
 * notifications.
 *
 * Refetches only the affected repository's workItems query on each event, and
 * also refetches active committed-pull-requests dashboard counts (global across
 * repositories) so the top strip stays live without polling. Refetches config
 * and repositories so unfinished / scoped backend-change gates stay current.
 *
 * Per-event Work Item handling does not await count refresh, so the SSE
 * loop can process the next notification while a coalesced trailing count
 * refresh is still in flight. Connect and visibility still await counts.
 */
export const followRepositoryWorkItemsLive = async ({
  queryClient,
  signal,
  stream = streamWorkItemsChanged,
  documentRef = typeof document === "undefined" ? undefined : document,
  retryDelayMs = 1_000,
}: {
  queryClient: QueryClient
  signal: AbortSignal
  stream?: typeof streamWorkItemsChanged
  documentRef?: Pick<
    Document,
    "visibilityState" | "addEventListener" | "removeEventListener"
  >
  retryDelayMs?: number
}): Promise<void> => {
  const refreshCachedQueries = (queryKey: readonly unknown[]) => {
    const active = { queryKey, type: "active" as const }
    // refetchQueries replaces background reads but joins a pending first
    // load. That initial snapshot may predate the Work Item notification.
    void queryClient.cancelQueries({
      ...active,
      predicate: (query) => query.state.data === undefined,
    })
    return queryClient.refetchQueries(active, { throwOnError: true })
  }

  let committedCountsRefresh: Promise<void> | undefined
  let committedCountsRefreshPending = false
  let committedCountsRetryLoop: Promise<void> | undefined
  let fullRefreshRetryLoop: Promise<void> | undefined
  let fullRefreshPending = false

  const waitForRetryDelay = () =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      }, retryDelayMs)
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      signal.addEventListener("abort", onAbort, { once: true })
    })

  /**
   * Refetch active committed-pull-requests-count windows (Today / Yesterday /
   * This week / Last week / Two weeks ago) observed by the mounted dashboard.
   * Coalesces so a burst of Work Item notifications shares one trailing
   * aggregate refresh.
   *
   * Intermediate pass failures are swallowed so pending notifications still
   * drain. A failure on the final pass rejects so callers can retry or
   * reconnect. Abort stops further trailing passes.
   */
  const refreshCommittedPullRequestsCounts = (): Promise<void> => {
    if (signal.aborted) return Promise.resolve()
    committedCountsRefreshPending = true
    if (committedCountsRefresh !== undefined) return committedCountsRefresh

    committedCountsRefresh = (async () => {
      let lastError: unknown
      try {
        while (committedCountsRefreshPending && !signal.aborted) {
          committedCountsRefreshPending = false
          try {
            await refreshCachedQueries(committedPullRequestsCountQueryKeyPrefix)
            lastError = undefined
          } catch (error) {
            lastError = error
          }
        }
      } finally {
        committedCountsRefresh = undefined
      }
      if (signal.aborted) {
        committedCountsRefreshPending = false
        return
      }
      if (committedCountsRefreshPending) {
        await refreshCommittedPullRequestsCounts()
        return
      }
      if (lastError !== undefined) throw lastError
    })()

    return committedCountsRefresh
  }

  /**
   * Keep retrying count refresh until it succeeds or the follower aborts.
   * Used for detached event-path refreshes that cannot tear down the SSE
   * stream on failure.
   */
  const scheduleCommittedPullRequestsCounts = () => {
    if (signal.aborted) return
    if (committedCountsRetryLoop !== undefined) {
      // Ensure the running loop performs at least one more pass after the
      // current attempt (including while waiting out a backoff delay).
      committedCountsRefreshPending = true
      return
    }

    committedCountsRetryLoop = (async () => {
      try {
        while (!signal.aborted) {
          try {
            await refreshCommittedPullRequestsCounts()
            return
          } catch {
            await waitForRetryDelay()
          }
        }
      } finally {
        committedCountsRetryLoop = undefined
        if (committedCountsRefreshPending && !signal.aborted) {
          scheduleCommittedPullRequestsCounts()
        }
      }
    })()
  }

  const refreshCompletedWorkItemsHistory = () =>
    refreshLists(queryClient, completedWorkItemsHistoryQueryKeyPrefix)

  // A live GitLab response can predate a Work Item event. Schedule one
  // trailing read per pending request, independent of GitHub's cached counts.
  let catchUpAfter: Promise<unknown> | undefined
  const catchUpLiveCounts = () => {
    const filter = { queryKey: countQueryKey(false), type: "active" as const }
    const query = queryClient.getQueryCache().find(filter)
    const pending =
      query?.state.fetchStatus === "fetching" ? query.promise : undefined
    if (!pending || pending === catchUpAfter) return
    catchUpAfter = pending
    const refetch = () => {
      catchUpAfter = undefined
      if (!signal.aborted)
        void queryClient.refetchQueries(filter, { cancelRefetch: false })
    }
    void pending.then(refetch, refetch)
  }

  const refresh = async (id: string) => {
    if (signal.aborted) return
    void refreshLists(queryClient, kanbanStatusQueryKeyPrefix)
    // Do not await counts here: notifications can arrive in bursts, so
    // awaiting aggregates would serialize one full count refresh per event and
    // defeat coalescing under bursty lifecycle notifications.
    scheduleCommittedPullRequestsCounts()
    catchUpLiveCounts()
    void refreshOpenPullRequestCounts(queryClient)
    // History is fire-and-forget: do not gate the SSE loop on archive latency.
    void refreshCompletedWorkItemsHistory().catch(() => undefined)
    await Promise.all([
      refreshLists(queryClient, ["work-items", id]),
      // Harness Settings includes the global unfinished Work Item count.
      refreshLists(queryClient, configQueryKey),
      // Repository settings backend gate uses per-repo blocking counts.
      refreshLists(queryClient, repositoriesQueryKey),
    ])
  }

  const refreshAll = async () => {
    if (signal.aborted) return
    void refreshLists(queryClient, kanbanStatusQueryKeyPrefix)
    // Open PR counts: schedule only — do not await so SSE reconnect catch-up
    // cannot couple to Keymaxxer-backed GitHub counting.
    void refreshOpenPullRequestCounts(queryClient)
    await Promise.all([
      refreshLists(queryClient, ["work-items"]),
      // Connect/visibility still await active history so the open archive is current.
      refreshCompletedWorkItemsHistory(),
      refreshCommittedPullRequestsCounts(),
      refreshLists(queryClient, configQueryKey),
      refreshLists(queryClient, repositoriesQueryKey),
    ])
  }

  const scheduleRefreshAll = () => {
    if (signal.aborted) return
    fullRefreshPending = true
    if (fullRefreshRetryLoop !== undefined) return

    fullRefreshRetryLoop = (async () => {
      try {
        while (!signal.aborted) {
          fullRefreshPending = false
          try {
            await refreshAll()
            if (!fullRefreshPending || signal.aborted) return
          } catch {
            await waitForRetryDelay()
          }
        }
      } finally {
        fullRefreshRetryLoop = undefined
        if (fullRefreshPending && !signal.aborted) {
          scheduleRefreshAll()
        }
      }
    })()
  }

  const refreshWhenVisible = () => {
    if (documentRef?.visibilityState === "visible") {
      catchUpLiveCounts()
      scheduleRefreshAll()
    }
  }

  documentRef?.addEventListener("visibilitychange", refreshWhenVisible)

  const cancelOwnedQueries = () => {
    committedCountsRefreshPending = false
    fullRefreshPending = false
    void queryClient.cancelQueries({
      queryKey: committedPullRequestsCountQueryKeyPrefix,
    })
    void queryClient.cancelQueries({
      queryKey: completedWorkItemsHistoryQueryKeyPrefix,
    })

    // The Repos queries own count polling; this follower only schedules invalidation.
  }
  signal.addEventListener("abort", cancelOwnedQueries, { once: true })

  let connectedOnce = false
  try {
    while (!signal.aborted) {
      const attempt = new AbortController()
      const onAbort = () => attempt.abort()
      signal.addEventListener("abort", onAbort, { once: true })
      try {
        await stream({
          signal: attempt.signal,
          onConnected: () => {
            if (connectedOnce) catchUpLiveCounts()
            connectedOnce = true
            return refreshAll()
          },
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
    signal.removeEventListener("abort", cancelOwnedQueries)
  }
}
