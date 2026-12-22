import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { streamIssuesChanged } from "../src/issues-live.js"
import { followRepositoryIssuesLive } from "../src/refresh-issues-live.js"
import { repositoriesQuery } from "../src/repositories-query.js"
import { describe, expect, spyOn, test } from "bun:test"

describe("Repository Issue live-query coordination", () => {
  test("a stalled Repository read releases catch-up and the queued Issue event at its deadline", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const controller = new AbortController()
    const deadline = new AbortController()
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal)
    const stalled = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<AbortSignal | null | undefined>()
    const request = spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        Object.assign(
          (_url: RequestInfo | URL, init?: RequestInit) => {
            started.resolve(init?.signal)
            init?.signal?.addEventListener("abort", () =>
              stalled.reject(deadline.signal.reason),
            )
            return stalled.promise
          },
          { preconnect: fetch.preconnect },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          data: { repositories: [], repositoryCredentials: [] },
        }),
      )
    const stop = new QueryObserver(queryClient, repositoriesQuery).subscribe(
      () => {},
    )
    const changes: string[] = []
    const live = followRepositoryIssuesLive({
      queryClient,
      signal: controller.signal,
      stream: (options) =>
        streamIssuesChanged({
          ...options,
          fetch: async () =>
            new Response(
              'event: next\ndata: {"data":{"repositoryIssuesChanged":"repo-a"}}\n\n',
            ),
        }),
      onRepositoryChanged: (id) => {
        changes.push(id)
        controller.abort()
      },
    })
    try {
      expect(await started.promise).toBe(deadline.signal)
      expect(timer).toHaveBeenCalledWith(10_000)
      expect(changes).toEqual([])
      deadline.abort()
      await live
      expect(changes).toEqual(["repo-a"])
      expect(queryClient.getQueryData(repositoriesQuery.queryKey)).toEqual([])
    } finally {
      controller.abort()
      stalled.reject(new Error("test cleanup"))
      stop()
      await live
      queryClient.clear()
      timer.mockRestore()
      request.mockRestore()
    }
  })

  test("an invalidation refetches only the affected Repository Issues and metadata", async () => {
    const repositoryId = "repo-01JSELECTED000000000000000"
    const otherRepositoryId = "repo-01JOTHER0000000000000000"
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })

    let repositoriesFetches = 0
    let selectedIssuesFetches = 0
    let otherIssuesFetches = 0
    let selectedWorkItemsFetches = 0
    let otherWorkItemsFetches = 0
    const changedRepositoryIds: string[] = []
    let issuesReconciledAt: string | null = null
    let selectedIssues = [
      {
        id: "issue-before",
        title: "Before refresh",
      },
    ]

    const queries = {
      repositories: {
        queryKey: ["repositories"] as const,
        queryFn: async () => {
          repositoriesFetches += 1
          return [
            {
              id: repositoryId,
              issuesReconciledAt,
            },
          ]
        },
      },
      issues: (id: string) => ({
        queryKey: ["issues", id] as const,
        queryFn: async () => {
          if (id === repositoryId) {
            selectedIssuesFetches += 1
            return selectedIssues
          }
          otherIssuesFetches += 1
          return []
        },
      }),
      workItems: (id: string) => ({
        queryKey: ["work-items", id] as const,
        queryFn: async () => {
          if (id === repositoryId) {
            selectedWorkItemsFetches += 1
            return []
          }
          otherWorkItemsFetches += 1
          return []
        },
      }),
    }

    new QueryObserver(queryClient, queries.repositories).subscribe(
      () => undefined,
    )
    for (const id of [repositoryId, otherRepositoryId]) {
      new QueryObserver(queryClient, queries.issues(id)).subscribe(
        () => undefined,
      )
      new QueryObserver(queryClient, queries.workItems(id)).subscribe(
        () => undefined,
      )
    }
    let releaseInvalidation: (() => void) | undefined
    const invalidation = new Promise<void>((resolve) => {
      releaseInvalidation = resolve
    })
    let onChange: ((repositoryId: string) => void | Promise<void>) | undefined
    let connected: (() => void) | undefined
    const connectedPromise = new Promise<void>((resolve) => {
      connected = resolve
    })

    const controller = new AbortController()
    const live = followRepositoryIssuesLive({
      onRepositoryChanged: (changedRepositoryId) => {
        changedRepositoryIds.push(changedRepositoryId)
      },
      queryClient,
      signal: controller.signal,
      retryDelayMs: 10,
      stream: async ({ onConnected, onChange: handleChange, signal }) => {
        onChange = handleChange
        await onConnected()
        connected?.()
        await invalidation
        if (signal.aborted) return
        await handleChange(repositoryId)
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    })

    await connectedPromise

    issuesReconciledAt = "2026-07-14T12:00:00.000Z"
    selectedIssues = [
      {
        id: "issue-after",
        title: "After refresh",
      },
    ]
    const fetchesBeforeInvalidation = {
      repositories: repositoriesFetches,
      otherIssuesFetches,
      otherWorkItemsFetches,
      selectedIssues: selectedIssuesFetches,
      selectedWorkItems: selectedWorkItemsFetches,
    }
    releaseInvalidation?.()

    await Bun.sleep(20)

    const repositories = queryClient.getQueryData(queries.repositories.queryKey)
    const issues = queryClient.getQueryData(
      queries.issues(repositoryId).queryKey,
    )

    expect(repositories).toEqual([
      {
        id: repositoryId,
        issuesReconciledAt: "2026-07-14T12:00:00.000Z",
      },
    ])
    expect(issues).toEqual([
      {
        id: "issue-after",
        title: "After refresh",
      },
    ])
    expect(repositoriesFetches).toBeGreaterThan(
      fetchesBeforeInvalidation.repositories,
    )
    expect(selectedIssuesFetches).toBeGreaterThan(
      fetchesBeforeInvalidation.selectedIssues,
    )
    expect(selectedWorkItemsFetches).toBeGreaterThan(
      fetchesBeforeInvalidation.selectedWorkItems,
    )
    expect(changedRepositoryIds).toEqual([repositoryId])
    // Initial connection refetches both displayed Repositories, but the
    // selected invalidation does not refetch the other Repository again.
    expect(otherIssuesFetches).toBe(
      fetchesBeforeInvalidation.otherIssuesFetches,
    )
    expect(otherWorkItemsFetches).toBe(
      fetchesBeforeInvalidation.otherWorkItemsFetches,
    )
    const selectedFetchesBeforeOtherInvalidation = selectedIssuesFetches
    const selectedWorkItemsBeforeOtherInvalidation = selectedWorkItemsFetches
    const otherFetchesBeforeOtherInvalidation = otherIssuesFetches
    const otherWorkItemsBeforeOtherInvalidation = otherWorkItemsFetches
    await onChange?.(otherRepositoryId)
    expect(selectedIssuesFetches).toBe(selectedFetchesBeforeOtherInvalidation)
    expect(selectedWorkItemsFetches).toBe(
      selectedWorkItemsBeforeOtherInvalidation,
    )
    expect(otherIssuesFetches).toBeGreaterThan(
      otherFetchesBeforeOtherInvalidation,
    )
    expect(otherWorkItemsFetches).toBeGreaterThan(
      otherWorkItemsBeforeOtherInvalidation,
    )
    expect(onChange).toBeDefined()

    controller.abort()
    await live
  })

  test("tab visibility refetch is a fallback for missed invalidations", async () => {
    const repositoryId = "repo-01JSELECTED000000000000000"
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    let repositoriesFetches = 0
    let issuesFetches = 0
    new QueryObserver(queryClient, {
      queryKey: ["repositories"],
      queryFn: async () => {
        repositoriesFetches += 1
        return [{ id: repositoryId, issuesReconciledAt: "t1" }]
      },
    }).subscribe(() => undefined)
    new QueryObserver(queryClient, {
      queryKey: ["issues", repositoryId],
      queryFn: async () => {
        issuesFetches += 1
        return []
      },
    }).subscribe(() => undefined)
    let visibilityState: DocumentVisibilityState = "hidden"
    const listeners = new Map<string, Set<EventListener>>()

    const documentRef = {
      get visibilityState() {
        return visibilityState
      },
      addEventListener(type: string, listener: EventListener) {
        const set = listeners.get(type) ?? new Set()
        set.add(listener)
        listeners.set(type, set)
      },
      removeEventListener(type: string, listener: EventListener) {
        listeners.get(type)?.delete(listener)
      },
    }

    const controller = new AbortController()
    const live = followRepositoryIssuesLive({
      queryClient,
      signal: controller.signal,
      documentRef,
      stream: async ({ onConnected, signal }) => {
        await onConnected()
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    })

    await Bun.sleep(10)
    const repositoriesAfterConnect = repositoriesFetches
    const issuesAfterConnect = issuesFetches
    expect(repositoriesAfterConnect).toBeGreaterThan(0)
    expect(issuesAfterConnect).toBeGreaterThan(0)

    visibilityState = "visible"
    for (const listener of listeners.get("visibilitychange") ?? []) {
      listener(new Event("visibilitychange"))
    }
    await Bun.sleep(10)

    expect(repositoriesFetches).toBeGreaterThan(repositoriesAfterConnect)
    expect(issuesFetches).toBeGreaterThan(issuesAfterConnect)

    controller.abort()
    await live
    expect(listeners.get("visibilitychange")?.size ?? 0).toBe(0)
  })
})
