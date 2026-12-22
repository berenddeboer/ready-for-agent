import { Clock, Effect } from "effect"
import {
  AgentBackendConfigError,
  type AgentBackendError,
} from "@ready-for-agent/agent-backend"
import { buildSessionInterruptApiArgs } from "./build-args.js"
import { type StopCapture, jsonRecord } from "./implement-stop-target.js"

/**
 * How long the whole tree must stay idle before a stop counts. OpenCode
 * reports a cancelled subagent to its parent as a new turn, so there is a gap
 * where neither is running yet. On 2.6.6 that gap is about 35ms.
 */
const SETTLE_MS = 1_000
const LOOKUP_CONCURRENCY = 5

/** One server's running sessions, whichever client reads them. */
export interface SessionTreeApi {
  readonly active: Effect.Effect<ReadonlyArray<string>, AgentBackendError>
  readonly parentOf: (
    sessionId: string,
  ) => Effect.Effect<string | undefined, AgentBackendError>
  readonly interrupt: (
    sessionId: string,
  ) => Effect.Effect<unknown, AgentBackendError>
}

const unreadable = (what: string) =>
  new AgentBackendConfigError({ message: `OpenCode did not report ${what}.` })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const cliSessionTree = (capture: StopCapture): SessionTreeApi => ({
  active: capture(["api", "get", "/api/session/active"]).pipe(
    Effect.flatMap(({ stdout }) => {
      const data = jsonRecord(stdout)?.data
      return isRecord(data)
        ? Effect.succeed(Object.keys(data))
        : Effect.fail(unreadable("its running sessions"))
    }),
  ),
  parentOf: (sessionId) =>
    capture([
      "api",
      "get",
      `/api/session/${encodeURIComponent(sessionId)}`,
    ]).pipe(
      Effect.flatMap(({ stdout }) => {
        const data = jsonRecord(stdout)?.data
        if (!isRecord(data) || data.id !== sessionId)
          return Effect.fail(unreadable(`session ${sessionId}`))
        return Effect.succeed(
          typeof data.parentID === "string" ? data.parentID : undefined,
        )
      }),
    ),
  interrupt: (sessionId) => capture(buildSessionInterruptApiArgs(sessionId)),
})

/**
 * Running sessions that are `rootId` or descend from it. Walking up from the
 * few running sessions finds subagents below an idle parent too, and never
 * selects an unrelated session. A failed lookup fails the read: an
 * unattributed running session cannot count as idle.
 */
export const runningInTree = (
  api: SessionTreeApi,
  rootId: string,
  parents = new Map<string, string | undefined>(),
): Effect.Effect<ReadonlyArray<string>, AgentBackendError> => {
  const inTree = (sessionId: string) =>
    Effect.gen(function* () {
      let current: string | undefined = sessionId
      while (current !== undefined && current !== rootId) {
        if (!parents.has(current))
          parents.set(current, yield* api.parentOf(current))
        current = parents.get(current)
      }
      return current === rootId
    })
  return Effect.gen(function* () {
    const active = yield* api.active
    const matches = yield* Effect.forEach(active, inTree, {
      concurrency: LOOKUP_CONCURRENCY,
    })
    return active.filter((_, index) => matches[index])
  })
}

/**
 * Interrupt the session and its subagents until OpenCode reports all of them
 * idle, including a parent woken by a subagent's cancellation. Runs until that
 * holds: the caller owns the deadline, and must first know that the running
 * turn is the harness's own.
 */
export const stopSessionTree = (
  api: SessionTreeApi,
  rootId: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const parents = new Map<string, string | undefined>()
    let idleSince: number | undefined
    for (;;) {
      const running = yield* runningInTree(api, rootId, parents).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      const now = yield* Clock.currentTimeMillis
      if (running?.length === 0) {
        idleSince ??= now
        if (now - idleSince >= SETTLE_MS) return
      } else {
        idleSince = undefined
        yield* Effect.forEach(
          running ?? [],
          // The next read decides whether an interrupt worked.
          (sessionId) => Effect.ignore(api.interrupt(sessionId)),
          { concurrency: LOOKUP_CONCURRENCY, discard: true },
        )
      }
      yield* Effect.sleep("100 millis")
    }
  })

/** A single read. It never interrupts, so Retry can use it safely. */
export const verifySessionTreeIdle = (
  api: SessionTreeApi,
  sessionId: string,
): Effect.Effect<void, AgentBackendError> =>
  runningInTree(api, sessionId).pipe(
    Effect.flatMap((running) =>
      running.length === 0
        ? Effect.void
        : Effect.fail(
            new AgentBackendConfigError({
              message: running.includes(sessionId)
                ? `OpenCode did not confirm that session ${sessionId} is idle.`
                : `OpenCode did not confirm that session ${sessionId} is idle: ${running.length} of its subagent sessions are still running.`,
            }),
          ),
    ),
  )
