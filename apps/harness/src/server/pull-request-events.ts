import { Clock, Duration, Effect, Fiber, Layer, Queue } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import { DbService } from "@ready-for-agent/db-service"
import {
  GITHUB_HOST,
  type PullRequestEventListenerError,
  type PullRequestEventProblem,
  type PullRequestEventSignal,
  listenToPullRequestEvents,
} from "@ready-for-agent/github-service"
import { QueueService } from "@ready-for-agent/queue-service"
import {
  PullRequestEvents,
  expeditePullRequestRead,
  pullRequestWait,
} from "@ready-for-agent/work-item-lifecycle"
import { GitHubOperationCoordinator } from "./github-operation-coordinator.js"

/** Each listener is a `gh` process and a place in the account's limit. */
const MAX_LISTENERS = 10
/** Related events arrive together, such as the check suites of one push. */
const DEBOUNCE = Duration.seconds(2)
const MIN_READ_SPACING_MS = 15_000
/** The normal cadence, which a broken event stream must never exceed. */
const NORMAL_READ_INTERVAL_MS = 30_000
/** GitHub can still return the old state just after it sends an event. */
const EVENT_SETTLE_MS = 20_000
const READ_IN_PROGRESS_RETRY = Duration.seconds(1)
const MAINTENANCE_INTERVAL_MS = 30_000
/** A maintenance round this late means that the computer was asleep. */
const SLEEP_GAP_MS = 2 * MAINTENANCE_INTERVAL_MS
const FIRST_RETRY_MS = 60_000
const MAX_RETRY_MS = 60 * 60_000
/** Listening for this long counts as working, so failures start over. */
const WORKING_AFTER_MS = 5 * 60_000

/** Problems of the account or `gh` itself, which every listener would hit. */
const sharedPauseMs = (problem: PullRequestEventProblem): number => {
  switch (problem) {
    case "cli_unsupported":
    case "preview_disabled":
      return 6 * 60 * 60_000
    case "subscription_limit":
    case "authentication":
      return 15 * 60_000
    case "stopped":
      return 0
  }
}

/**
 * The earliest time for another read, given the last one. A read that is still
 * to come covers this request too, so requests cannot push each other back.
 */
const nextReadAt = (
  last: number | null,
  now: number,
  spacingMs: number,
): number => {
  if (last === null) return now
  return last > now ? last : Math.max(now, last + spacingMs)
}

type Listen = (
  pullRequestUrl: string,
  onSignal: (signal: PullRequestEventSignal) => Effect.Effect<void>,
) => Effect.Effect<
  void,
  PullRequestEventListenerError,
  ChildProcessSpawner.ChildProcessSpawner
>

interface Listener {
  readonly url: string
  readonly workItemIds: Set<string>
  /** One pending request to read, however many signals asked for it. */
  readonly wake: Queue.Queue<void>
  readAt: number | null
  attachedAt: number | null
  lastEventAt: number | null
  lastReconcileAt: number | null
  failures: number
  connection: Fiber.Fiber<void> | null
  reads: Fiber.Fiber<void> | null
}

/**
 * Listen to the github.com pull requests that Work Items wait for, and bring
 * their next read forward when something changes (ADR 0091). Reads, and every
 * decision, stay with Watch PR Status Checks and the GitHub coordinator.
 */
export const pullRequestEventsLayer = (options: {
  readonly workspaceRoot: string
  readonly listen?: Listen
  /** Tests replace this to simulate a computer that was asleep. */
  readonly wallClock?: Effect.Effect<number>
}): Layer.Layer<
  never,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | DbService
  | GitHubOperationCoordinator
  | QueueService
  | SqlClient.SqlClient
> =>
  Layer.effect(
    PullRequestEvents,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const db = yield* DbService
      const coordinator = yield* GitHubOperationCoordinator
      const queue = yield* QueueService
      const sql = yield* SqlClient.SqlClient
      const scope = yield* Effect.scope
      const wallClock = options.wallClock ?? Clock.currentTimeMillis
      const listen: Listen =
        options.listen ??
        ((url, onSignal) =>
          listenToPullRequestEvents(url, onSignal, {
            cwd: options.workspaceRoot,
          }))
      const listeners = new Map<string, Listener>()
      let sharedPauseUntil = 0

      /** Ask for a read at most `withinMs` from now. */
      const requestRead = (listener: Listener, withinMs: number) =>
        Effect.gen(function* () {
          const at = (yield* Clock.currentTimeMillis) + withinMs
          listener.readAt = Math.min(listener.readAt ?? at, at)
          yield* Queue.offer(listener.wake, undefined)
        })

      const onSignal = (listener: Listener, signal: PullRequestEventSignal) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          switch (signal) {
            case "attached": {
              listener.attachedAt = now
              // Changes made before this point are not delivered, so read the
              // current state. A stream that keeps breaking stays within the
              // normal cadence.
              const at = nextReadAt(
                listener.lastReconcileAt,
                now,
                NORMAL_READ_INTERVAL_MS,
              )
              listener.lastReconcileAt = at
              return yield* requestRead(listener, at - now)
            }
            case "detached":
              listener.attachedAt = null
              return yield* requestRead(listener, NORMAL_READ_INTERVAL_MS)
            case "event":
              listener.lastEventAt = now
              return yield* requestRead(listener, 0)
          }
        })

      const expedite = (workItemId: string, withinMs: number) =>
        expeditePullRequestRead(workItemId, Duration.millis(withinMs)).pipe(
          Effect.provideService(QueueService, queue),
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.catch((error) =>
            Effect.logWarning(
              "Could not bring a pull request check forward; it stays scheduled",
              { workItemId, error },
            ).pipe(Effect.as("not_waiting" as const)),
          ),
        )

      /** Turn requests into at most one early read per spacing interval. */
      const runReads = (listener: Listener) =>
        Effect.gen(function* () {
          let lastReadAt: number | null = null
          while (true) {
            yield* Queue.take(listener.wake)
            yield* Effect.sleep(DEBOUNCE)
            const requested = listener.readAt
            listener.readAt = null
            if (requested === null) continue
            const now = yield* Clock.currentTimeMillis
            const at = Math.max(
              requested,
              nextReadAt(lastReadAt, now, MIN_READ_SPACING_MS),
            )
            const waits = yield* Effect.forEach(
              [...listener.workItemIds],
              (workItemId) => expedite(workItemId, at - now),
            )
            // A read due later, as after a disconnect, must not hold back one
            // for an event that arrives before it.
            if (requested <= now && waits.includes("queued")) lastReadAt = at
            // That read may have started before the change, so ask again when
            // it has queued the next one. Keep the time that was asked for.
            if (waits.includes("reading")) {
              yield* Effect.sleep(READ_IN_PROGRESS_RETRY)
              const remaining = requested - (yield* Clock.currentTimeMillis)
              yield* requestRead(listener, Math.max(0, remaining))
            }
          }
        })

      const runConnection = (listener: Listener) =>
        Effect.gen(function* () {
          while (true) {
            const before = yield* Clock.currentTimeMillis
            const allowedAt = Math.max(
              sharedPauseUntil,
              coordinator.throttleStatus()?.retryAt ?? 0,
            )
            if (allowedAt > before) {
              yield* Effect.sleep(Duration.millis(allowedAt - before))
              continue
            }
            let attachedSince: number | null = null
            const result = yield* Effect.result(
              listen(listener.url, (signal) =>
                Effect.gen(function* () {
                  if (signal === "attached") {
                    attachedSince ??= yield* Clock.currentTimeMillis
                  }
                  yield* onSignal(listener, signal)
                }),
              ).pipe(
                Effect.provideService(
                  ChildProcessSpawner.ChildProcessSpawner,
                  spawner,
                ),
              ),
            )
            if (listener.attachedAt !== null) {
              yield* onSignal(listener, "detached")
            }
            const now = yield* Clock.currentTimeMillis
            if (
              attachedSince !== null &&
              now - attachedSince >= WORKING_AFTER_MS
            ) {
              listener.failures = 0
              // The listener reached its lifetime. Replace it at once.
              if (result._tag === "Success") continue
            }
            const problem: PullRequestEventProblem =
              result._tag === "Success" ? "stopped" : result.failure.problem
            const retryMs = Math.min(
              FIRST_RETRY_MS * 2 ** listener.failures,
              MAX_RETRY_MS,
            )
            listener.failures = Math.min(listener.failures + 1, 10)
            const pauseMs = sharedPauseMs(problem)
            if (pauseMs > 0) {
              sharedPauseUntil = Math.max(sharedPauseUntil, now + pauseMs)
            }
            yield* Effect.logInfo(
              "GitHub pull request events are unavailable; checking on schedule",
              {
                pullRequestUrl: listener.url,
                problem,
                retryInSeconds: Math.max(retryMs, pauseMs) / 1000,
              },
            )
            yield* Effect.sleep(Duration.millis(retryMs))
          }
        })

      const connect = (listener: Listener) =>
        Effect.gen(function* () {
          listener.connection = yield* runConnection(listener).pipe(
            Effect.forkIn(scope),
          )
        })

      const disconnect = (listener: Listener) =>
        Effect.gen(function* () {
          const connection = listener.connection
          listener.connection = null
          if (connection !== null) yield* Fiber.interrupt(connection)
          listener.attachedAt = null
        })

      const release = (listener: Listener) =>
        Effect.gen(function* () {
          listeners.delete(listener.url)
          yield* disconnect(listener)
          if (listener.reads !== null) yield* Fiber.interrupt(listener.reads)
        })

      const isStillWaiting = (workItemId: string) =>
        pullRequestWait(workItemId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.map((wait) => wait !== "not_waiting"),
          Effect.orElseSucceed(() => true),
        )

      /** Release unneeded listeners, and start over after sleep. */
      const maintain = Effect.gen(function* () {
        let previous = yield* wallClock
        while (true) {
          yield* Effect.sleep(Duration.millis(MAINTENANCE_INTERVAL_MS))
          const now = yield* wallClock
          const slept = now - previous >= SLEEP_GAP_MS
          previous = now
          for (const listener of [...listeners.values()]) {
            for (const workItemId of [...listener.workItemIds]) {
              if (!(yield* isStillWaiting(workItemId))) {
                listener.workItemIds.delete(workItemId)
              }
            }
            if (listener.workItemIds.size === 0) {
              yield* release(listener)
            } else if (slept && listener.attachedAt !== null) {
              // The stream may be dead without either side having noticed.
              yield* disconnect(listener)
              yield* requestRead(listener, 0)
              yield* connect(listener)
            }
          }
        }
      })
      yield* maintain.pipe(Effect.forkIn(scope))

      const listenerOf = (workItemId: string) =>
        [...listeners.values()].find((listener) =>
          listener.workItemIds.has(workItemId),
        )

      return {
        beforeRead: Effect.fn("PullRequestEvents.beforeRead")(
          function* ({ workItemId, repositoryId, pullRequestNumber }) {
            const current = listenerOf(workItemId)
            if (current?.url.endsWith(`/pull/${pullRequestNumber}`)) return
            const repository = (yield* db.listRepositories.pipe(
              Effect.orElseSucceed(() => []),
            )).find(({ id }) => id === repositoryId)
            if (
              repository === undefined ||
              repository.forge !== "github" ||
              repository.forgeHost.toLowerCase() !== GITHUB_HOST
            ) {
              return
            }
            current?.workItemIds.delete(workItemId)
            const url = `https://${GITHUB_HOST}/${repository.projectPath}/pull/${pullRequestNumber}`
            const wake = yield* Queue.sliding<void>(1)
            // Nothing below waits before the listener is registered, so
            // concurrent Work Items cannot start two.
            const shared = listeners.get(url)
            if (shared !== undefined) {
              shared.workItemIds.add(workItemId)
              return
            }
            if (listeners.size >= MAX_LISTENERS) return
            const listener: Listener = {
              url,
              workItemIds: new Set([workItemId]),
              wake,
              readAt: null,
              attachedAt: null,
              lastEventAt: null,
              lastReconcileAt: null,
              failures: 0,
              connection: null,
              reads: null,
            }
            listeners.set(url, listener)
            listener.reads = yield* runReads(listener).pipe(
              Effect.forkIn(scope),
            )
            yield* connect(listener)
          },
          // A Step Run that is cancelled here must not leave half a listener.
          Effect.uninterruptible,
        ),
        isListening: Effect.fn("PullRequestEvents.isListening")(
          function* (workItemId) {
            const listener = listenerOf(workItemId)
            if (listener === undefined || listener.attachedAt === null) {
              return false
            }
            const now = yield* Clock.currentTimeMillis
            return (
              listener.lastEventAt === null ||
              now - listener.lastEventAt >= EVENT_SETTLE_MS
            )
          },
        ),
      }
    }),
  )
