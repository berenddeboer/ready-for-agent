import { Clock, Effect, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { RemoteExecution } from "@ready-for-agent/db-service"
import { WorkItemLifecycleDatabaseError } from "./errors.js"

type Settings = typeof RemoteExecution.Type

const HOUR_MS = 3_600_000

/**
 * US dollars per million vCPU-seconds and GB-seconds of baseline Lambda MicroVM
 * compute, from the AWS price list published 2026-12-10:
 * https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/<region>/index.json
 *
 * A launch copies its rates, so changing these leaves earlier estimates alone.
 */
const RATES: Record<
  Settings["region"],
  Record<Settings["architecture"], readonly [vcpu: number, gb: number]>
> = {
  "ap-east-1": { ARM_64: [40.928, 5.419], X86_64: [45.63, 6.041] },
  "ap-northeast-1": { ARM_64: [32.2421, 4.2688], X86_64: [37.1569, 4.9195] },
  "ap-northeast-2": { ARM_64: [34.5542, 4.5749], X86_64: [39.2671, 5.1989] },
  "ap-northeast-3": { ARM_64: [34.1616, 4.5229], X86_64: [39.3333, 5.2076] },
  "ap-south-1": { ARM_64: [27.694, 3.667], X86_64: [32.656, 4.324] },
  "ap-southeast-1": { ARM_64: [34.67, 4.59], X86_64: [39.448, 5.223] },
  "ap-southeast-2": { ARM_64: [27.996, 3.707], X86_64: [33.053, 4.376] },
  "ap-southeast-5": { ARM_64: [32.009, 4.238], X86_64: [37.817, 5.007] },
  "ap-southeast-7": { ARM_64: [31.699, 4.197], X86_64: [37.733, 4.996] },
  "ca-central-1": { ARM_64: [30.174, 3.995], X86_64: [35.472, 4.6964] },
  "eu-central-1": { ARM_64: [34.996, 4.633], X86_64: [39.747, 5.262] },
  "eu-north-1": { ARM_64: [27.709, 3.669], X86_64: [32.765, 4.338] },
  "eu-south-2": { ARM_64: [27.694, 3.667], X86_64: [32.656, 4.324] },
  "eu-west-1": { ARM_64: [29.1572, 3.8603], X86_64: [34.0538, 4.5086] },
  "eu-west-2": { ARM_64: [38.8692, 5.1462], X86_64: [43.5214, 5.7621] },
  "eu-west-3": { ARM_64: [40.121, 5.3119], X86_64: [44.8599, 5.9393] },
  "sa-east-1": { ARM_64: [36.803, 4.8726], X86_64: [43.0279, 5.6968] },
  "us-east-1": { ARM_64: [27.6944, 3.6667], X86_64: [32.6557, 4.3235] },
  "us-east-2": { ARM_64: [27.6944, 3.6667], X86_64: [32.6557, 4.3235] },
  "us-west-1": { ARM_64: [33.0702, 4.3784], X86_64: [38.3571, 5.0784] },
  "us-west-2": { ARM_64: [27.6944, 3.6667], X86_64: [32.6557, 4.3235] },
}

/** The baseline compute rates that apply to a MicroVM launched now. */
export const microvmRates = ({
  region,
  architecture,
}: Pick<Settings, "region" | "architecture">) => {
  const [vcpu, gb] = RATES[region][architecture]
  // Parsed rather than divided, so the published rate is stored exactly.
  return {
    vcpuSecondUsd: Number(`${vcpu}e-6`),
    gbSecondUsd: Number(`${gb}e-6`),
  }
}

/** Null means unknown, which is not the same as zero. */
type Usage = {
  readonly runningMs: number | null
  readonly suspendedMs: number | null
  /** Baseline compute only: no burst, snapshot or transfer charges. */
  readonly estimatedCostUsd: number | null
  /** Baseline compute that suspension avoided, before snapshot charges. */
  readonly grossSavingsUsd: number | null
}

export type RemoteUsageAttempt = Usage & {
  readonly id: string
  readonly region: string
  readonly architecture: string
  readonly vcpus: number
  readonly memoryMiB: number
  /** Last state AWS reported. Null until AWS confirmed a MicroVM. */
  readonly state: string | null
  readonly remainingLifetimeMs: number | null
  readonly hourlyRateUsd: number | null
}

/** Totals cover the attempts with a known value; null when none has one. */
export type RemoteUsage = Usage & {
  /** Oldest first. */
  readonly attempts: readonly RemoteUsageAttempt[]
}

const AttemptRow = Schema.Struct({
  id: Schema.String,
  settings: Schema.fromJsonString(RemoteExecution),
  vmId: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  startedAt: Schema.Number,
  vcpuSecondUsd: Schema.NullOr(Schema.Number),
  gbSecondUsd: Schema.NullOr(Schema.Number),
  intervals: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        state: Schema.Literals(["running", "suspended"]),
        startedAt: Schema.Number,
        endedAt: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
})

/** Half-open period in epoch milliseconds. */
type Period = { readonly fromMs: number; readonly toMs: number }

const LIFETIME: Period = { fromMs: -Infinity, toMs: Infinity }

/** Counts only the part of each interval inside the period. */
const attemptUsage = (
  row: typeof AttemptRow.Type,
  now: number,
  period: Period = LIFETIME,
): RemoteUsageAttempt => {
  const { region, architecture, memoryMiB, lifetimeSeconds } = row.settings
  // AWS ends a MicroVM at its maximum lifetime, observed or not.
  const endsAt = row.startedAt + lifetimeSeconds * 1000
  const ended = row.state === "TERMINATED" || now >= endsAt
  const vcpus = memoryMiB / 2048
  const hourlyRateUsd =
    row.vcpuSecondUsd === null || row.gbSecondUsd === null
      ? null
      : (vcpus * row.vcpuSecondUsd + (memoryMiB / 1024) * row.gbSecondUsd) *
        3600
  const spent = (state: "running" | "suspended") =>
    row.intervals.length === 0
      ? null
      : row.intervals
          .filter((interval) => interval.state === state)
          .reduce(
            (total, { startedAt, endedAt }) =>
              total +
              Math.max(
                0,
                Math.min(endedAt ?? Math.min(now, endsAt), period.toMs) -
                  Math.max(startedAt, period.fromMs),
              ),
            0,
          )
  const price = (ms: number | null) =>
    ms === null || hourlyRateUsd === null
      ? null
      : (ms / HOUR_MS) * hourlyRateUsd
  const runningMs = spent("running")
  const suspendedMs = spent("suspended")
  return {
    id: row.id,
    region,
    architecture,
    vcpus,
    memoryMiB,
    state: row.vmId === null ? null : ended ? "TERMINATED" : row.state,
    remainingLifetimeMs: row.vmId === null ? null : ended ? 0 : endsAt - now,
    hourlyRateUsd,
    runningMs,
    suspendedMs,
    estimatedCostUsd: price(runningMs),
    grossSavingsUsd: price(suspendedMs),
  }
}

/** Null when no attempt has a known value. */
const sumKnown = (
  attempts: readonly RemoteUsageAttempt[],
  field: keyof Usage,
) =>
  attempts.reduce<number | null>((sum, attempt) => {
    const value = attempt[field]
    return value === null ? sum : (sum ?? 0) + value
  }, null)

const ATTEMPT_COLUMNS = `a.id, a.settings, a.vm_id AS vmId, a.state,
  COALESCE(a.started_at, a.created_at) AS startedAt,
  a.vcpu_second_usd AS vcpuSecondUsd, a.gb_second_usd AS gbSecondUsd,
  (SELECT json_group_array(json_object(
            'state', i.state,
            'startedAt', i.started_at,
            'endedAt', i.ended_at))
   FROM remote_checkout_interval i WHERE i.attempt_id = a.id) AS intervals`

/** What the MicroVMs of one Work Item used so far. Does not contact AWS. */
export const loadRemoteUsage = Effect.fn("WorkItemLifecycle.remoteUsage")(
  function* (
    sql: SqlClient.SqlClient,
    workItemId: string,
  ): Effect.fn.Return<RemoteUsage, WorkItemLifecycleDatabaseError> {
    const rows = yield* sql
      .unsafe(
        `SELECT ${ATTEMPT_COLUMNS}
         FROM remote_checkout_attempt a
         WHERE a.work_item_id = ?
         ORDER BY a.created_at, a.rowid`,
        [workItemId],
      )
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(AttemptRow))),
        Effect.mapError(
          (cause) =>
            new WorkItemLifecycleDatabaseError({
              message: "Could not read the MicroVM usage of this Work Item",
              cause,
            }),
        ),
      )
    const now = yield* Clock.currentTimeMillis
    const attempts = rows.map((row) => attemptUsage(row, now))
    return {
      attempts,
      runningMs: sumKnown(attempts, "runningMs"),
      suspendedMs: sumKnown(attempts, "suspendedMs"),
      estimatedCostUsd: sumKnown(attempts, "estimatedCostUsd"),
      grossSavingsUsd: sumKnown(attempts, "grossSavingsUsd"),
    }
  },
)

export type RemoteStatisticsFilter = {
  /** Null means all time. */
  readonly fromMs: number | null
  readonly toMs: number
}

/**
 * Usage covers every MicroVM that existed in the window, whatever became of
 * its Work Item, and only the time inside the window. Usage totals are null
 * when none of those MicroVMs has a known value.
 */
export type RemoteStatistics = Usage & {
  readonly microvmCount: number
  /** MicroVMs left out of the time totals. */
  readonly unknownTimeCount: number
  /** MicroVMs left out of the cost and savings totals. */
  readonly unknownCostCount: number
  /** Remote Work Items completed in the window. */
  readonly completedCount: number
  /** Completed Work Items with a MicroVM left out of the average. */
  readonly completedUnknownCostCount: number
  /**
   * Lifetime cost per completed remote Work Item, including usage outside the
   * window. Null when unknown or when none completed.
   */
  readonly averageCostUsd: number | null
}

const StatisticsAttemptRow = Schema.Struct({
  ...AttemptRow.fields,
  terminatedAt: Schema.NullOr(Schema.Number),
  completedWorkItemId: Schema.NullOr(Schema.String),
})
const CountRow = Schema.Struct({ count: Schema.Number })

/** What remote work cost in a period. Does not contact AWS. */
export const loadRemoteStatistics = Effect.fn(
  "WorkItemLifecycle.remoteStatistics",
)(function* (
  sql: SqlClient.SqlClient,
  { fromMs, toMs }: RemoteStatisticsFilter,
): Effect.fn.Return<RemoteStatistics, WorkItemLifecycleDatabaseError> {
  const period: Period = { fromMs: fromMs ?? LIFETIME.fromMs, toMs }
  const completed = `wi.remote = 1 AND wi.state = 'complete'
    AND wi.state_ready_at < ? AND wi.state_ready_at >= ?`
  const bounds = [toMs, fromMs ?? Number.MIN_SAFE_INTEGER]
  const databaseError = (cause: unknown) =>
    new WorkItemLifecycleDatabaseError({
      message: "Could not read the remote execution statistics",
      cause,
    })
  // Reset leaves an attempt without its Work Item, hence the outer join.
  const rows = yield* sql
    .unsafe(
      `SELECT ${ATTEMPT_COLUMNS}, a.terminated_at AS terminatedAt,
         wi.id AS completedWorkItemId
       FROM remote_checkout_attempt a
       LEFT JOIN work_item wi ON wi.id = a.work_item_id AND ${completed}
       ORDER BY a.created_at, a.rowid`,
      bounds,
    )
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.Array(StatisticsAttemptRow)),
      ),
      Effect.mapError(databaseError),
    )
  // Counted apart: a Work Item may complete without launching a MicroVM.
  const [completion] = yield* sql
    .unsafe(`SELECT COUNT(*) AS count FROM work_item wi WHERE ${completed}`, [
      ...bounds,
    ])
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(CountRow))),
      Effect.mapError(databaseError),
    )
  const now = yield* Clock.currentTimeMillis

  const used = rows
    .filter((row) => {
      const endsAt =
        row.terminatedAt ??
        Math.min(now, row.startedAt + row.settings.lifetimeSeconds * 1000)
      return (
        row.startedAt < period.toMs &&
        (row.startedAt >= period.fromMs || endsAt > period.fromMs)
      )
    })
    .map((row) => attemptUsage(row, now, period))
  const delivered = rows.flatMap((row) =>
    row.completedWorkItemId === null
      ? []
      : [
          {
            workItemId: row.completedWorkItemId,
            usage: attemptUsage(row, now),
          },
        ],
  )
  const completedCount = completion?.count ?? 0
  const deliveredCostUsd =
    delivered.length === 0
      ? 0
      : sumKnown(
          delivered.map(({ usage }) => usage),
          "estimatedCostUsd",
        )
  // No MicroVM at all is a known zero, unlike one without records.
  const total = (field: keyof Usage) =>
    used.length === 0 ? 0 : sumKnown(used, field)
  return {
    microvmCount: used.length,
    unknownTimeCount: used.filter(({ runningMs }) => runningMs === null).length,
    unknownCostCount: used.filter(
      ({ estimatedCostUsd }) => estimatedCostUsd === null,
    ).length,
    runningMs: total("runningMs"),
    suspendedMs: total("suspendedMs"),
    estimatedCostUsd: total("estimatedCostUsd"),
    grossSavingsUsd: total("grossSavingsUsd"),
    completedCount,
    completedUnknownCostCount: new Set(
      delivered
        .filter(({ usage }) => usage.estimatedCostUsd === null)
        .map(({ workItemId }) => workItemId),
    ).size,
    averageCostUsd:
      completedCount === 0 || deliveredCostUsd === null
        ? null
        : deliveredCostUsd / completedCount,
  }
})
