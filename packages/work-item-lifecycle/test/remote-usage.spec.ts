import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { loadRemoteUsage } from "../src/lib/remote-usage.js"
import { describe, expect, it } from "bun:test"

const minute = 60_000
/** 2 vCPU and 4 GB at these rates cost US$0.254952 per hour. */
const rates = [0.000027996, 0.000003707] as const
const settings = {
  profile: "runtime",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 28_800,
}

type Interval = readonly ["running" | "suspended", number, number | null]

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(
    `INSERT INTO repository (id, forge, forge_host, project_path, local_path, is_bare, created_at, updated_at)
     VALUES ('repo', 'github', 'github.com', 'acme/widgets', '/repo', 1, 0, 0)`,
  )
  yield* sql.unsafe(
    `INSERT INTO work_item (id, repository_id, issue_number, state, state_ready_at, remote, created_at, updated_at)
     VALUES ('wi', 'repo', 1, 'implement', 0, 1, 0, 0)`,
  )
  /** Times are in minutes. */
  const attempt = (input: {
    id: string
    vm?: boolean
    state?: string | null
    startedAt?: number
    rates?: readonly [number, number] | null
    intervals?: readonly Interval[]
  }) =>
    Effect.gen(function* () {
      const startedAt = (input.startedAt ?? 0) * minute
      const [vcpu, gb] =
        input.rates === null ? [null, null] : (input.rates ?? rates)
      yield* sql.unsafe(
        `INSERT INTO remote_checkout_attempt
           (id, work_item_id, settings, vcpu_second_usd, gb_second_usd, vm_id,
            state, started_at, created_at, updated_at)
         VALUES (?, 'wi', ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          input.id,
          JSON.stringify(settings),
          vcpu,
          gb,
          input.vm === false ? null : `mvm-${input.id}`,
          input.state ?? null,
          input.vm === false ? null : startedAt,
          startedAt,
        ],
      )
      for (const [index, [state, from, to]] of (
        input.intervals ?? []
      ).entries())
        yield* sql.unsafe(
          `INSERT INTO remote_checkout_interval (id, attempt_id, state, started_at, ended_at)
           VALUES (?, ?, ?, ?, ?)`,
          [
            `${input.id}-${index}`,
            input.id,
            state,
            from * minute,
            to === null ? null : to * minute,
          ],
        )
    })
  const usageAt = (minutes: number) =>
    TestClock.setTime(minutes * minute).pipe(
      Effect.andThen(loadRemoteUsage(sql, "wi")),
    )
  return { attempt, usageAt }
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

const unknown = {
  runningMs: null,
  suspendedMs: null,
  estimatedCostUsd: null,
  grossSavingsUsd: null,
}

describe("remote usage", () => {
  it("has no figures before the first launch", () =>
    run(({ usageAt }) =>
      Effect.gen(function* () {
        expect(yield* usageAt(5)).toEqual({ attempts: [], ...unknown })
      }),
    ))

  it("grows the open interval with the clock", () =>
    run(({ attempt, usageAt }) =>
      Effect.gen(function* () {
        yield* attempt({
          id: "a",
          state: "RUNNING",
          intervals: [["running", 0, null]],
        })
        const [running] = (yield* usageAt(60)).attempts
        expect(running).toMatchObject({
          region: "ap-southeast-2",
          architecture: "ARM_64",
          vcpus: 2,
          memoryMiB: 4096,
          state: "RUNNING",
          runningMs: 60 * minute,
          suspendedMs: 0,
          remainingLifetimeMs: 420 * minute,
          grossSavingsUsd: 0,
        })
        expect(running?.hourlyRateUsd).toBeCloseTo(0.254952, 10)
        expect(running?.estimatedCostUsd).toBeCloseTo(0.254952, 10)
      }),
    ))

  it("prices suspension as gross savings, through resume and termination", () =>
    run(({ attempt, usageAt }) =>
      Effect.gen(function* () {
        yield* attempt({
          id: "a",
          state: "TERMINATED",
          intervals: [
            ["running", 0, 20],
            ["suspended", 20, 50],
            ["running", 50, 60],
          ],
        })
        const usage = yield* usageAt(1000)
        expect(usage).toMatchObject({
          runningMs: 30 * minute,
          suspendedMs: 30 * minute,
        })
        expect(usage.grossSavingsUsd).toBeCloseTo(0.127476, 10)
        expect(usage.estimatedCostUsd).toBeCloseTo(0.127476, 10)
        expect(usage.attempts[0]).toMatchObject({
          state: "TERMINATED",
          remainingLifetimeMs: 0,
        })
      }),
    ))

  it("stops counting at the maximum lifetime when nothing observed the end", () =>
    run(({ attempt, usageAt }) =>
      Effect.gen(function* () {
        yield* attempt({
          id: "a",
          state: "SUSPENDED",
          intervals: [
            ["running", 0, 60],
            ["suspended", 60, null],
          ],
        })
        expect((yield* usageAt(10_000)).attempts).toMatchObject([
          {
            state: "TERMINATED",
            remainingLifetimeMs: 0,
            runningMs: 60 * minute,
            suspendedMs: 420 * minute,
          },
        ])
      }),
    ))

  it("sums a replacement at its own rates", () =>
    run(({ attempt, usageAt }) =>
      Effect.gen(function* () {
        yield* attempt({
          id: "z",
          state: "TERMINATED",
          intervals: [["running", 0, 60]],
        })
        yield* attempt({
          id: "a",
          state: "RUNNING",
          startedAt: 100,
          rates: [rates[0] * 2, rates[1] * 2],
          intervals: [["running", 100, null]],
        })
        const usage = yield* usageAt(160)
        expect(usage.attempts.map(({ id }) => id)).toEqual(["z", "a"])
        expect(usage.runningMs).toBe(120 * minute)
        expect(usage.estimatedCostUsd).toBeCloseTo(3 * 0.254952, 10)
      }),
    ))

  it("keeps missing data apart from zero", () =>
    run(({ attempt, usageAt }) =>
      Effect.gen(function* () {
        yield* attempt({ id: "unconfirmed", vm: false })
        expect(yield* usageAt(5)).toMatchObject({
          ...unknown,
          attempts: [{ state: null, remainingLifetimeMs: null, ...unknown }],
        })
        yield* attempt({
          id: "unpriced",
          state: "RUNNING",
          rates: null,
          intervals: [["running", 0, null]],
        })
        expect(yield* usageAt(5)).toMatchObject({
          runningMs: 5 * minute,
          suspendedMs: 0,
          estimatedCostUsd: null,
          grossSavingsUsd: null,
        })
        yield* attempt({
          id: "priced",
          state: "RUNNING",
          intervals: [["running", 0, null]],
        })
        const usage = yield* usageAt(5)
        expect(usage.runningMs).toBe(10 * minute)
        expect(usage.grossSavingsUsd).toBe(0)
        expect(usage.estimatedCostUsd).toBeCloseTo(0.254952 / 12, 10)
      }),
    ))
})
