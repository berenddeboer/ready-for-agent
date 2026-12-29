import { createLiveConnection } from "../src/live-connection.js"
import type { LiveChange } from "../src/live-stream.js"
import { describe, expect, test } from "bun:test"

const settle = () => Bun.sleep(5)

/** A Harness whose accepted live connections the test drives by hand. */
const fakeHarness = () => {
  const connections: {
    readonly signal: AbortSignal | null | undefined
    readonly send: (change: LiveChange) => void
    readonly end: () => void
  }[] = []
  const live = createLiveConnection({
    fetch: async (_url, init) => {
      const encoder = new TextEncoder()
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          connections.push({
            signal: init?.signal,
            send: (liveChanges) =>
              controller.enqueue(
                encoder.encode(
                  `event: next\ndata: ${JSON.stringify({ data: { liveChanges } })}\n\n`,
                ),
              ),
            end: () => controller.close(),
          })
        },
      })
      return new Response(body)
    },
  })
  return { live, connections }
}

const recorder = () => {
  const controller = new AbortController()
  const log: string[] = []
  return {
    log,
    abort: () => controller.abort(),
    input: {
      signal: controller.signal,
      onConnected: () => {
        log.push("connected")
      },
      onChange: (id: string) => {
        log.push(id)
      },
    },
  }
}

describe("Live connection", () => {
  test("followers share one request and get only their own kind", async () => {
    const { live, connections } = fakeHarness()
    const repositories = recorder()
    const issues = recorder()
    const workItems = recorder()
    const pipeline = recorder()
    const done = Promise.all([
      live.streamRepositoryChanges(repositories.input),
      live.streamIssuesChanged(issues.input),
      live.streamWorkItemsChanged(workItems.input),
      live.streamPipelineChanges({
        ...pipeline.input,
        onChange: (revision) => pipeline.input.onChange(String(revision)),
      }),
    ])
    await settle()
    expect(connections).toHaveLength(1)

    connections[0]?.send({
      kind: "REPOSITORIES",
      repositoryId: null,
      pipelineRevision: null,
    })
    connections[0]?.send({
      kind: "ISSUES",
      repositoryId: "a",
      pipelineRevision: null,
    })
    connections[0]?.send({
      kind: "WORK_ITEMS",
      repositoryId: "b",
      pipelineRevision: null,
    })
    connections[0]?.send({
      kind: "PIPELINE",
      repositoryId: null,
      pipelineRevision: 7,
    })
    connections[0]?.end()
    expect(await done).toEqual([
      "stream_ended",
      "stream_ended",
      "stream_ended",
      "stream_ended",
    ])
    expect(pipeline.log).toEqual(["connected", "7"])
    expect(repositories.log).toEqual(["connected", ""])
    expect(issues.log).toEqual(["connected", "a"])
    expect(workItems.log).toEqual(["connected", "b"])
  })

  test("closes only when the last follower leaves, then opens afresh", async () => {
    const { live, connections } = fakeHarness()
    const issues = recorder()
    const workItems = recorder()
    const first = live.streamIssuesChanged(issues.input)
    const second = live.streamWorkItemsChanged(workItems.input)
    await settle()

    issues.abort()
    await expect(first).rejects.toThrow()
    expect(connections[0]?.signal?.aborted).toBe(false)
    connections[0]?.send({
      kind: "WORK_ITEMS",
      repositoryId: "b",
      pipelineRevision: null,
    })
    await settle()
    expect(workItems.log).toEqual(["connected", "b"])

    workItems.abort()
    expect(connections[0]?.signal?.aborted).toBe(true)
    await expect(second).rejects.toThrow()

    const later = recorder()
    const third = live.streamIssuesChanged(later.input)
    await settle()
    expect(connections).toHaveLength(2)
    expect(later.log).toEqual(["connected"])
    later.abort()
    await expect(third).rejects.toThrow()
  })

  test("a failed catch-up ends one follower, which can rejoin", async () => {
    const { live, connections } = fakeHarness()
    const issues = recorder()
    const workItems = recorder()
    const healthy = live.streamIssuesChanged(issues.input)
    await expect(
      live.streamWorkItemsChanged({
        ...workItems.input,
        onConnected: async () => {
          throw new Error("refresh failed")
        },
      }),
    ).rejects.toThrow("refresh failed")

    const rejoined = live.streamWorkItemsChanged(workItems.input)
    await settle()
    connections[0]?.send({
      kind: "WORK_ITEMS",
      repositoryId: "b",
      pipelineRevision: null,
    })
    await settle()
    expect(connections).toHaveLength(1)
    expect(workItems.log).toEqual(["connected", "b"])
    connections[0]?.end()
    await Promise.all([healthy, rejoined])
  })

  test("a slow catch-up holds back only its own follower's changes", async () => {
    const { live, connections } = fakeHarness()
    const catchUp = Promise.withResolvers<void>()
    const issues = recorder()
    const workItems = recorder()
    const done = Promise.all([
      live.streamIssuesChanged({
        ...issues.input,
        onConnected: () => catchUp.promise,
      }),
      live.streamWorkItemsChanged(workItems.input),
    ])
    await settle()
    connections[0]?.send({
      kind: "ISSUES",
      repositoryId: "a",
      pipelineRevision: null,
    })
    connections[0]?.send({
      kind: "WORK_ITEMS",
      repositoryId: "b",
      pipelineRevision: null,
    })
    await settle()
    expect(issues.log).toEqual([])
    expect(workItems.log).toEqual(["connected", "b"])
    catchUp.resolve()
    await settle()
    expect(issues.log).toEqual(["a"])
    connections[0]?.end()
    await done
  })

  test("a refused connection fails every follower and is not reused", async () => {
    let requests = 0
    const live = createLiveConnection({
      fetch: async () => {
        requests += 1
        return new Response(null, { status: 503 })
      },
    })
    const follow = () =>
      Promise.allSettled([
        live.streamIssuesChanged(recorder().input),
        live.streamWorkItemsChanged(recorder().input),
      ])
    expect((await follow()).map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
    ])
    expect(requests).toBe(1)
    await follow()
    expect(requests).toBe(2)
  })
})
