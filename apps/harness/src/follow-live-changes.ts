import type { LiveChangeStream } from "./live-connection.js"

export type VisibilitySource = Pick<
  Document,
  "visibilityState" | "addEventListener" | "removeEventListener"
>

/**
 * Handles one kind of live change until aborted. `catchUp` covers changes that
 * may have been missed: it runs on every (re)connect and when the tab becomes
 * visible.
 */
export const followLiveChanges = async <Change>({
  stream,
  onChange,
  catchUp,
  signal,
  documentRef = typeof document === "undefined" ? undefined : document,
  retryDelayMs = 1_000,
}: {
  stream: (...input: Parameters<LiveChangeStream<Change>>) => Promise<unknown>
  onChange: (change: Change) => Promise<void>
  catchUp: () => Promise<void>
  signal: AbortSignal
  documentRef?: VisibilitySource
  retryDelayMs?: number
}): Promise<void> => {
  const catchUpWhenVisible = () => {
    if (documentRef?.visibilityState === "visible") {
      void catchUp().catch(() => undefined)
    }
  }

  documentRef?.addEventListener("visibilitychange", catchUpWhenVisible)

  try {
    while (!signal.aborted) {
      const attempt = new AbortController()
      const onAbort = () => attempt.abort()
      signal.addEventListener("abort", onAbort, { once: true })
      try {
        await stream({
          signal: attempt.signal,
          onConnected: catchUp,
          onChange: (change) => {
            void onChange(change)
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
    documentRef?.removeEventListener("visibilitychange", catchUpWhenVisible)
  }
}
