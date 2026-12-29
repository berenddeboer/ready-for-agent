import { Effect } from "effect"
import type { SqlClient } from "effect/sql"
import {
  type IntakeCandidateIssueInput,
  type WorkItemState,
  classifyIntakeCandidates,
} from "@ready-for-agent/lifecycle-model"
import type { DbServiceShape } from "./db-service.js"

export const repositoryEventTypes = [
  "work_available",
  "attention_needed",
  "pr_merged",
] as const
export type RepositoryEventType = (typeof repositoryEventTypes)[number]

type IssueReader = DbServiceShape["listIssues"]
type Subscription = {
  id: string
  repositoryId: string
  destination: string
  eventType: RepositoryEventType
}
const columns =
  "id, repository_id AS repositoryId, destination, event_type AS eventType"

export function repositorySubscriptions(
  sql: SqlClient.SqlClient,
  listIssues: IssueReader,
) {
  // Work Item admission/release can change intake eligibility during an Issue
  // reconciliation. Compare against its last finished batch, never half a batch.
  const refreshIntakeProjection = Effect.fn(function* (repositoryId: string) {
    const issues = (yield* listIssues(repositoryId)).map(
      ({
        issueNumber,
        nativeId,
        displayId,
        issueTracker,
        state,
        hasChildren,
        blockedBy,
        title,
        url,
      }) => ({
        issueNumber,
        nativeId,
        displayId,
        issueTracker,
        state,
        hasChildren,
        title,
        url,
        blockedBy: blockedBy.map((dependency) => dependency.nativeId),
      }),
    )
    yield* sql`INSERT INTO webhook_intake_projection(repository_id, issues)
      VALUES (${repositoryId},${JSON.stringify(issues)})
      ON CONFLICT(repository_id) DO UPDATE SET issues=excluded.issues WHERE issues!=excluded.issues`
  })
  const snapshot = Effect.fn(function* (
    repositoryId: string,
    event: RepositoryEventType,
  ) {
    if (event === "pr_merged") {
      const rows = yield* sql<{
        key: string
        workItemId: string
        issueNativeId: string | null
        pullRequestNumber: number
      }>`SELECT CAST(id AS TEXT) AS key, work_item_id AS workItemId,
          issue_native_id AS issueNativeId, pull_request_number AS pullRequestNumber
        FROM confirmed_work_item_merge WHERE repository_id=${repositoryId} ORDER BY id`
      return rows.map(({ key, ...payload }) => ({ key, payload }))
    }
    if (event === "attention_needed") {
      const rows = yield* sql.unsafe<{
        workItemId: string
        issueNativeId: string | null
        reason: string
      }>(
        `SELECT w.id AS workItemId, w.issue_native_id AS issueNativeId,
          coalesce(w.failure_message, s.reason_message, w.failure_code,
            CASE WHEN w.paused THEN 'Paused for human review' ELSE w.state END) AS reason
         FROM work_item w LEFT JOIN step_run s ON s.rowid = (
           SELECT rowid FROM step_run WHERE work_item_id = w.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
         WHERE w.repository_id = ? AND (w.state IN ('failed','needs_human') OR (
           w.state NOT IN ('complete','abandoned') AND NOT w.waiting_for_blockers AND w.waiting_since IS NULL
           AND (w.paused OR (NOT w.waiting_for_ci_repair AND s.status IN ('failed','interrupted')
             AND NOT EXISTS (SELECT 1 FROM provider_recovery_episode WHERE work_item_id=w.id AND status='scheduled')))))`,
        [repositoryId],
      )
      return rows.map((payload) => ({ key: payload.workItemId, payload }))
    }
    const [repo] = yield* sql.unsafe<{ tracker: string }>(
      "SELECT issue_tracker AS tracker FROM repository WHERE id=?",
      [repositoryId],
    )
    const items = yield* sql.unsafe<{
      state: WorkItemState
      issueNumber: number
      issueTracker: string
      nativeId: string
      retryable: number
    }>(
      `SELECT state, issue_number AS issueNumber, issue_tracker AS issueTracker, issue_native_id AS nativeId,
        state='failed' AND failure_code='pr_status_checks_unresolved' AS retryable
       FROM work_item WHERE repository_id=? AND origin='issue'`,
      [repositoryId],
    )
    const [projection] = yield* sql<{
      issues: string
    }>`SELECT issues FROM webhook_intake_projection WHERE repository_id=${repositoryId}`
    const issues: IntakeCandidateIssueInput[] = JSON.parse(
      projection?.issues ?? "[]",
    )
    const candidates = classifyIntakeCandidates(
      issues,
      items.map((item) => ({ ...item, canRetry: Boolean(item.retryable) })),
      repo?.tracker,
    )
    return candidates.map(({ nativeId, displayId, issueNumber, action }) => ({
      key: JSON.stringify([repo?.tracker, nativeId]),
      payload: { nativeId, displayId, issueNumber, action },
    }))
  })
  const list = (repositoryId: string) =>
    sql.unsafe<Subscription>(
      `SELECT ${columns} FROM repository_subscription WHERE repository_id=? ORDER BY destination,event_type`,
      [repositoryId],
    )
  const subscribe = (
    repositoryId: string,
    destination: string,
    events: readonly RepositoryEventType[],
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        for (const event of new Set(events)) {
          const inserted = yield* sql.unsafe<{ id: string }>(
            `INSERT INTO repository_subscription(id,repository_id,destination,event_type) VALUES (?,?,?,?)
           ON CONFLICT(repository_id,destination,event_type) DO NOTHING RETURNING id`,
            [crypto.randomUUID(), repositoryId, destination, event],
          )
          if (inserted[0]) {
            if (event === "work_available") {
              const existing =
                yield* sql`SELECT 1 FROM repository_subscription WHERE repository_id=${repositoryId}
              AND event_type=${event} AND id!=${inserted[0].id} LIMIT 1`
              if (!existing.length) yield* refreshIntakeProjection(repositoryId)
            }
            const entries = yield* snapshot(repositoryId, event)
            yield* sql`UPDATE repository_subscription SET observed=${JSON.stringify(entries.map((entry) => entry.key))} WHERE id=${inserted[0].id}`
          }
        }
        return yield* list(repositoryId)
      }),
    )
  const observe = (repositoryId: string, event: RepositoryEventType) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const subscriptions = yield* sql.unsafe<{
          id: string
          observed: string
        }>(
          "SELECT id, observed FROM repository_subscription WHERE repository_id=? AND event_type=?",
          [repositoryId, event],
        )
        if (!subscriptions.length) return
        const entries = yield* snapshot(repositoryId, event)
        const keys = JSON.stringify(entries.map((entry) => entry.key))
        for (const sub of subscriptions) {
          if (keys === sub.observed) continue
          const previous = new Set<string>(JSON.parse(sub.observed))
          const added = entries
            .filter((entry) => !previous.has(entry.key))
            .map((entry) => entry.payload)
          const payloads =
            event === "work_available" && added.length
              ? [{ candidates: added }]
              : added
          for (const payload of payloads) {
            yield* sql`INSERT INTO webhook_delivery(id,subscription_id,payload) VALUES (${crypto.randomUUID()},${sub.id},${JSON.stringify(payload)})`
          }
          yield* sql`UPDATE repository_subscription SET observed=${keys} WHERE id=${sub.id}`
        }
      }),
    )
  const cancel = (repositoryId: string, id: string) =>
    sql`DELETE FROM repository_subscription WHERE repository_id=${repositoryId} AND id=${id} RETURNING id`.pipe(
      Effect.map((rows) => ({ cancelled: rows.length > 0 })),
    )
  const observeWorkItems = Effect.fn(function* (repositoryId: string) {
    const filters = yield* sql<{
      eventType: RepositoryEventType
    }>`
      SELECT DISTINCT event_type AS eventType FROM repository_subscription
      WHERE repository_id=${repositoryId}`
    for (const { eventType } of filters) yield* observe(repositoryId, eventType)
  })
  const notifiesAboutAvailableWork = (repositoryId: string) =>
    sql`SELECT 1 FROM repository_subscription
      WHERE repository_id=${repositoryId} AND event_type='work_available' LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
    )
  return {
    subscribe,
    list,
    cancel,
    observeWorkItems,
    notifiesAboutAvailableWork,
    refreshReconciledIssues: Effect.fn(function* (repositoryId: string) {
      if (yield* notifiesAboutAvailableWork(repositoryId))
        yield* refreshIntakeProjection(repositoryId)
    }),
  }
}
