import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { loadRemoteStatistics } from "../src/lib/remote-usage.js"
import { describe, expect, it } from "bun:test"

const minute = 60_000
/** 2 vCPU and 4 GB at these rates cost US$0.254952 per hour. */
const HOURLY = 0.254952
const settings = JSON.stringify({
  profile: "runtime",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 28_800,
})

type Interval = readonly ["running" | "suspended", number, number | null]

/** All times are in minutes. */
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(
    `INSERT INTO repository (id, forge, forge_host, project_path, local_path, is_bare, created_at, updated_at)
     VALUES ('repo', 'github', 'github.com', 'acme/widgets', '/repo', 1, 0, 0)`,
  )
  let issue = 0
  const workItem = (
    id: string,
    state: string,
    readyAt: number,
    remote = true,
  ) =>
    sql.unsafe(
      `INSERT INTO work_item (id, repository_id, issue_number, state, state_ready_at, remote, created_at, updated_at)
       VALUES (?, 'repo', ?, ?, ?, ?, 0, 0)`,
      [id, ++issue, state, readyAt * minute, remote ? 1 : 0],
    )
  const attempt = (
    id: string,
    workItemId: string | null,
    intervals: readonly Interval[],
    options: { startedAt?: number; unpriced?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const startedAt = options.startedAt ?? intervals[0]?.[1] ?? 0
      const end = intervals.at(-1)?.[2] ?? null
      yield* sql.unsafe(
        `INSERT INTO remote_checkout_attempt
           (id, work_item_id, settings, vcpu_second_usd, gb_second_usd, vm_id,
            state, started_at, terminated_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          id,
          workItemId,
          settings,
          options.unpriced ? null : 0.000027996,
          options.unpriced ? null : 0.000003707,
          intervals.length === 0 ? null : `mvm-${id}`,
          intervals.length === 0
            ? null
            : end === null
              ? "RUNNING"
              : "TERMINATED",
          intervals.length === 0 ? null : startedAt * minute,
          end === null ? null : end * minute,
          startedAt * minute,
        ],
      )
      for (const [index, [state, from, to]] of intervals.entries())
        yield* sql.unsafe(
          `INSERT INTO remote_checkout_interval (id, attempt_id, state, started_at, ended_at)
           VALUES (?, ?, ?, ?, ?)`,
          [
            `${id}-${index}`,
            id,
            state,
            from * minute,
            to === null ? null : to * minute,
          ],
        )
    })
  const statistics = (from: number | null, to: number, now = 10_000) =>
    TestClock.setTime(now * minute).pipe(
      Effect.andThen(
        loadRemoteStatistics(sql, {
          fromMs: from === null ? null : from * minute,
          toMs: to * minute,
        }),
      ),
    )
  return { sql, workItem, attempt, statistics }
})

const run = (
  body: (
    tools: Effect.Success<typeof setup>,
  ) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    setup.pipe(
      Effect.flatMap(body),
      Effect.provide([DatabaseTest, TestClock.layer()]),
    ),
  )

describe("remote statistics", () => {
  it("counts only the part of each interval inside the window", () =>
    run(({ workItem, attempt, statistics }) =>
      Effect.gen(function* () {
        yield* workItem("wi", "failed", 160)
        yield* attempt("a", "wi", [
          ["running", 0, 60],
          ["suspended", 60, 120],
          ["running", 120, 160],
        ])
        const middle = yield* statistics(30, 130)
        expect(middle).toMatchObject({
          microvmCount: 1,
          runningMs: 40 * minute,
          suspendedMs: 60 * minute,
        })
        expect(middle.estimatedCostUsd).toBeCloseTo((HOURLY * 40) / 60, 10)
        expect(middle.grossSavingsUsd).toBeCloseTo(HOURLY, 10)

        // Adjacent windows add up to all time, without overlap.
        const parts = [
          yield* statistics(null, 30),
          middle,
          yield* statistics(130, 160),
        ]
        const all = yield* statistics(null, 1000)
        const sum = (field: "runningMs" | "suspendedMs") =>
          parts.reduce((total, part) => total + (part[field] ?? 0), 0)
        expect(sum("runningMs")).toBe(all.runningMs ?? -1)
        expect(sum("suspendedMs")).toBe(all.suspendedMs ?? -1)

        // Ended exactly at `from`, or launched exactly at `to`.
        expect((yield* statistics(160, 200)).microvmCount).toBe(0)
        expect((yield* statistics(-10, 0)).microvmCount).toBe(0)
      }),
    ))

  it("includes failed, unfinished and abandoned work, but averages completed work only", () =>
    run(({ workItem, attempt, statistics }) =>
      Effect.gen(function* () {
        for (const state of ["failed", "implement", "abandoned", "complete"]) {
          yield* workItem(state, state, 160)
          yield* attempt(state, state, [
            ["running", 100, state === "implement" ? null : 160],
          ])
        }
        yield* workItem("local", "complete", 160, false)
        const usage = yield* statistics(100, 200, 160)
        expect(usage).toMatchObject({
          microvmCount: 4,
          runningMs: 240 * minute,
          suspendedMs: 0,
          grossSavingsUsd: 0,
          completedCount: 1,
          completedUnknownCostCount: 0,
        })
        expect(usage.estimatedCostUsd).toBeCloseTo(4 * HOURLY, 10)
        expect(usage.averageCostUsd).toBeCloseTo(HOURLY, 10)
      }),
    ))

  it("averages lifetime cost over retries, selecting by completion date", () =>
    run(({ workItem, attempt, statistics }) =>
      Effect.gen(function* () {
        yield* workItem("retried", "complete", 1000)
        yield* attempt("r1", "retried", [["running", 0, 60]])
        yield* attempt("r2", "retried", [["running", 940, 1000]])
        yield* workItem("never-launched", "complete", 1010)
        yield* workItem("before", "complete", 899)
        yield* attempt("b", "before", [["running", 800, 899]])
        yield* workItem("at-end", "complete", 1100)
        yield* attempt("e", "at-end", [["running", 1090, 1100]])

        const usage = yield* statistics(900, 1100)
        expect(usage.completedCount).toBe(2)
        expect(usage.averageCostUsd).toBeCloseTo(HOURLY, 10)
        expect(usage.runningMs).toBe(70 * minute)

        // Completion at `from` is inside the window.
        expect((yield* statistics(1000, 1001)).completedCount).toBe(1)
        expect((yield* statistics(999, 1000)).completedCount).toBe(0)
      }),
    ))

  it("has no average for an empty completion window and no usage without MicroVMs", () =>
    run(({ workItem, attempt, statistics }) =>
      Effect.gen(function* () {
        yield* workItem("wi", "complete", 60)
        yield* attempt("a", "wi", [["running", 0, 60]])
        expect(yield* statistics(0, 60)).toMatchObject({
          microvmCount: 1,
          runningMs: 60 * minute,
          completedCount: 0,
          averageCostUsd: null,
        })
        expect(yield* statistics(500, 600)).toEqual({
          microvmCount: 0,
          unknownTimeCount: 0,
          unknownCostCount: 0,
          runningMs: 0,
          suspendedMs: 0,
          estimatedCostUsd: 0,
          grossSavingsUsd: 0,
          completedCount: 0,
          completedUnknownCostCount: 0,
          averageCostUsd: null,
        })
      }),
    ))

  it("reports missing rates and times as unknown, only in their own window", () =>
    run(({ workItem, attempt, statistics }) =>
      Effect.gen(function* () {
        yield* workItem("wi", "complete", 100)
        yield* attempt("unpriced", "wi", [["running", 0, 60]], {
          unpriced: true,
        })
        expect(yield* statistics(null, 200)).toMatchObject({
          unknownTimeCount: 0,
          unknownCostCount: 1,
          runningMs: 60 * minute,
          estimatedCostUsd: null,
          grossSavingsUsd: null,
          completedCount: 1,
          completedUnknownCostCount: 1,
          averageCostUsd: null,
        })
        yield* attempt("unobserved", "wi", [], { startedAt: 70 })
        yield* attempt("priced", "wi", [["running", 70, 100]])
        const usage = yield* statistics(null, 200)
        expect(usage).toMatchObject({
          microvmCount: 3,
          unknownTimeCount: 1,
          unknownCostCount: 2,
          completedUnknownCostCount: 1,
        })
        expect(usage.averageCostUsd).toBeCloseTo(HOURLY / 2, 10)
        // 70 minutes plus the eight-hour maximum lifetime.
        expect((yield* statistics(549, 600)).unknownTimeCount).toBe(1)
        expect(yield* statistics(550, 600)).toMatchObject({
          microvmCount: 0,
          unknownTimeCount: 0,
          unknownCostCount: 0,
        })
      }),
    ))
})
