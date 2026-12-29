import {
  QueryClient,
  QueryObserver,
  environmentManager,
  focusManager,
} from "@tanstack/react-query"
import { kanbanStatusQuery } from "../src/home-page-content.js"
import { createLiveConnection } from "../src/live-connection.js"
import type { LiveChange } from "../src/live-stream.js"
import { followRepositoryIssuesLive } from "../src/refresh-issues-live.js"
import {
  followPipelineLive,
  refreshPipeline,
} from "../src/refresh-pipeline-live.js"
import { followRepositoryMembershipLive } from "../src/refresh-repositories-live.js"
import { followRepositoryWorkItemsLive } from "../src/refresh-work-items-live.js"
import { afterEach, beforeEach, expect, test } from "bun:test"

const HOUR = 60 * 60 * 1000

type Card = {
  readonly id: string
  readonly repositoryId: string
  readonly state?: string
  readonly stateReadyAt?: string
}

/**
 * Every live follower of the window on one real live connection and query
 * cache, against a Harness that answers board reads from `server`.
 */
const openWindow = async () => {
  const server = { revision: 1, cards: [] as readonly Card[] }
  let boardReads = 0
  let repositoryReads = 0
  let held: { readonly promise: Promise<void> } | undefined
  const connections: ReadableStreamDefaultController<Uint8Array>[] = []

  const originalFetch = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(init?.body).includes("kanbanStatus")) {
        throw new Error("unexpected request")
      }
      boardReads += 1
      // The server reads its state when the request arrives.
      const { revision, cards } = server
      const response = Response.json({
        data: {
          kanbanStatus: {
            repository: null,
            revision,
            lanes: [
              {
                id: "BUILD",
                label: "Build",
                count: cards.length,
                workItems: cards.map((workItem) => ({ workItem })),
              },
            ],
          },
        },
      })
      await held?.promise
      return response
    },
    { preconnect: originalFetch.preconnect },
  )

  const live = createLiveConnection({
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => void connections.push(controller),
        }),
      ),
  })
  const send = (change: Partial<LiveChange> & Pick<LiveChange, "kind">) =>
    connections
      .at(-1)
      ?.enqueue(
        new TextEncoder().encode(
          `event: next\ndata: ${JSON.stringify({ data: { liveChanges: { repositoryId: null, pipelineRevision: null, ...change } } })}\n\n`,
        ),
      )

  const documentRef = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
  })
  const setVisible = (visible: boolean) => {
    documentRef.visibilityState = visible ? "visible" : "hidden"
    focusManager.setFocused(visible)
    documentRef.dispatchEvent(new Event("visibilitychange"))
  }

  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  })
  const repositoriesQuery = {
    queryKey: ["repositories"],
    queryFn: async () => ++repositoryReads,
  }
  const stopRepositories = new QueryObserver(
    client,
    repositoriesQuery,
  ).subscribe(() => undefined)
  const mountBoard = () => {
    const all = new QueryObserver(client, kanbanStatusQuery(null))
    const filtered = new QueryObserver(client, kanbanStatusQuery("a"))
    const stops = [all, filtered].map((o) => o.subscribe(() => undefined))
    const ids = (observer: typeof all) =>
      observer
        .getCurrentResult()
        .data?.lanes.flatMap((lane) => lane.workItems.map(({ id }) => id))
    return {
      cards: () => ({ all: ids(all), filtered: ids(filtered) }),
      unmount: () => {
        for (const stop of stops) stop()
      },
    }
  }

  /** Wait for every read the window starts, or for a held one to arrive. */
  const settle = async () => {
    do {
      // Longer than the GraphQL client waits to batch requests.
      await Bun.sleep(60)
    } while (held === undefined && client.isFetching() > 0)
  }

  const controller = new AbortController()
  const options = {
    queryClient: client,
    signal: controller.signal,
    documentRef,
    retryDelayMs: 1,
  }
  const board = mountBoard()
  const followers = [
    followRepositoryMembershipLive({
      ...options,
      repositoriesQuery,
      stream: live.streamRepositoryChanges,
    }),
    followRepositoryIssuesLive({
      ...options,
      stream: live.streamIssuesChanged,
    }),
    followRepositoryWorkItemsLive({
      ...options,
      stream: live.streamWorkItemsChanged,
    }),
    followPipelineLive({ ...options, stream: live.streamPipelineChanges }),
  ]
  await settle()

  const reads = { board: boardReads, repositories: repositoryReads }
  return {
    server,
    client,
    board,
    mountBoard,
    send,
    setVisible,
    connections,
    settle,
    /** What the Harness sends when a Work Item changes. */
    change: (cards: readonly Card[], { announce = true } = {}) => {
      server.revision += 1
      server.cards = cards
      if (!announce) return
      send({ kind: "WORK_ITEMS", repositoryId: "a" })
      send({ kind: "PIPELINE", pipelineRevision: server.revision })
    },
    /** What the Harness sends for a successful poll that found no changes. */
    unchangedPoll: () => {
      send({ kind: "ISSUES", repositoryId: "a" })
      send({ kind: "REPOSITORIES" })
      send({ kind: "REPOSITORIES" })
    },
    hold: () => {
      const hold = Promise.withResolvers<void>()
      held = hold
      return () => {
        if (held === hold) held = undefined
        hold.resolve()
      }
    },
    /** Reads since the window opened, or since the last call. */
    boardReads: () => {
      const count = boardReads - reads.board
      reads.board = boardReads
      return count
    },
    repositoryReads: () => repositoryReads - reads.repositories,
    close: async () => {
      controller.abort()
      await Promise.all(followers)
      board.unmount()
      stopRepositories()
      client.clear()
      globalThis.fetch = originalFetch
    },
  }
}

const one: Card = { id: "one", repositoryId: "a" }
const two: Card = { id: "two", repositoryId: "b" }

const wasServer = environmentManager.isServer()
let page: Awaited<ReturnType<typeof openWindow>>
beforeEach(async () => {
  // Without a DOM, TanStack disables its timers.
  environmentManager.setIsServer(() => false)
  page = await openWindow()
})
afterEach(async () => {
  await page.close()
  focusManager.setFocused(undefined)
  environmentManager.setIsServer(() => wasServer)
})

test("unchanged polls refresh Repos and never read the board", async () => {
  for (let poll = 0; poll < 5; poll++) {
    page.unchangedPoll()
    await page.settle()
  }
  expect(page.boardReads()).toBe(0)
  expect(page.repositoryReads()).toBeGreaterThanOrEqual(5)
})

test("one change with paired notifications reads the board once", async () => {
  page.change([one, two])
  page.unchangedPoll()
  // A second report of a change that the first read already includes.
  page.send({ kind: "PIPELINE", pipelineRevision: page.server.revision })
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards()).toEqual({ all: ["one", "two"], filtered: ["one"] })

  // Reported after the read that includes it.
  page.send({ kind: "PIPELINE", pipelineRevision: page.server.revision })
  await page.settle()
  expect(page.boardReads()).toBe(0)
})

test("a slow read is kept, and repeats only for a newer change", async () => {
  let release = page.hold()
  page.change([one])
  await page.settle()
  for (let i = 0; i < 5; i++) {
    page.send({ kind: "PIPELINE", pipelineRevision: page.server.revision })
  }
  await page.settle()
  release()
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards()).toEqual({ all: ["one"], filtered: ["one"] })

  release = page.hold()
  page.change([one, two])
  await page.settle()
  page.change([two])
  page.change([])
  await page.settle()
  expect(page.boardReads()).toBe(1)
  const releaseFollowUp = page.hold()
  release()
  await page.settle()
  // The response in progress is shown while the follow-up is still running.
  expect(page.board.cards()).toEqual({ all: ["one", "two"], filtered: ["one"] })
  releaseFollowUp()
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards()).toEqual({ all: [], filtered: [] })
})

test("an action during a read gets a follow-up without a live event", async () => {
  const release = page.hold()
  page.change([one])
  await page.settle()
  page.change([one, two], { announce: false })
  void refreshPipeline(page.client)
  void refreshPipeline(page.client)
  release()
  await page.settle()
  expect(page.boardReads()).toBe(2)
  expect(page.board.cards().all).toEqual(["one", "two"])
})

test("a hidden tab does not read the board until it is visible again", async () => {
  // A change that arrives during a read must not follow it up when hidden.
  const release = page.hold()
  page.change([one])
  await page.settle()
  page.setVisible(false)
  page.change([one, two])
  release()
  await page.settle()
  page.change([two])
  await page.settle()
  expect(page.boardReads()).toBe(1)

  page.setVisible(true)
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards()).toEqual({ all: ["two"], filtered: [] })
})

test("an unmounted board is read once on return", async () => {
  page.board.unmount()
  page.change([one])
  await page.settle()
  page.change([one, two])
  await page.settle()
  expect(page.boardReads()).toBe(0)

  const board = page.mountBoard()
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(board.cards()).toEqual({ all: ["one", "two"], filtered: ["one"] })
  board.unmount()
  expect(page.connections).toHaveLength(1)
})

test("a reconnect catches up on missed changes with one read", async () => {
  page.change([one, two], { announce: false })
  page.connections[0]?.close()
  await page.settle()
  expect(page.connections).toHaveLength(2)
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards()).toEqual({ all: ["one", "two"], filtered: ["one"] })
})

test("a finished card leaves after 24 hours without a live change", async () => {
  const merged = (id: string, age: number): Card => ({
    id,
    repositoryId: "a",
    state: "COMPLETE",
    stateReadyAt: new Date(Date.now() - age).toISOString(),
  })
  const recent = merged("recent", HOUR)
  page.change([merged("old", 24 * HOUR - 300), recent])
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards().all).toEqual(["old", "recent"])

  page.change([recent], { announce: false })
  await Bun.sleep(400)
  // Both observers share the read, and the next one is 23 hours away.
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards()).toEqual({ all: ["recent"], filtered: ["recent"] })
})

test("an expiry in a hidden tab waits until it is visible", async () => {
  const old: Card = {
    ...one,
    state: "COMPLETE",
    stateReadyAt: new Date(Date.now() - 24 * HOUR + 300).toISOString(),
  }
  page.change([old])
  await page.settle()
  page.setVisible(false)
  page.change([], { announce: false })
  await Bun.sleep(400)
  expect(page.boardReads()).toBe(1)
  page.setVisible(true)
  await page.settle()
  expect(page.boardReads()).toBe(1)
  expect(page.board.cards().all).toEqual([])
})
