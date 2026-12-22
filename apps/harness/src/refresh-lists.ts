import type { Query, QueryClient, QueryKey } from "@tanstack/react-query"

export const kanbanStatusQueryKeyPrefix = ["kanban-status"] as const

// TanStack stops retrying failed reads when the observer unmounts.
export const liveReadOptions = {
  networkMode: "always",
  retry: false,
  refetchInterval: ({ state }: { state: { status: string } }) =>
    state.status === "error" ? 3000 : false,
} as const

const followUps = new WeakMap<Promise<unknown>, Promise<void>>()

function refreshQuery(client: QueryClient, query: Query) {
  const refresh = () =>
    client.invalidateQueries(
      { queryKey: query.queryKey, exact: true },
      { cancelRefetch: false },
    )
  const pending = query.state.fetchStatus === "fetching" && query.promise
  if (!pending) return refresh()
  let next = followUps.get(pending)
  if (!next) {
    next = pending.then(refresh, refresh)
    followUps.set(pending, next)
  }
  return next
}

export async function refreshLists(client: QueryClient, queryKey: QueryKey) {
  await Promise.all(
    client
      .getQueryCache()
      .findAll({ queryKey })
      .map((query) => refreshQuery(client, query)),
  )
}
