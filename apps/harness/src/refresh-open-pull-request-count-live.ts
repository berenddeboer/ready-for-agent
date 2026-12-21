import { type QueryClient, queryOptions } from "@tanstack/react-query"
import type { Repository } from "./repositories-query.js"

/**
 * How often the UI re-fetches GitHub-authoritative open non-draft PR counts
 * while the tab is visible. External PR changes do not emit Work Item SSE
 * events, so Work Item invalidation alone cannot keep the header count live.
 */
export const OPEN_PULL_REQUEST_COUNT_POLL_INTERVAL_MS = 120_000

/**
 * Dedicated TanStack Query cache identity for GitHub-authoritative open
 * non-draft Pull Request counts. Independent of the Configured Repositories
 * projection so count latency cannot cancel, block, or invalidate Repository
 * cards, credentials, Issues, Work Items, or controls.
 */
export const openPullRequestCountsQueryKey = [
  "open-pull-request-counts",
] as const

export type CountObservations = Record<
  string,
  {
    count: number | null
    refreshing: boolean
    refreshAfterMs: number | null
    authenticationError: string | null
    throttleRetryAtMs: number | null
    successfulLookupStartedAtMs: number | null
  }
>

type CountRepository = Pick<
  Repository,
  "id" | "forge" | "forgeHost" | "projectPath" | "credential"
>

// Each request reads a whole Forge group, regardless of the current card list.
export const countQueryKey = (github: boolean) =>
  [...openPullRequestCountsQueryKey, github ? "github" : "other"] as const

type CachedCounts = Record<
  string,
  CountObservations[string] & { identity: string }
>

const identity = ({
  forge,
  forgeHost,
  projectPath,
  credential,
}: CountRepository) =>
  JSON.stringify([
    forge,
    forgeHost,
    projectPath,
    ...(forge === "github"
      ? [credential.configured, credential.githubTokenSecretName]
      : []),
  ])

const matchingCounts = (
  repositories: readonly CountRepository[],
  data: CachedCounts,
) => {
  const current: CountObservations = {}
  for (const repo of repositories) {
    const observation = data[repo.id]
    if (observation?.identity === identity(repo)) current[repo.id] = observation
  }
  return current
}

export const countQueryOptions = (
  repositories: readonly CountRepository[],
  github: boolean,
  read: (github: boolean) => Promise<CountObservations>,
) => {
  const group = repositories.filter(
    (repo) => (repo.forge === "github") === github,
  )
  return queryOptions({
    queryKey: countQueryKey(github),
    enabled: group.length > 0,
    staleTime: 1_000,
    meta: { cachedPullRequestCounts: github },
    queryFn: async () => {
      const observations = await read(github)
      const counts: CachedCounts = {}
      for (const repo of group) {
        const observation = observations[repo.id]
        if (observation)
          counts[repo.id] = { ...observation, identity: identity(repo) }
      }
      return counts
    },
    select: (data) => matchingCounts(group, data),
    refetchInterval: ({ state: { data } }) => {
      // A list change may have joined a request that started before the add.
      // Pick up missing or retargeted cards on the next short poll.
      if (
        data &&
        group.some((repo) => data[repo.id]?.identity !== identity(repo))
      )
        return 2_000
      return github
        ? nextGithubCountPoll(data)
        : OPEN_PULL_REQUEST_COUNT_POLL_INTERVAL_MS
    },
  })
}

export const currentGithubCounts = (client: QueryClient) => {
  const repositories = client.getQueryData<readonly CountRepository[]>([
    "repositories",
  ])
  const data = client.getQueryData<CachedCounts>(countQueryKey(true))
  return repositories && data ? matchingCounts(repositories, data) : data
}

// Live catch-up and polling share any pending HTTP request.
export const refreshOpenPullRequestCounts = (client: QueryClient) =>
  client.invalidateQueries(
    { queryKey: openPullRequestCountsQueryKey },
    { cancelRefetch: false },
  )

// Token setup can keep the same secret name. Only send the repository ID;
// receiving tabs retire pending responses without echoing the notification.
const credentialChannels = new WeakMap<QueryClient, BroadcastChannel>()
export const followGithubTokenSetup = (client: QueryClient) => {
  if (typeof BroadcastChannel === "undefined") return
  const channel = new BroadcastChannel("ready-for-agent:github-token-setup")
  credentialChannels.set(client, channel)
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (typeof data === "string") void refreshGithubCredential(client, data)
  }
  return () => {
    credentialChannels.delete(client)
    channel.close()
  }
}

export const githubCountCredentialChanged = (
  client: QueryClient,
  repositoryId: string,
) => {
  credentialChannels.get(client)?.postMessage(repositoryId)
  return refreshGithubCredential(client, repositoryId)
}

const refreshGithubCredential = async (
  client: QueryClient,
  repositoryId: string,
) => {
  const github = { queryKey: countQueryKey(true) }
  // Discard any pre-setup response before removing the changed account.
  await client.cancelQueries(github)
  client.setQueryData<CachedCounts>(github.queryKey, (counts) => {
    if (!counts?.[repositoryId]) return undefined
    const next = { ...counts }
    delete next[repositoryId]
    return next
  })
  return client.invalidateQueries(github, { cancelRefetch: false })
}

export const nextGithubCountPoll = (
  data: Record<string, { refreshAfterMs?: number | null }> | undefined,
): number =>
  Object.values(data ?? {}).reduce(
    (delay, observation) =>
      Math.min(
        delay,
        observation.refreshAfterMs ?? OPEN_PULL_REQUEST_COUNT_POLL_INTERVAL_MS,
      ),
    OPEN_PULL_REQUEST_COUNT_POLL_INTERVAL_MS,
  )

/**
 * Header presentation for one Repository's open non-draft PR count.
 *
 * A missing per-repo value is loading whenever the dedicated projection is
 * pending or fetching (e.g. after add-repository while a stale map still
 * lacks the new id). "Unavailable" only applies when the query is settled
 * without a count for that Repository.
 */
export const openPullRequestCountPresentation = ({
  count,
  isPending,
  isFetching,
  isError,
}: {
  readonly count: number | undefined
  readonly isPending: boolean
  readonly isFetching: boolean
  readonly isError?: boolean
}): {
  readonly label: string
  readonly display: string
  readonly loading: boolean
} => {
  if (count !== undefined) {
    return {
      label:
        count === 1 ? "1 open pull request" : `${count} open pull requests`,
      display: String(count),
      loading: false,
    }
  }
  const loading = isFetching || (isPending && !isError)
  if (loading) {
    return {
      label: "Loading open pull requests",
      display: "…",
      loading: true,
    }
  }
  return {
    label: "Open pull requests unavailable",
    display: "—",
    loading: false,
  }
}
