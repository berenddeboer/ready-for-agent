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

const attemptUsage = (
  row: typeof AttemptRow.Type,
  now: number,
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
              Math.max(0, (endedAt ?? Math.min(now, endsAt)) - startedAt),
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

/** What the MicroVMs of one Work Item used so far. Does not contact AWS. */
export const loadRemoteUsage = Effect.fn("WorkItemLifecycle.remoteUsage")(
  function* (
    sql: SqlClient.SqlClient,
    workItemId: string,
  ): Effect.fn.Return<RemoteUsage, WorkItemLifecycleDatabaseError> {
    const rows = yield* sql
      .unsafe(
        `SELECT a.id, a.settings, a.vm_id AS vmId, a.state,
           COALESCE(a.started_at, a.created_at) AS startedAt,
           a.vcpu_second_usd AS vcpuSecondUsd, a.gb_second_usd AS gbSecondUsd,
           (SELECT json_group_array(json_object(
                     'state', i.state,
                     'startedAt', i.started_at,
                     'endedAt', i.ended_at))
            FROM remote_checkout_interval i WHERE i.attempt_id = a.id) AS intervals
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
    const total = (field: keyof Usage) =>
      attempts.reduce<number | null>((sum, attempt) => {
        const value = attempt[field]
        return value === null ? sum : (sum ?? 0) + value
      }, null)
    return {
      attempts,
      runningMs: total("runningMs"),
      suspendedMs: total("suspendedMs"),
      estimatedCostUsd: total("estimatedCostUsd"),
      grossSavingsUsd: total("grossSavingsUsd"),
    }
  },
)
