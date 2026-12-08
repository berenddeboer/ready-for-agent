import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import {
  makeQueuedPromptClient,
  reconcileQueuedPrompt,
  runQueuedPrompt,
} from "../src/lib/queued-prompt.js"
import { promptReplyCases } from "./prompt-reply-fixture.js"
import { expect, spyOn, test } from "bun:test"

test.each([
  ["a finished reply", "stop", false, "Resumed successfully"],
  ["a truncated reply", "length", false, undefined],
  ["a truncated reply and a later user turn", "length", true, undefined],
] as const)(
  "reconciles %s followed by an interrupted idle",
  async (_scenario, finish, laterUserTurn, expectedReply) => {
    const sessionId = "ses_interrupted_resume"
    const promptId = "msg_saved_resume"
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url)
        if (request.method === "GET" && pathname.endsWith("/inbox")) {
          return Response.json({ data: [] })
        }
        if (request.method === "GET" && pathname.endsWith("/active")) {
          return Response.json({ data: {} })
        }
        if (request.method === "GET" && pathname.endsWith("/export")) {
          return Response.json({
            data: {
              info: { id: sessionId },
              messages: [
                { type: "user", id: promptId },
                {
                  type: "assistant",
                  finish,
                  time: { created: 1, completed: 2 },
                  content: [{ type: "text", text: "Resumed successfully" }],
                },
                ...(laterUserTurn
                  ? [
                      { type: "user", id: "msg_later" },
                      {
                        type: "assistant",
                        finish: "stop",
                        time: { created: 3, completed: 4 },
                        content: [{ type: "text", text: "A different reply" }],
                      },
                    ]
                  : []),
                { type: "idle", outcome: "interrupted" },
              ],
            },
          })
        }
        return new Response(null, { status: 404 })
      },
    })
    try {
      const client = makeQueuedPromptClient({
        baseUrl: server.url.origin,
        cwd: "/tmp",
      })
      const result = await Effect.runPromise(
        reconcileQueuedPrompt(client, sessionId, promptId),
      )
      expect(result).toEqual(
        expectedReply === undefined
          ? undefined
          : {
              sessionId,
              assistantText: expectedReply,
              precedingAssistantText: "",
            },
      )
    } finally {
      await server.stop(true)
    }
  },
)

const queuedResumeFixture = (
  waitStatus = 204,
  settledMessages?: ReadonlyArray<unknown>,
) => {
  const sessionId = "ses_resume_wait"
  const requests: string[] = []
  const waitStarted = Promise.withResolvers<void>()
  const waitFinished = Promise.withResolvers<void>()
  const time = { created: 5, completed: 5 }
  let promptId: string | undefined
  let finished = false
  const finish = () => {
    finished = true
    waitFinished.resolve()
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const action = new URL(request.url).pathname.split("/").at(-1)
      if (action === "permission") return Response.json({ data: [] })
      requests.push(request.method === "DELETE" ? "cancel" : (action ?? ""))
      if (action === "prompt") {
        const body: unknown = await request.json()
        if (
          typeof body !== "object" ||
          body === null ||
          !("id" in body) ||
          typeof body.id !== "string"
        ) {
          return new Response(null, { status: 400 })
        }
        promptId = body.id
        return Response.json({ data: { id: promptId, delivery: "queue" } })
      }
      if (action === "wait") {
        waitStarted.resolve()
        if (waitStatus === 204) await waitFinished.promise
        return new Response(null, { status: waitStatus })
      }
      if (action === "interrupt") {
        finish()
        return Response.json({ interrupted: true })
      }
      if (action === "export") {
        return Response.json({
          data: {
            info: { id: sessionId },
            messages: [
              { id: promptId, type: "user", time },
              ...(finished
                ? (settledMessages ?? [
                    {
                      type: "assistant",
                      finish: "stop",
                      time,
                      content: [{ type: "text", text: "Resumed successfully" }],
                    },
                    { type: "idle", time },
                  ])
                : []),
            ],
          },
        })
      }
      return new Response(null, { status: 204 })
    },
  })

  return {
    requests,
    waitStarted: waitStarted.promise,
    finish,
    run: runQueuedPrompt({
      client: makeQueuedPromptClient({
        baseUrl: server.url.origin,
        cwd: "/tmp",
      }),
      target: { sessionId, serverKey: "fixture" },
      prompt: "Resume",
      cwd: "/tmp",
      model: "fixture/model",
      thinkingLevel: null,
      timeout: "6 minutes",
    }),
    close: async () => {
      finish()
      await server.stop(true)
    },
  }
}

test.each(promptReplyCases)(
  "scopes queued HTTP output: $name",
  async ({ messages, expected }) => {
    const fixture = queuedResumeFixture(204, messages)
    try {
      fixture.finish()
      const outcome = await Effect.runPromise(fixture.run.pipe(Effect.result))
      expect(fixture.requests).toEqual(["model", "prompt", "wait", "export"])
      expect(outcome).toMatchObject(
        "_tag" in expected ? { failure: expected } : { success: expected },
      )
    } finally {
      await fixture.close()
    }
  },
)

test("reattaches after a wait transport error without resubmitting or interrupting", async () => {
  const fixture = queuedResumeFixture()
  const fetch = globalThis.fetch
  let waits = 0
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    (url, init) => {
      if (String(url).endsWith("/wait")) {
        waits++
        if (waits === 1)
          return Promise.reject(new TypeError("Connection closed"))
      }
      return fetch(url, init)
    },
  )

  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const turn = yield* Effect.forkChild(fixture.run)
        yield* Effect.promise(() => fixture.waitStarted)
        fixture.finish()
        return yield* Fiber.join(turn)
      }),
    )
    expect(result.assistantText).toBe("Resumed successfully")
    expect(waits).toBe(2)
    expect(fixture.requests).toEqual(["model", "prompt", "wait", "export"])
  } finally {
    transport.mockRestore()
    await fixture.close()
  }
})

test("allows an idle wait past five minutes within the step deadline", async () => {
  const fixture = queuedResumeFixture()
  const transport = spyOn(globalThis, "fetch")
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const turn = yield* Effect.forkChild(fixture.run)
        yield* Effect.promise(() => fixture.waitStarted)
        yield* TestClock.adjust("5 minutes")
        yield* TestClock.adjust("1 second")
        // Effect's clock does not control Bun's native fetch idle timer.
        const waits = transport.mock.calls.filter(([url]) =>
          String(url).endsWith("/wait"),
        )
        expect(waits.map(([, init]) => init?.timeout)).toEqual([false])
        fixture.finish()
        return yield* Fiber.join(turn)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(result.assistantText).toBe("Resumed successfully")
    expect(fixture.requests).toEqual(["model", "prompt", "wait", "export"])
  } finally {
    transport.mockRestore()
    await fixture.close()
  }
})

test("reports a rejected wait without interrupting the delivered turn", async () => {
  const fixture = queuedResumeFixture(401)
  try {
    const error = await Effect.runPromise(fixture.run.pipe(Effect.flip))
    expect(error.message).toContain("could not wait for the session")
    expect(error.message).toContain("Could not confirm queued Implement Resume")
    expect(fixture.requests).toEqual([
      "model",
      "prompt",
      "wait",
      "cancel",
      "export",
    ])
  } finally {
    await fixture.close()
  }
})

test("interrupts the delivered turn when the step deadline expires", async () => {
  const fixture = queuedResumeFixture()
  try {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const turn = yield* Effect.forkChild(fixture.run.pipe(Effect.flip))
        yield* Effect.promise(() => fixture.waitStarted)
        yield* TestClock.adjust("6 minutes")
        return yield* Fiber.join(turn)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(error).toMatchObject({
      _tag: "AgentBackendTimeoutError",
      timeoutMs: 360_000,
    })
    expect(fixture.requests).toEqual([
      "model",
      "prompt",
      "wait",
      "cancel",
      "export",
      "interrupt",
      "wait",
    ])
  } finally {
    await fixture.close()
  }
})

test("approves only the queued turn's permission when messages share a timestamp", async () => {
  const sessionId = "ses_permission_replay"
  const approvals: string[] = []
  const approved = Promise.withResolvers<void>()
  const time = { created: 5, completed: 5 }
  const operatorPrompt = { id: "operator", type: "user", time }
  const operatorStep = { id: "operator-step", type: "assistant", time }
  const harnessStep = { id: "harness-step", type: "assistant", time }
  let promptId = ""
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url)
      const harnessPrompt = { id: promptId, type: "user", time }
      if (pathname.endsWith("/prompt")) {
        const body = await request.json()
        promptId = body.id
        return Response.json({ data: { id: promptId, delivery: "queue" } })
      }
      if (pathname.endsWith("/permission")) {
        return Response.json({
          data: [
            {
              id: "operator-permission",
              source: { messageID: operatorStep.id },
            },
            { id: "harness-permission", source: { messageID: harnessStep.id } },
          ],
        })
      }
      if (pathname.endsWith("/message")) {
        if (searchParams.get("type") === "user") {
          return Response.json({ data: [harnessPrompt], cursor: {} })
        }
        if (!searchParams.has("cursor")) {
          return Response.json({
            data: [harnessStep],
            cursor: { next: "older" },
          })
        }
        return Response.json({
          data: [harnessPrompt, operatorStep, operatorPrompt],
          cursor: {},
        })
      }
      if (pathname.endsWith("/message/harness-step")) {
        return Response.json({ data: harnessStep })
      }
      if (pathname.endsWith("/message/operator-step")) {
        return Response.json({ data: operatorStep })
      }
      if (pathname.endsWith("/reply")) {
        approvals.push(pathname.split("/").at(-2) ?? "")
        approved.resolve()
      }
      if (pathname.endsWith("/wait") && approvals.length === 0) {
        await approved.promise
      }
      if (pathname.endsWith("/export")) {
        return Response.json({
          data: {
            info: { id: sessionId },
            messages: [
              operatorPrompt,
              operatorStep,
              harnessPrompt,
              {
                ...harnessStep,
                finish: "stop",
                content: [{ type: "text", text: "Which migration?" }],
              },
              { type: "idle", time },
            ],
          },
        })
      }
      return new Response(null, { status: 204 })
    },
  })

  try {
    const result = await Effect.runPromise(
      runQueuedPrompt({
        client: makeQueuedPromptClient({
          baseUrl: server.url.origin,
          cwd: "/tmp",
        }),
        target: { sessionId, serverKey: "fixture" },
        prompt: "Resume",
        cwd: "/tmp",
        model: "fixture/model",
        thinkingLevel: null,
        timeout: "2 seconds",
      }),
    )
    expect(result.assistantText).toBe("Which migration?")
    expect(approvals).toEqual(["harness-permission"])
  } finally {
    approved.resolve()
    await server.stop(true)
  }
})

test("reports submission failure alongside unconfirmed stop and keeps the stop record", async () => {
  const sessionId = "ses_submission_failure"
  let submissions = 0
  let stopsRecorded = 0
  let stopsCleared = 0
  let cancelledId: string | undefined
  let submittedId: string | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname.endsWith("/model")) {
        return new Response(null, { status: 204 })
      }
      if (pathname.endsWith("/prompt")) {
        submissions++
        const body: unknown = await request.json()
        if (
          typeof body === "object" &&
          body !== null &&
          "id" in body &&
          typeof body.id === "string"
        ) {
          submittedId = body.id
        }
        return new Response(null, { status: 503 })
      }
      if (request.method === "DELETE" && pathname.includes("/inbox/")) {
        cancelledId = pathname.split("/").at(-1)
        return new Response(null, { status: 204 })
      }
      if (pathname.endsWith("/export")) {
        return Response.json({
          data: { info: { id: sessionId }, messages: [] },
        })
      }
      return new Response(null, { status: 404 })
    },
  })

  try {
    const error = await Effect.runPromise(
      runQueuedPrompt({
        client: makeQueuedPromptClient({
          baseUrl: server.url.origin,
          cwd: "/tmp",
        }),
        target: { sessionId, serverKey: "fixture" },
        track: {
          started: () =>
            Effect.sync(() => {
              stopsRecorded += 1
            }),
          stopped: () =>
            Effect.sync(() => {
              stopsCleared += 1
            }),
        },
        prompt: "Resume",
        cwd: "/tmp",
        model: "fixture/model",
        thinkingLevel: null,
        timeout: "2 seconds",
      }).pipe(Effect.flip),
    )
    expect(error.message).toContain("could not submit the queued prompt")
    expect(error.message).toContain("Could not confirm queued Implement Resume")
    expect(submittedId).toBeDefined()
    expect(cancelledId).toBe(submittedId)
    expect([submissions, stopsRecorded, stopsCleared]).toEqual([1, 1, 0])
  } finally {
    await server.stop(true)
  }
})
