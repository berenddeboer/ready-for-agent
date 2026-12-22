import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import {
  makeQueuedPromptClient,
  reconcileQueuedPrompt,
  runQueuedPrompt,
} from "../src/lib/queued-prompt.js"
import {
  failedIdle,
  operatorMessage,
  promptReplyCases,
  tools,
} from "./prompt-reply-fixture.js"
import { expect, spyOn, test } from "bun:test"

const completedReply = {
  type: "assistant",
  finish: "stop",
  time: { created: 3, completed: 4 },
  content: [{ type: "text", text: "Resumed successfully" }],
}
const interruptedIdle = { type: "idle", outcome: "interrupted" }
const unrelated = [
  { type: "user", id: "msg_unrelated" },
  { ...completedReply, content: [{ type: "text", text: "Different reply" }] },
]

test.each([
  [
    "a completed reply before interrupted idle",
    [completedReply, interruptedIdle],
    false,
    "reply",
  ],
  [
    "a truncated reply before interrupted idle",
    [{ ...completedReply, finish: "length" }, interruptedIdle],
    false,
    "no reply",
  ],
  [
    "an ambiguous reply after truncation",
    [{ ...completedReply, finish: "length" }, ...unrelated, interruptedIdle],
    false,
    "could not attribute the reply",
  ],
  [
    "a completed steered reply before idle",
    [
      tools,
      operatorMessage,
      completedReply,
      { type: "idle", outcome: "succeeded" },
    ],
    false,
    "reply",
  ],
  [
    "a completed steered reply followed by failed idle",
    [tools, operatorMessage, completedReply, failedIdle],
    false,
    "no reply",
  ],
  [
    "a completed steered reply followed by successful idle with an error",
    [
      tools,
      operatorMessage,
      completedReply,
      { ...failedIdle, outcome: "succeeded" },
    ],
    false,
    "no reply",
  ],
  [
    "a completed steered reply before a later exchange without idle",
    [tools, operatorMessage, completedReply, ...unrelated],
    true,
    "reply",
  ],
  [
    "an active steered execution without a final answer",
    [tools, operatorMessage],
    true,
    "still running",
  ],
  [
    "a steered execution interrupted before unrelated success",
    [tools, operatorMessage, interruptedIdle, ...unrelated],
    false,
    "no reply",
  ],
] as const)("reconciles %s", async (_scenario, messages, active, expected) => {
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
        return Response.json({ data: active ? { [sessionId]: {} } : {} })
      }
      if (request.method === "GET" && pathname.endsWith("/export")) {
        return Response.json({
          data: {
            info: { id: sessionId },
            messages: [{ type: "user", id: promptId }, ...messages],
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
    const reconcile = reconcileQueuedPrompt(client, sessionId, promptId)
    if (expected === "reply") {
      expect(await Effect.runPromise(reconcile)).toEqual({
        sessionId,
        completedAt: 4,
        assistantText: "Resumed successfully",
        precedingAssistantText: messages.some((message) => message === tools)
          ? "Pushing the fix."
          : "",
      })
    } else if (expected === "no reply") {
      expect(await Effect.runPromise(reconcile)).toBeUndefined()
    } else {
      const error = await Effect.runPromise(reconcile.pipe(Effect.flip))
      expect(error.message).toContain(expected)
      expect(error.message).not.toContain("Different reply")
    }
  } finally {
    await server.stop(true)
  }
})

test.each(["msg_saved", "msg_other"])(
  "only a recorded cancellation of the queued Resume proves non-delivery: %s",
  async (inboxID) => {
    const sessionID = "ses_resume"
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url)
        if (pathname.endsWith("/inbox")) return Response.json({ data: [] })
        if (pathname.endsWith("/active")) return Response.json({ data: {} })
        if (pathname.endsWith("/export"))
          return Response.json({
            data: { info: { id: sessionID }, messages: [] },
          })
        if (pathname.endsWith("/log")) {
          const events = [
            { type: "session.inbox.cancelled", data: { sessionID, inboxID } },
            { type: "log.synced", aggregateID: sessionID },
          ]
          return new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            {
              headers: { "Content-Type": "text/event-stream" },
            },
          )
        }
        return new Response(null, { status: 404 })
      },
    })
    try {
      const client = makeQueuedPromptClient({
        baseUrl: server.url.origin,
        cwd: "/tmp",
      })
      const reconcile = reconcileQueuedPrompt(client, sessionID, "msg_saved")
      if (inboxID === "msg_saved") {
        expect(await Effect.runPromise(reconcile)).toBe(
          "cancelled_before_delivery",
        )
      } else {
        const error = await Effect.runPromise(reconcile.pipe(Effect.flip))
        expect(error.message).toContain("could not be verified")
      }
    } finally {
      await server.stop(true)
    }
  },
)

const queuedResumeFixture = (
  waitStatus = 204,
  settledMessages?: ReadonlyArray<unknown>,
  activeMessages: ReadonlyArray<unknown> = [],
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
      if (action === "active")
        return Response.json({ data: finished ? {} : { [sessionId]: {} } })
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
                : activeMessages),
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

test("keeps the attribution diagnostic when a rejected wait leaves ownership unclear", async () => {
  const fixture = queuedResumeFixture(401, undefined, unrelated)
  try {
    const error = await Effect.runPromise(fixture.run.pipe(Effect.flip))
    expect(error.message).toContain("could not wait for the session")
    expect(error.message).toContain("could not attribute the reply")
    expect(error.message).not.toContain("Different reply")
    expect(fixture.requests).not.toContain("interrupt")
  } finally {
    await fixture.close()
  }
})

test("interrupts the steered turn when the step deadline expires", async () => {
  const fixture = queuedResumeFixture(204, undefined, [tools, operatorMessage])
  try {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const turn = yield* Effect.forkChild(fixture.run.pipe(Effect.flip))
        yield* Effect.promise(() => fixture.waitStarted)
        yield* TestClock.adjust("6 minutes")
        // The stop polls a real server between sleeps on the test clock.
        yield* TestClock.adjust("100 millis").pipe(
          Effect.andThen(Effect.promise(() => Bun.sleep(5))),
          Effect.forever,
          Effect.forkChild,
        )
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

test("approves only the queued tool when steered before and during its permission wait", async () => {
  const sessionId = "ses_permission_replay"
  const approvals: string[] = []
  const approved = Promise.withResolvers<void>()
  const time = { created: 5, completed: 5 }
  const operatorPrompt = { id: "operator", type: "user", time }
  const operatorStep = { id: "operator-step", type: "assistant", time }
  const harnessStep = {
    id: "harness-step",
    type: "assistant",
    time: { created: time.created },
    content: [{ type: "tool", state: { status: "running" } }],
  }
  const steering = [
    { ...tools, time },
    { ...operatorMessage, time },
  ]
  const whileBlocked = { ...operatorMessage, id: "msg_while_blocked", time }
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
            {
              id: "harness-permission",
              source: { messageID: harnessStep.id },
            },
          ],
        })
      }
      if (pathname.endsWith("/message")) {
        if (searchParams.get("type") === "user") {
          return Response.json({ data: [harnessPrompt], cursor: {} })
        }
        if (!searchParams.has("cursor")) {
          return Response.json({
            data: [whileBlocked, harnessStep, ...steering.toReversed()],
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
              ...steering,
              { ...tools, id: harnessStep.id, time },
              whileBlocked,
              {
                ...completedReply,
                time,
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

test.each([204, 503])(
  "reports submission failure and keeps the unconfirmed stop record (cancel %i)",
  async (cancelStatus) => {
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
          return new Response(null, { status: cancelStatus })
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
      expect(error.message).toContain(
        "Could not confirm queued Implement Resume",
      )
      expect(error.message).toContain(
        "Retry can check the original prompt again",
      )
      expect(submittedId).toBeDefined()
      expect(cancelledId).toBe(submittedId)
      expect([submissions, stopsRecorded, stopsCleared]).toEqual([1, 1, 0])
    } finally {
      await server.stop(true)
    }
  },
)
