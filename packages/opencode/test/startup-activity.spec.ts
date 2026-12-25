import { Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import type { OpencodeV2Reader } from "../src/lib/opencode-v2-read.js"
import {
  hasOpencodeTaskSubagentActivity,
  makeStartupReaderResolver,
  observeOpencodeStartupActivity,
} from "../src/lib/startup-activity.js"
import { describe, expect, test } from "bun:test"

const page = (data: ReadonlyArray<unknown>) => ({
  data,
  cursor: { previous: null, next: null },
})

describe("hasOpencodeTaskSubagentActivity", () => {
  test("detects a child session created after the turn started", async () => {
    const startedAfterMs = 1_000
    const active = await hasOpencodeTaskSubagentActivity({
      sessionId: "ses_parent",
      startedAfterMs,
      reader: {
        getServerInfo: async () => ({ version: "2.0.32" }),
        getSession: async () => {
          throw new Error("startup must not load the parent transcript")
        },
        listChildren: async () =>
          page([
            {
              id: "ses_child",
              parentID: "ses_parent",
              time: {
                created: startedAfterMs + 50,
                updated: startedAfterMs + 50,
              },
            },
          ]),
        listMessages: async () => page([]),
      },
    })
    expect(active).toBe(true)
  })

  test("ignores historical child sessions and time_updated-only changes", async () => {
    const startedAfterMs = 5_000
    const active = await hasOpencodeTaskSubagentActivity({
      sessionId: "ses_parent",
      startedAfterMs,
      reader: {
        getServerInfo: async () => ({ version: "2.0.32" }),
        getSession: async () => ({}),
        listChildren: async () =>
          page([
            {
              id: "ses_old_child",
              parentID: "ses_parent",
              time: { created: 100, updated: startedAfterMs + 10 },
            },
          ]),
        listMessages: async () => page([]),
      },
    })
    expect(active).toBe(false)
  })

  test("detects a parent task tool created after the turn started", async () => {
    const startedAfterMs = 2_000
    const active = await hasOpencodeTaskSubagentActivity({
      sessionId: "ses_parent",
      startedAfterMs,
      reader: {
        getServerInfo: async () => ({ version: "2.0.32" }),
        getSession: async () => ({}),
        listChildren: async () => page([]),
        listMessages: async () =>
          page([
            {
              id: "msg_asst",
              type: "assistant",
              time: { created: startedAfterMs + 20 },
              content: [
                {
                  type: "tool",
                  name: "task",
                  state: { status: "running", input: { prompt: "secret" } },
                  time: { created: startedAfterMs + 20 },
                },
              ],
            },
          ]),
      },
    })
    expect(active).toBe(true)
  })

  test("probe errors are not activity", async () => {
    const active = await hasOpencodeTaskSubagentActivity({
      sessionId: "ses_parent",
      startedAfterMs: 1,
      reader: {
        getServerInfo: async () => ({ version: "2.0.32" }),
        getSession: async () => ({}),
        listChildren: async () => {
          throw new Error("network")
        },
        listMessages: async () => page([]),
      },
    })
    expect(active).toBe(false)
  })
})

describe("observeOpencodeStartupActivity", () => {
  test("polls on the interval until the probe reports activity", async () => {
    const polledAt: number[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const observing = yield* observeOpencodeStartupActivity({
          sessionId: "ses_parent",
          startedAfterMs: 10,
          pollInterval: Duration.millis(5),
          probe: ({ now }) => {
            polledAt.push(now)
            return polledAt.length >= 3
          },
        }).pipe(Effect.forkChild)
        for (let elapsed = 0; elapsed < 10; elapsed++) {
          // The probe is a real Promise; let it settle before time moves.
          yield* Effect.promise(() => Bun.sleep(0))
          yield* TestClock.adjust("1 millis")
        }
        yield* Fiber.join(observing)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(polledAt).toEqual([0, 5, 10])
  })
})

describe("makeStartupReaderResolver", () => {
  test("retries a miss after two seconds and keeps a discovered reader", async () => {
    const reader = {} as OpencodeV2Reader
    let attempts = 0
    const resolve = makeStartupReaderResolver(async () => {
      attempts += 1
      return attempts === 1 ? null : reader
    })
    expect(await resolve(0)).toBeNull()
    expect(await resolve(1_999)).toBeNull()
    expect(attempts).toBe(1)
    expect(await resolve(2_000)).toBe(reader)
    expect(await resolve(2_001)).toBe(reader)
    expect(attempts).toBe(2)
  })
})
