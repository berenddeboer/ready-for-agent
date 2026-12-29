import { type QueryClient, focusManager } from "@tanstack/react-query"
import {
  type VisibilitySource,
  followLiveChanges,
} from "./follow-live-changes.js"
import {
  type LiveChangeStream,
  streamPipelineChanges,
} from "./live-connection.js"

export const kanbanStatusQueryKeyPrefix = ["kanban-status"] as const

type FollowUp = { revision: number; readonly done: Promise<void> }

const followUps = new WeakMap<Promise<unknown>, FollowUp>()

/**
 * Bring the board up to `revision`, or read it afresh when that is unknown.
 *
 * A read in progress is kept. Everything asked for meanwhile shares one
 * follow-up, which is skipped if the response already includes it. Hidden tabs
 * and unmounted boards are only marked stale: becoming visible or mounting
 * reads them.
 */
export const refreshPipeline = async (
  client: QueryClient,
  revision = Number.POSITIVE_INFINITY,
): Promise<void> => {
  const query = client.getQueryCache().find<{ readonly revision: number }>({
    queryKey: kanbanStatusQueryKeyPrefix,
    exact: true,
  })
  if (query === undefined) return

  const refresh = async (wanted: number) => {
    if ((query.state.data?.revision ?? 0) >= wanted) return
    await client.invalidateQueries(
      {
        queryKey: query.queryKey,
        exact: true,
        refetchType: focusManager.isFocused() ? "active" : "none",
      },
      // Any read that began since then is new enough.
      { cancelRefetch: false },
    )
  }

  const pending =
    query.state.fetchStatus === "fetching" ? query.promise : undefined
  if (pending === undefined) return refresh(revision)

  const existing = followUps.get(pending)
  if (existing !== undefined) {
    existing.revision = Math.max(existing.revision, revision)
    return existing.done
  }
  const settled = () => refresh(followUp.revision)
  const followUp: FollowUp = {
    revision,
    done: pending.then(settled, settled),
  }
  followUps.set(pending, followUp)
  return followUp.done
}

/**
 * The only follower that reads the board. The others skip it, so one change or
 * catch-up never reads it more than once.
 */
export const followPipelineLive = ({
  queryClient,
  signal,
  stream = streamPipelineChanges,
  documentRef,
  retryDelayMs,
}: {
  queryClient: QueryClient
  signal: AbortSignal
  stream?: (
    ...input: Parameters<LiveChangeStream<number | undefined>>
  ) => Promise<unknown>
  documentRef?: VisibilitySource
  retryDelayMs?: number
}): Promise<void> => {
  const refresh = async (revision?: number) => {
    if (!signal.aborted) await refreshPipeline(queryClient, revision)
  }
  return followLiveChanges({
    stream,
    onChange: refresh,
    // Not awaited: changes must not queue up behind a slow read.
    catchUp: async () => void refresh(),
    signal,
    documentRef,
    retryDelayMs,
  })
}
