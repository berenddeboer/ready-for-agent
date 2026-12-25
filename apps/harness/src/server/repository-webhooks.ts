import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { Clock, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { z } from "zod"
import {
  DbService,
  type RepositoryEventType,
  repositorySubscriptions,
} from "@ready-for-agent/db-service"

const destinationsSchema = z.record(
  z.string().min(1),
  z.strictObject({
    url: z.url({ protocol: /^https$/ }),
    bearerKey: z
      .string()
      .min(1)
      .regex(/^[!-~]+$/),
  }),
)
type Destinations = z.infer<typeof destinationsSchema>

export function readWebhookDestinations(
  environment: Partial<Record<string, string | undefined>>,
): Destinations {
  const override = environment.READY_FOR_AGENT_WEBHOOKS_FILE
  const xdgConfigHome = environment.XDG_CONFIG_HOME
  const path =
    override ||
    join(
      xdgConfigHome && isAbsolute(xdgConfigHome)
        ? xdgConfigHome
        : join(environment.HOME || homedir(), ".config"),
      "ready-for-agent",
      "webhooks.json",
    )
  try {
    return destinationsSchema.parse(JSON.parse(readFileSync(path, "utf8")))
  } catch (error) {
    if (
      !override &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      try {
        // A dangling symlink also yields ENOENT when read, but still exists.
        if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return {}
      } catch {
        // If we cannot confirm the path is absent, report a configuration error.
      }
    }
    const source = override ? "READY_FOR_AGENT_WEBHOOKS_FILE" : path
    throw new Error(`Cannot read paired destinations from ${source}`)
  }
}

export const makeRepositoryWebhooks = (destinations: Destinations) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const db = yield* DbService
    const store = repositorySubscriptions(sql, db.listIssues)
    const subscriptions = {
      subscribe: (
        repositoryId: string,
        destination: string,
        events: RepositoryEventType[],
      ) => {
        if (!Object.hasOwn(destinations, destination))
          throw new Error("Unknown paired destination")
        return Effect.runPromise(
          store.subscribe(repositoryId, destination, events),
        )
      },
      list: (repositoryId: string) =>
        Effect.runPromise(store.list(repositoryId)),
      cancel: (repositoryId: string, id: string) =>
        Effect.runPromise(store.cancel(repositoryId, id)),
      destinations: Object.keys(destinations),
    }

    const deliverNext = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const delivery = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql.unsafe<{
            id: string
            attempts: number
            repositoryId: string
            destination: string
            type: string
            payload: string
          }>(
            `SELECT d.id,d.attempts,d.payload,s.repository_id AS repositoryId,s.destination,s.event_type AS type
            FROM webhook_delivery d JOIN repository_subscription s ON s.id=d.subscription_id
            WHERE d.available_at <= ? ORDER BY d.available_at,d.rowid LIMIT 1`,
            [now],
          )
          if (row) {
            // Lease before POST: a crash before acknowledgment reuses the same event ID.
            yield* sql`UPDATE webhook_delivery SET available_at=${now + 30_000}, attempts=attempts+1 WHERE id=${row.id}`
          }
          return row
        }),
      )
      if (!delivery) return false
      const destination = destinations[delivery.destination]
      const { id, type, repositoryId } = delivery
      const status =
        destination && Object.hasOwn(destinations, delivery.destination)
          ? yield* Effect.promise(async (signal) => {
              try {
                const response = await fetch(destination.url, {
                  method: "POST",
                  redirect: "manual",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${destination.bearerKey}`,
                  },
                  body: JSON.stringify({
                    id,
                    type,
                    repositoryId,
                    ...JSON.parse(delivery.payload),
                  }),
                  // Real time: this bounds the network, not the retry policy.
                  signal: AbortSignal.any([
                    signal,
                    AbortSignal.timeout(10_000),
                  ]),
                })
                await response.body?.cancel()
                return response.status
              } catch {
                return 0
              }
            })
          : 0
      const attempt = delivery.attempts + 1
      if (
        status === 0 ||
        status === 408 ||
        status === 425 ||
        status === 429 ||
        status >= 500
      ) {
        const delay = Math.min(3_600_000, 1000 * 2 ** Math.min(attempt - 1, 12))
        const retryAt = (yield* Clock.currentTimeMillis) + delay
        yield* sql`UPDATE webhook_delivery SET available_at=${retryAt} WHERE id=${id} AND attempts=${attempt}`
      } else {
        if (status < 200 || status >= 300)
          yield* Effect.logWarning("Webhook rejected", { id, status })
        yield* sql`DELETE FROM webhook_delivery WHERE id=${id} AND attempts=${attempt}`
      }
      return true
    })
    const worker = deliverNext.pipe(
      Effect.catch(() =>
        Effect.logWarning("Could not process webhook outbox").pipe(
          Effect.as(false),
        ),
      ),
      Effect.flatMap((delivered) =>
        delivered ? Effect.void : Effect.sleep("1 second"),
      ),
      Effect.forever,
    )
    return { subscriptions, deliverNext, worker }
  })
export type WebhookSubscriptions = Effect.Success<
  ReturnType<typeof makeRepositoryWebhooks>
>["subscriptions"]
