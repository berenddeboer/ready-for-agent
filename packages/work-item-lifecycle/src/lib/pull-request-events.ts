import { Context, Duration, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { QueueService } from "@ready-for-agent/queue-service"

/**
 * Longest wait between reads of a pull request while its events arrive. Events
 * do not cover everything: a commit status, or one failed job in a workflow
 * that is still running, sends none.
 */
export const PULL_REQUEST_EVENTS_SAFETY_INTERVAL = Duration.minutes(2)

export interface PullRequestEventsShape {
  /**
   * Start listening to a pull request, or keep listening. Called before each
   * authoritative read; it never waits for the listener.
   */
  readonly beforeRead: (input: {
    readonly workItemId: string
    readonly repositoryId: string
    readonly pullRequestNumber: number
  }) => Effect.Effect<void>
  /**
   * Whether a change to the pull request will bring its next read forward, so
   * that routine reads can be further apart.
   */
  readonly isListening: (workItemId: string) => Effect.Effect<boolean>
}

/**
 * Hints that a pull request changed. They only decide when Watch PR Status
 * Checks reads it again, never what it concludes. Without a listener, reads
 * keep their normal schedule.
 */
export const PullRequestEvents = Context.Reference<PullRequestEventsShape>(
  "@ready-for-agent/work-item-lifecycle/PullRequestEvents",
  {
    defaultValue: () => ({
      beforeRead: () => Effect.void,
      isListening: () => Effect.succeed(false),
    }),
  },
)

/**
 * What a Work Item is doing about its pull request: `queued` for its next
 * read, `reading` it now, `postponed` by GitHub throttling, or `not_waiting`.
 */
export type PullRequestWait = "queued" | "reading" | "postponed" | "not_waiting"

const loadPullRequestWait = Effect.fn("PullRequestEvents.loadWait")(function* (
  workItemId: string,
) {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql.unsafe<{
    readonly status: string
    readonly queue_job_id: string | null
  }>(
    `SELECT step_run.status, step_run.queue_job_id
     FROM work_item
     JOIN step_run ON step_run.work_item_id = work_item.id
     WHERE work_item.id = ?
       AND work_item.state = 'watch_pr_status_checks'
       AND work_item.paused = 0
       AND step_run.step = 'watch_pr_status_checks'
     ORDER BY step_run.status IN ('queued', 'running') DESC,
              step_run.created_at DESC, step_run.id DESC
     LIMIT 1`,
    [workItemId],
  )
  const latest = rows[0]
  const wait: PullRequestWait =
    latest?.status === "queued"
      ? "queued"
      : latest?.status === "running"
        ? "reading"
        : latest?.status === "postponed"
          ? "postponed"
          : "not_waiting"
  return { wait, jobId: latest?.queue_job_id ?? null }
})

export const pullRequestWait = (workItemId: string) =>
  loadPullRequestWait(workItemId).pipe(Effect.map(({ wait }) => wait))

/**
 * Bring the already queued read of a pull request forward to at most `within`
 * from now. It never adds a Step Run, so repeated events cannot start
 * duplicate work, and it leaves a read postponed by throttling alone.
 */
export const expeditePullRequestRead = Effect.fn(
  "PullRequestEvents.expediteRead",
)(function* (workItemId: string, within: Duration.Duration) {
  const queue = yield* QueueService
  const { wait, jobId } = yield* loadPullRequestWait(workItemId)
  if (wait === "queued" && jobId !== null) yield* queue.expedite(jobId, within)
  return wait
})
