import { QueryClient, QueryObserver, focusManager } from "@tanstack/react-query"
import {
  type CountObservations,
  OPEN_PULL_REQUEST_COUNT_POLL_INTERVAL_MS,
  countQueryKey,
  countQueryOptions,
  followGithubTokenSetup,
  githubCountCredentialChanged,
  nextGithubCountPoll,
  openPullRequestCountPresentation,
  openPullRequestCountsQueryKey,
  refreshOpenPullRequestCounts,
} from "../src/refresh-open-pull-request-count-live.js"
import { describe, expect, test } from "bun:test"

const githubCountsKey = countQueryKey(true)

describe("openPullRequestCountPresentation", () => {
  test("shows a known count with singular or plural label", () => {
    expect(
      openPullRequestCountPresentation({
        count: 1,
        isPending: false,
        isFetching: false,
      }),
    ).toEqual({
      label: "1 open pull request",
      display: "1",
      loading: false,
    })
    expect(
      openPullRequestCountPresentation({
        count: 0,
        isPending: false,
        isFetching: true,
      }),
    ).toEqual({
      label: "0 open pull requests",
      display: "0",
      loading: false,
    })
  })

  test("treats a missing count as loading while pending or fetching", () => {
    expect(
      openPullRequestCountPresentation({
        count: undefined,
        isPending: true,
        isFetching: false,
      }),
    ).toMatchObject({ display: "…", loading: true })
    // Stale shared map after add-repo: isPending false, isFetching true.
    expect(
      openPullRequestCountPresentation({
        count: undefined,
        isPending: false,
        isFetching: true,
      }),
    ).toEqual({
      label: "Loading open pull requests",
      display: "…",
      loading: true,
    })
  })

  test("marks a missing count unavailable only when settled", () => {
    expect(
      openPullRequestCountPresentation({
        count: undefined,
        isPending: false,
        isFetching: false,
      }),
    ).toEqual({
      label: "Open pull requests unavailable",
      display: "—",
      loading: false,
    })
  })
})

test("the earliest pending, retry or expiry deadline drives GitHub polling", () => {
  expect(
    nextGithubCountPoll({
      a: { refreshAfterMs: 90_000 },
      b: { refreshAfterMs: 10_000 },
    }),
  ).toBe(10_000)
  expect(
    nextGithubCountPoll({
      a: { refreshAfterMs: 90_000 },
      b: { refreshAfterMs: 2_000 },
    }),
  ).toBe(2_000)
  // A success at 40s is still fresh at 120s; the next read is due at 130s.
  expect(nextGithubCountPoll({ a: { refreshAfterMs: 10_000 } })).toBe(10_000)
})

test.each(["github", "gitlab"] as const)(
  "%s membership changes share pending requests and preserve the latest count when revisiting a list",
  async (forge) => {
    const github = forge === "github"
    const repo = {
      id: "a",
      forge,
      forgeHost: `${forge}.com`,
      projectPath: "acme/a",
      credential: {
        repositoryId: "a",
        configured: true,
        githubTokenSecretName: "first",
        githubTokenCreationUrl: "",
      },
    }
    const added = { ...repo, id: "b", projectPath: "acme/b" }
    const prior = {
      count: 7,
      refreshing: false,
      refreshAfterMs: null,
      authenticationError: null,
      throttleRetryAtMs: null,
      successfulLookupStartedAtMs: null,
    }
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    let pending = Promise.withResolvers<CountObservations>()
    let calls = 0
    const options = (...repos: (typeof repo)[]) =>
      countQueryOptions(repos, github, () => {
        calls++
        return pending.promise
      })
    const observer = new QueryObserver(client, options(repo))
    const stop = observer.subscribe(() => {})
    const visible = () => observer.getCurrentResult().data
    try {
      observer.setOptions(options(repo, added))
      const joined = refreshOpenPullRequestCounts(client)
      expect(calls).toBe(1)
      pending.resolve({ a: prior })
      await joined
      expect(visible()?.a?.count).toBe(7)
      expect(visible()?.b).toBeUndefined()

      pending = Promise.withResolvers()
      const refresh = refreshOpenPullRequestCounts(client)
      expect(visible()?.a?.count).toBe(7)
      pending.resolve({ a: { ...prior, count: 8 }, b: prior })
      await refresh
      expect(visible()?.b?.count).toBe(7)
      observer.setOptions(options(repo))
      expect(visible()?.b).toBeUndefined()
      pending = Promise.withResolvers()
      const failed = refreshOpenPullRequestCounts(client)
      expect(visible()?.a?.count).toBe(8)
      pending.reject(new Error("HTTP unavailable"))
      await failed
      expect(observer.getCurrentResult().isError).toBe(true)
      expect(visible()?.a?.count).toBe(8)

      pending = Promise.withResolvers()
      const late = refreshOpenPullRequestCounts(client)
      const changed = github
        ? {
            ...repo,
            credential: { ...repo.credential, githubTokenSecretName: "second" },
          }
        : { ...repo, projectPath: "new/project" }
      observer.setOptions(options(changed))
      pending.resolve({ a: prior })
      await late
      expect(visible()?.a).toBeUndefined()
      pending = Promise.withResolvers()
      const recovery = refreshOpenPullRequestCounts(client)
      pending.resolve({ a: { ...prior, count: 0 } })
      await recovery
      expect(visible()?.a?.count).toBe(0)
    } finally {
      stop()
      client.clear()
    }
  },
)

test("same-name token setup clears only the changed count in both tabs even when refresh fails", async () => {
  const sender = new QueryClient()
  const receiver = new QueryClient()
  const closeSender = followGithubTokenSetup(sender)
  const closeReceiver = followGithubTokenSetup(receiver)
  const reset = Promise.withResolvers<void>()
  const prior = { r: { count: 1 }, other: { count: 7 } }
  sender.setQueryData(githubCountsKey, prior)
  receiver.setQueryData(githubCountsKey, prior)
  const active = new QueryObserver(sender, {
    queryKey: githubCountsKey,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      throw new Error("HTTP unavailable")
    },
  })
  const unmount = active.subscribe(() => {})
  const stop = receiver.getQueryCache().subscribe(() => {
    const counts = receiver.getQueryData<CountObservations>(githubCountsKey)
    if (!counts?.r) reset.resolve()
  })
  try {
    await githubCountCredentialChanged(sender, "r")
    await reset.promise
    expect(active.getCurrentResult().isError).toBe(true)
    expect(sender.getQueryData(githubCountsKey)).toEqual({
      other: { count: 7 },
    })
    expect(receiver.getQueryData(githubCountsKey)).toEqual({
      other: { count: 7 },
    })
  } finally {
    unmount()
    stop()
    closeSender?.()
    closeReceiver?.()
    sender.clear()
    receiver.clear()
  }
})

describe("count query refresh", () => {
  test("exports a positive poll interval for GitHub-backed counts", () => {
    expect(OPEN_PULL_REQUEST_COUNT_POLL_INTERVAL_MS).toBe(120_000)
  })

  test("retains a last-known count map after a later count fetch fails", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    let calls = 0
    const openPullRequestCountsQuery = {
      queryKey: openPullRequestCountsQueryKey,
      queryFn: async () => {
        calls += 1
        if (calls === 1) return { "repo-1": 4 }
        throw new Error("GitHub throttled")
      },
    }

    await queryClient.fetchQuery(openPullRequestCountsQuery)
    await expect(
      queryClient.fetchQuery({ ...openPullRequestCountsQuery, staleTime: 0 }),
    ).rejects.toThrow("GitHub throttled")

    const data = queryClient.getQueryData<Readonly<Record<string, number>>>(
      openPullRequestCountsQuery.queryKey,
    )
    expect(data).toEqual({ "repo-1": 4 })
    expect(
      openPullRequestCountPresentation({
        count: data?.["repo-1"],
        isPending: false,
        isFetching: false,
      }),
    ).toMatchObject({ display: "4", loading: false })
  })

  test("a failed poll overrides a stale refreshing flag without hiding successes", async () => {
    const client = new QueryClient()
    client.setQueryData(githubCountsKey, { count: null, refreshing: true })
    const observer = new QueryObserver(client, {
      queryKey: githubCountsKey,
      queryFn: async (): Promise<{ count: null; refreshing: boolean }> => {
        throw new Error("offline")
      },
      retry: false,
    })
    const result = await observer.refetch()
    expect(result.data?.refreshing).toBe(true)
    const state = {
      isPending: result.isPending || result.data?.refreshing === true,
      isFetching: result.isFetching,
      isError: result.isError,
    }
    expect(
      openPullRequestCountPresentation({ ...state, count: undefined }),
    ).toMatchObject({ loading: false, display: "—" })
    expect(
      openPullRequestCountPresentation({ ...state, count: 7 }),
    ).toMatchObject({ loading: false, display: "7" })
    client.clear()
  })

  test("settles a first failed count fetch as unavailable rather than zero", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const openPullRequestCountsQuery = {
      queryKey: openPullRequestCountsQueryKey,
      queryFn: async () => {
        throw new Error("GitHub throttled")
      },
    }

    await expect(
      queryClient.fetchQuery(openPullRequestCountsQuery),
    ).rejects.toThrow("GitHub throttled")

    const data = queryClient.getQueryData<Readonly<Record<string, number>>>(
      openPullRequestCountsQuery.queryKey,
    )
    expect(data).toBeUndefined()
    expect(
      openPullRequestCountPresentation({
        count: data?.["repo-1"],
        isPending: false,
        isFetching: false,
      }),
    ).toEqual({
      label: "Open pull requests unavailable",
      display: "—",
      loading: false,
    })
  })

  test("uses a dedicated query key distinct from repositories", () => {
    expect(openPullRequestCountsQueryKey).toEqual(["open-pull-request-counts"])
    expect(openPullRequestCountsQueryKey).not.toEqual(["repositories"])
  })

  test("remount, visibility and live catch-up share an outstanding count without cancelling local reads", async () => {
    const client = new QueryClient()
    const pending = Promise.withResolvers<number>()
    const local = Promise.withResolvers<string[]>()
    const repositories = client.fetchQuery({
      queryKey: ["repositories"],
      queryFn: () => local.promise,
    })
    let calls = 0
    const query = {
      queryKey: githubCountsKey,
      queryFn: () => {
        calls++
        return pending.promise
      },
    }
    client.setQueryData(githubCountsKey, 1)
    client.mount()
    const mount = () => new QueryObserver(client, query).subscribe(() => {})
    const unmount = mount()
    unmount()
    const stop = mount()
    try {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      const catchUp = refreshOpenPullRequestCounts(client)
      local.resolve([])
      expect(await repositories).toEqual([])
      expect(calls).toBe(1)
      pending.resolve(2)
      await catchUp
      expect(client.getQueryData(githubCountsKey)).toBe(2)
      expect(calls).toBe(1)
    } finally {
      stop()
      client.unmount()
      focusManager.setFocused(undefined)
      client.clear()
    }
  })
})
