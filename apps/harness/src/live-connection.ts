import {
  type LiveChange,
  type RepositoryLiveFetch,
  type RepositoryLiveStreamEnd,
  streamLiveChanges,
} from "./live-stream.js"

type Activity = { readonly kind: "chunk" | "comment" | "next" }

type Subscriber = {
  readonly kind: LiveChange["kind"]
  readonly changes: ReadableStreamDefaultController<LiveChange>
  readonly onActivity: ((info: Activity) => void) | undefined
}

type Connection = {
  readonly controller: AbortController
  readonly subscribers: Set<Subscriber>
  /** Settles when the Harness accepts, or fails to accept, the connection. */
  readonly ready: Promise<void>
  readonly ended: Promise<RepositoryLiveStreamEnd>
}

/**
 * Follows one kind of change. `onChange` gets the Repository's id, or an empty
 * string when the change is to the Repositories as a whole. For the Pipeline it
 * gets the new revision.
 */
export type LiveChangeStream<Change = string> = (input: {
  signal: AbortSignal
  onConnected: () => void | Promise<void>
  onChange: (change: Change) => void | Promise<void>
  onActivity?: (info: Activity) => void
}) => Promise<RepositoryLiveStreamEnd>

/**
 * Shares one HTTP connection between everything in a window that follows live
 * changes. Browsers allow about six HTTP/1.1 connections per server for all
 * windows together, and a live connection occupies one for good (BER-167).
 *
 * The connection opens for the first subscriber and closes with the last.
 * Each subscriber catches up and handles its changes in order and at its own
 * pace. A failed catch-up ends only that subscriber's stream: it can rejoin the
 * connection, which stays open for the others.
 */
export const createLiveConnection = ({
  fetch,
  staleAfterMs,
}: {
  fetch?: RepositoryLiveFetch
  staleAfterMs?: number
} = {}) => {
  let current: Connection | undefined

  const open = (): Connection => {
    const controller = new AbortController()
    const subscribers = new Set<Subscriber>()
    const ready = Promise.withResolvers<void>()
    const forget = () => {
      if (current === connection) current = undefined
    }
    const ended = streamLiveChanges({
      signal: controller.signal,
      fetch,
      staleAfterMs,
      onConnected: ready.resolve,
      onChange: (change) => {
        for (const { kind, changes } of subscribers) {
          if (kind === change.kind) changes.enqueue(change)
        }
      },
      onActivity: (info) => {
        for (const { onActivity } of subscribers) onActivity?.(info)
      },
    }).then(
      (end) => {
        forget()
        for (const { changes } of subscribers) changes.close()
        return end
      },
      (error: unknown) => {
        forget()
        ready.reject(error)
        for (const { changes } of subscribers) changes.error(error)
        throw error
      },
    )
    // Subscribers observe these; one that already left must not leave a
    // rejection unhandled.
    ready.promise.catch(() => undefined)
    ended.catch(() => undefined)
    const connection = { controller, subscribers, ready: ready.promise, ended }
    return connection
  }

  const follow =
    <Change>(
      kind: LiveChange["kind"],
      read: (change: LiveChange) => Change,
    ): LiveChangeStream<Change> =>
    async ({ signal, onConnected, onChange, onActivity }) => {
      signal.throwIfAborted()
      current ??= open()
      const connection = current
      const { subscribers } = connection
      const aborted = Promise.withResolvers<never>()

      let subscriber: Subscriber | undefined
      const changes = new ReadableStream<LiveChange>({
        start: (controller) => {
          subscriber = { kind, changes: controller, onActivity }
          subscribers.add(subscriber)
        },
      })
      const leave = () => {
        if (subscriber !== undefined) subscribers.delete(subscriber)
        if (subscribers.size > 0) return
        if (current === connection) current = undefined
        connection.controller.abort()
      }
      const onAbort = () => {
        leave()
        aborted.reject(signal.reason)
      }
      signal.addEventListener("abort", onAbort, { once: true })

      const deliver = async () => {
        await connection.ready
        await onConnected()
        const reader = changes.getReader()
        while (!signal.aborted) {
          const { done, value } = await reader.read()
          if (done || signal.aborted) break
          await onChange(read(value))
        }
        return connection.ended
      }
      try {
        return await Promise.race([deliver(), aborted.promise])
      } finally {
        signal.removeEventListener("abort", onAbort)
        leave()
      }
    }

  const repository = ({ repositoryId }: LiveChange) => repositoryId ?? ""
  return {
    streamRepositoryChanges: follow("REPOSITORIES", repository),
    streamIssuesChanged: follow("ISSUES", repository),
    streamWorkItemsChanged: follow("WORK_ITEMS", repository),
    streamPipelineChanges: follow(
      "PIPELINE",
      ({ pipelineRevision }) => pipelineRevision ?? undefined,
    ),
  }
}

/** The window's own connection. */
export const {
  streamRepositoryChanges,
  streamIssuesChanged,
  streamWorkItemsChanged,
  streamPipelineChanges,
} = createLiveConnection()
