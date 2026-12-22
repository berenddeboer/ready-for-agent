import { type Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { AgentBackendConfigError } from "@ready-for-agent/agent-backend"
import {
  type SessionTreeApi,
  runningInTree,
  stopSessionTree,
  verifySessionTreeIdle,
} from "../src/lib/session-tree-stop.js"
import { describe, expect, it } from "bun:test"

const fakeServer = (
  parents: Record<string, string | undefined>,
  running: Set<string>,
  onInterrupt: (id: string) => void = (id) => running.delete(id),
) => {
  const interrupts: string[] = []
  const api: SessionTreeApi = {
    active: Effect.sync(() => [...running]),
    parentOf: (id) =>
      Object.hasOwn(parents, id)
        ? Effect.succeed(parents[id])
        : Effect.fail(new AgentBackendConfigError({ message: "unknown" })),
    interrupt: (id) =>
      Effect.sync(() => {
        interrupts.push(id)
        onInterrupt(id)
      }),
  }
  return { api, interrupts }
}

const family = {
  root: undefined,
  child: "root",
  grandchild: "child",
  other: undefined,
  otherChild: "other",
}

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())))

/** Whether the stop finished within `limit` of simulated time. */
const stopsWithin = (api: SessionTreeApi, limit: Duration.Input) =>
  Effect.gen(function* () {
    const fiber = yield* stopSessionTree(api, "root").pipe(
      Effect.as(true),
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () => Effect.succeed(false),
      }),
      Effect.forkChild,
    )
    yield* TestClock.adjust(limit)
    return yield* Fiber.join(fiber)
  })

describe("stopSessionTree", () => {
  it("stops descendants at any depth, also below an idle parent, and no other session", () =>
    run(
      Effect.gen(function* () {
        const running = new Set(["grandchild", "other", "otherChild"])
        const { api, interrupts } = fakeServer(family, running)
        expect(yield* stopsWithin(api, "10 seconds")).toBe(true)
        expect(interrupts).toEqual(["grandchild"])
        expect([...running]).toEqual(["other", "otherChild"])
      }),
    ))

  it("interrupts a parent that a cancelled subagent wakes after a delay", () =>
    run(
      Effect.gen(function* () {
        const running = new Set(["root", "child"])
        const wakes: string[] = []
        const { api, interrupts } = fakeServer(family, running, (id) => {
          running.delete(id)
          if (id === "child") wakes.push("root")
        })
        let idleReads = 0
        const delayed: SessionTreeApi = {
          ...api,
          active: Effect.sync(() => {
            // Report idle a few times before the cancellation starts a turn.
            if (running.size === 0 && wakes.length > 0 && ++idleReads > 3)
              running.add(wakes.pop() ?? "")
            return [...running]
          }),
        }
        expect(yield* stopsWithin(delayed, "10 seconds")).toBe(true)
        expect(interrupts).toEqual(["root", "child", "root"])
        expect(running.size).toBe(0)
      }),
    ))

  it("does not finish while a session ignores the interrupt or cannot be attributed", () =>
    run(
      Effect.gen(function* () {
        const stuck = fakeServer(family, new Set(["child"]), () => {})
        expect(yield* stopsWithin(stuck.api, "10 seconds")).toBe(false)
        const unknown = fakeServer(family, new Set(["mystery"]))
        expect(yield* stopsWithin(unknown.api, "10 seconds")).toBe(false)
        expect(unknown.interrupts).toEqual([])
      }),
    ))

  it("verifies without interrupting", () =>
    run(
      Effect.gen(function* () {
        const { api, interrupts } = fakeServer(family, new Set(["grandchild"]))
        const error = yield* verifySessionTreeIdle(api, "root").pipe(
          Effect.flip,
        )
        expect(error.message).toContain("subagent sessions are still running")
        yield* verifySessionTreeIdle(api, "other")
        expect(yield* runningInTree(api, "child")).toEqual(["grandchild"])
        expect(interrupts).toEqual([])
      }),
    ))
})
