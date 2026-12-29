import {
  QueryClient,
  QueryObserver,
  environmentManager,
} from "@tanstack/react-query"
import { KANBAN_FAILED_LIMIT } from "@ready-for-agent/work-item-lifecycle/jobs-completed-window"
import { committedPullRequestsCountQuery } from "../src/committed-pr-dashboard.js"
import { createConfigQuery } from "../src/config-query.js"
import {
  completedWorkItemsHistoryQuery,
  issuesQuery,
  kanbanStatusQuery,
  configQuery as reposConfig,
  repositoryIssueCardsQuery,
} from "../src/home-page-content.js"
import { followRepositoryIssuesLive } from "../src/refresh-issues-live.js"
import { followPipelineLive } from "../src/refresh-pipeline-live.js"
import { followRepositoryWorkItemsLive } from "../src/refresh-work-items-live.js"
import { repositoriesQuery } from "../src/repositories-query.js"
import { expect, spyOn, test } from "bun:test"

test("live reads pass a 10-second deadline to fetch", async () => {
  const deadline = new AbortController()
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
  const request = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("offline"),
  )
  try {
    for (const query of [
      createConfigQuery(),
      reposConfig,
      committedPullRequestsCountQuery("2026-01-01", "2026-01-02"),
      repositoriesQuery,
      issuesQuery("a"),
      repositoryIssueCardsQuery("a"),
      completedWorkItemsHistoryQuery(1),
      kanbanStatusQuery(null),
    ]) {
      timeout.mockClear()
      request.mockClear()
      await expect(query.queryFn()).rejects.toThrow("offline")
      expect(timeout, String(query.queryKey)).toHaveBeenCalledWith(10_000)
      expect(request.mock.calls[0]?.[1]?.signal, String(query.queryKey)).toBe(
        deadline.signal,
      )
    }
  } finally {
    request.mockRestore()
    timeout.mockRestore()
  }
})

function controlledStream<Change = string>() {
  type Handlers = {
    signal: AbortSignal
    onConnected: () => void | Promise<void>
    onChange: (change: Change) => void | Promise<void>
  }
  const ready = Promise.withResolvers<Handlers>()
  const disconnect = Promise.withResolvers<void>()
  const reconnected = Promise.withResolvers<void>()
  let first = true
  return {
    ready: ready.promise,
    disconnect: disconnect.resolve,
    reconnected: reconnected.promise,
    stream: async (handlers: Handlers) => {
      if (first) {
        first = false
        ready.resolve(handlers)
        await disconnect.promise
        return
      }
      await handlers.onConnected()
      reconnected.resolve()
      await new Promise<void>((resolve) => {
        handlers.signal.addEventListener("abort", () => resolve(), {
          once: true,
        })
      })
    },
  }
}

const createClient = () =>
  new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  })

test("Issue and Work Item bursts share a follow-up for the active lists", async () => {
  const queryClient = createClient()
  const controller = new AbortController()
  const options = { queryClient, signal: controller.signal, retryDelayMs: 1 }
  const issues = controlledStream(),
    work = controlledStream()
  const followers = [
    followRepositoryIssuesLive({ ...options, stream: issues.stream }),
    followRepositoryWorkItemsLive({ ...options, stream: work.stream }),
  ]
  const slow = Promise.withResolvers<string>()
  const observers = [
    repositoryIssueCardsQuery("a").queryKey,
    ["issues", "a"],
    ["repositories"],
  ].map((queryKey) => {
    let reads = 0
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () =>
        ++reads === 1 ? slow.promise : Promise.resolve("current"),
    })
    const stop = observer.subscribe(() => {})
    return {
      stop,
      reads: () => reads,
      visible: () => observer.getCurrentResult().data,
    }
  })
  try {
    const [a, b] = await Promise.all([issues.ready, work.ready])
    for (let i = 0; i < 20; i++) {
      await a.onChange("a")
      await b.onChange("a")
    }
    for (const o of observers) expect(o.reads()).toBe(1)
    slow.resolve("before")
    await Bun.sleep(0)
    for (const o of observers) {
      expect(o.reads()).toBe(2)
      expect(o.visible()).toBe("current")
    }
    issues.disconnect()
    await issues.reconnected
    for (const o of observers) expect(o.reads()).toBe(3)
  } finally {
    controller.abort()
    issues.disconnect()
    work.disconnect()
    await Promise.all(followers)
    for (const o of observers) o.stop()
    queryClient.clear()
  }
})

test("a filtered lane reflects the server's global failure window and count", async () => {
  const client = createClient()
  const all = kanbanStatusQuery(null),
    filtered = kanbanStatusQuery("a")
  const failures = Array.from({ length: 16 }, (_, i) => ({
    id: String(i),
    repositoryId: i === 0 || i === 4 ? "a" : "b",
    state: "failed" as const,
    createdAt: new Date(i),
    stateReadyAt: new Date(i),
  }))
  const fetchSpy = spyOn(globalThis, "fetch")
  try {
    for (const size of [15, 16]) {
      // The server sends its globally newest failures, newest first.
      const workItems = failures
        .slice(0, size)
        .reverse()
        .slice(0, KANBAN_FAILED_LIMIT)
        .map((workItem) => ({ workItem }))
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          data: {
            kanbanStatus: {
              repository: null,
              revision: size,
              lanes: [
                {
                  id: "ATTENTION",
                  label: "Attention",
                  count: workItems.length,
                  workItems,
                },
              ],
            },
          },
        }),
      )
      await client.fetchQuery({ ...all, staleTime: 0 })
      const lane = new QueryObserver(client, filtered).getCurrentResult().data
        ?.lanes[0]
      expect(lane?.workItems.map((item) => item.id)).toEqual(
        size === 15 ? ["4", "0"] : ["4"],
      )
      expect(lane?.count).toBe(size === 15 ? 2 : 1)
    }
  } finally {
    fetchSpy.mockRestore()
    client.clear()
  }
})

test("a stuck board request times out, retains data and retries while visible", async () => {
  const queryClient = createClient()
  const board = kanbanStatusQuery(null)
  const controller = new AbortController()
  const stream = controlledStream<number>()
  const live = followPipelineLive({
    queryClient,
    signal: controller.signal,
    stream: stream.stream,
    retryDelayMs: 1,
  })
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const timer = spyOn(AbortSignal, "timeout").mockImplementation(() =>
    timeout(10),
  )
  const request = spyOn(globalThis, "fetch")
    .mockImplementationOnce(
      Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("timeout")),
            ),
          ),
        { preconnect: fetch.preconnect },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        data: { kanbanStatus: { repository: null, revision: 2, lanes: [] } },
      }),
    )
  const observer = new QueryObserver(queryClient, {
    ...board,
    initialData: { repositoryId: null, revision: 1, lanes: [] },
  })
  const wasServer = environmentManager.isServer()
  environmentManager.setIsServer(() => false)
  const recovered = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  const stop = observer.subscribe((result) => {
    if (result.isError) failed.resolve()
    if (
      result.isSuccess &&
      !result.isFetching &&
      request.mock.calls.length === 2
    )
      recovered.resolve()
  })
  try {
    await (await stream.ready).onChange(2)
    await failed.promise
    expect(observer.getCurrentResult().data?.lanes).toEqual([])
    await recovered.promise
    expect(observer.getCurrentResult().isSuccess).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    controller.abort()
    stream.disconnect()
    await live
    stop()
    environmentManager.setIsServer(() => wasServer)
    timer.mockRestore()
    request.mockRestore()
    queryClient.clear()
  }
})

test("a Work Item change during initial dashboard load replaces the stale count", async () => {
  const queryClient = createClient()
  const controller = new AbortController()
  const work = controlledStream()
  const live = followRepositoryWorkItemsLive({
    queryClient,
    signal: controller.signal,
    stream: work.stream,
  })
  const initial = Promise.withResolvers<number>()
  let reads = 0
  const observer = new QueryObserver(queryClient, {
    queryKey: ["committed-pull-requests-count", "start", "end"],
    queryFn: async () => (++reads === 1 ? initial.promise : 2),
  })
  const stop = observer.subscribe(() => undefined)
  try {
    const item = await work.ready
    await item.onChange("a")
    initial.resolve(1)
    await Bun.sleep(0)
    expect(reads).toBe(2)
    expect(observer.getCurrentResult().data).toBe(2)
  } finally {
    controller.abort()
    work.disconnect()
    await live
    stop()
    queryClient.clear()
  }
})
