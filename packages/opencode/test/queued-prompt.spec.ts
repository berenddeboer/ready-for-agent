import { Effect } from "effect"
import {
  makeQueuedPromptClient,
  runQueuedPrompt,
} from "../src/lib/queued-prompt.js"
import { expect, test } from "bun:test"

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
