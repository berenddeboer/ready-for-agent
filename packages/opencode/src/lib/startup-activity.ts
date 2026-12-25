import { Clock, Duration, Effect } from "effect"
import {
  type ConnectOpencodeV2Result,
  type OpencodeExplicitServer,
  connectOpencodeV2,
} from "./opencode-v2-client.js"
import {
  type OpencodeV2Reader,
  probeStartupActivity,
} from "./opencode-v2-read.js"

/** Fast enough to disarm within a short startup window (default 90s; tests use ~200ms). */
const DEFAULT_POLL_INTERVAL = Duration.millis(100)
const STARTUP_PROBE_TIMEOUT_MS = 800
const STARTUP_READER_RETRY_MS = 2_000

export type OpencodeStartupProbe = (input: {
  readonly sessionId: string
  readonly startedAfterMs: number
  /** Effect Clock time (epoch ms) of this poll. */
  readonly now: number
}) => boolean | Promise<boolean>

/**
 * True when the V2 API shows a child session or a parent task/subtask created
 * at or after `startedAfterMs`. Probe errors are not activity.
 */
export const hasOpencodeTaskSubagentActivity = async (input: {
  readonly reader: OpencodeV2Reader
  readonly sessionId: string
  readonly startedAfterMs: number
}): Promise<boolean> => {
  try {
    return await probeStartupActivity(
      input.reader,
      input.sessionId,
      input.startedAfterMs,
    )
  } catch {
    return false
  }
}

export type ObserveOpencodeStartupActivityInput = {
  readonly sessionId: string
  /** Only count activity at or after this epoch ms (just before CLI spawn). */
  readonly startedAfterMs: number
  readonly pollInterval?: Duration.Input
  readonly probe: OpencodeStartupProbe
}

/**
 * Succeeds when OpenCode shows the turn has begun for `sessionId`. Polls until
 * then; never fails (callers ignore probe errors). Interrupted when the
 * runCliTurn scope ends.
 */
export const observeOpencodeStartupActivity = (
  input: ObserveOpencodeStartupActivityInput,
): Effect.Effect<void> => {
  const pollInterval = input.pollInterval ?? DEFAULT_POLL_INTERVAL
  return Effect.gen(function* () {
    for (;;) {
      const now = yield* Clock.currentTimeMillis
      const active = yield* Effect.promise(() =>
        Promise.resolve(
          input.probe({
            sessionId: input.sessionId,
            startedAfterMs: input.startedAfterMs,
            now,
          }),
        ),
      ).pipe(Effect.orElseSucceed(() => false))
      if (active) {
        return
      }
      yield* Effect.sleep(pollInterval)
    }
  })
}

export const makeOpencodeStartupProbe = (input: {
  readonly server?: OpencodeExplicitServer
  readonly resolveReader: (now: number) => Promise<OpencodeV2Reader | null>
}): OpencodeStartupProbe => {
  return async ({ sessionId, startedAfterMs, now }) => {
    const reader = await input.resolveReader(now)
    if (reader === null) {
      return false
    }
    return hasOpencodeTaskSubagentActivity({
      reader,
      sessionId,
      startedAfterMs,
    })
  }
}

/**
 * Cache a discovered reader so startup polls do not rediscover on every tick.
 * Misses retry with backoff so a service that is still starting can disarm the
 * window later, without hammering discovery.
 */
export const makeStartupReaderResolver = (
  connect: () => Promise<OpencodeV2Reader | null>,
): ((now: number) => Promise<OpencodeV2Reader | null>) => {
  let cached: OpencodeV2Reader | undefined
  let lastAttemptMs: number | undefined
  return async (now) => {
    if (cached !== undefined) return cached
    if (
      lastAttemptMs !== undefined &&
      now - lastAttemptMs < STARTUP_READER_RETRY_MS
    ) {
      return null
    }
    lastAttemptMs = now
    const reader = await connect()
    if (reader !== null) cached = reader
    return reader
  }
}

export const connectStartupReader = async (input: {
  readonly server?: OpencodeExplicitServer
}): Promise<OpencodeV2Reader | null> => {
  let connected: ConnectOpencodeV2Result
  try {
    connected = await connectOpencodeV2({
      ...(input.server === undefined ? {} : { server: input.server }),
      requestTimeoutMs: STARTUP_PROBE_TIMEOUT_MS,
    })
  } catch {
    return null
  }
  return connected.kind === "ready" ? connected.reader : null
}
