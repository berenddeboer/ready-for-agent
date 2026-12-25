import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { pollUntil } from "../src/server/remote-checkout.js"
import { expect, test } from "bun:test"

const startedAt = Date.parse("2026-12-24T00:00:00Z")

/** Poll on a virtual clock, counting the reads. */
const polling = <A, E>(
  read: (reads: number) => Effect.Effect<string | undefined, E>,
  body: (
    poll: Fiber.Fiber<string, E | Error>,
    reads: () => number,
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedAt)
      let reads = 0
      const poll = yield* pollUntil(
        "MicroVM launch",
        1_000,
        Effect.suspend(() => {
          reads += 1
          return read(reads)
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      return yield* body(poll, () => reads)
    }).pipe(Effect.provide(TestClock.layer())),
  )

test("reads at once and then every 250 ms until there is a result", () =>
  polling(
    (reads) => Effect.succeed(reads === 3 ? "RUNNING" : undefined),
    (poll, reads) =>
      Effect.gen(function* () {
        expect(reads()).toBe(1)
        yield* TestClock.adjust(249)
        expect(reads()).toBe(1)
        yield* TestClock.adjust(1)
        expect(reads()).toBe(2)
        yield* TestClock.adjust(250)
        expect(yield* Fiber.join(poll)).toBe("RUNNING")
        yield* TestClock.adjust("1 hour")
        expect(reads()).toBe(3)
      }),
  ))

test("times out when its budget is spent, without another read", () =>
  polling(
    () => Effect.succeed(undefined),
    (poll, reads) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(999)
        expect(poll.pollUnsafe()).toBeUndefined()
        expect(reads()).toBe(4)
        yield* TestClock.adjust(1)
        const error = yield* Fiber.join(poll).pipe(Effect.flip)
        expect(error.message).toBe("MicroVM launch timed out.")
        expect(reads()).toBe(4)
      }),
  ))

test("a failed read ends the wait with that failure", () => {
  const failure = new Error("AWS get-microvm failed.")
  return polling(
    () => Effect.fail(failure),
    (poll, reads) =>
      Effect.gen(function* () {
        expect(yield* Fiber.join(poll).pipe(Effect.flip)).toBe(failure)
        yield* TestClock.adjust("1 minute")
        expect(reads()).toBe(1)
      }),
  )
})

test("interruption stops further reads", () =>
  polling(
    () => Effect.succeed(undefined),
    (poll, reads) =>
      Effect.gen(function* () {
        yield* TestClock.adjust(250)
        yield* Fiber.interrupt(poll)
        yield* TestClock.adjust("1 minute")
        expect(reads()).toBe(2)
      }),
  ))
