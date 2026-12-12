import { Effect } from "effect"
import {
  parseCommandTranscript,
  promptDigest,
  readPromptExecution,
} from "../src/lib/parse-command-transcript.js"
import { describe, expect, it } from "bun:test"

const startedAfterMs = 1_000

it("recovers the exact submitted stop, never tool progress or a later reply", async () => {
  const user = { type: "user", text: "[Ready for Agent turn 1]\n\nImplement" }
  const later = { type: "user", text: "[Ready for Agent turn 2]\n\nImplement" }
  const assistant = (text: string, finish = "stop") => ({
    type: "assistant",
    time: { completed: 1 },
    finish,
    content: [{ type: "text", text }],
  })
  const read = (...messages: unknown[]) =>
    Effect.runPromise(
      readPromptExecution({
        sessionId: "ses_original",
        promptDigest: promptDigest(user.text),
        transcript: { info: { id: "ses_original" }, messages },
      }),
    )
  const progress = assistant("working", "tool-calls")
  expect(
    (
      await read(
        user,
        progress,
        assistant("done"),
        later,
        assistant("unrelated"),
      )
    ).outcome,
  ).toEqual({
    kind: "reply",
    completedAt: 1,
    reply: { assistantText: "done", precedingAssistantText: "working" },
  })
  expect(
    (
      await read(
        user,
        progress,
        { type: "idle" },
        later,
        assistant("unrelated"),
      )
    ).outcome,
  ).toBeUndefined()
  expect((await read(later, assistant("unrelated"))).kind).toBe("missing")
  await expect(read(user, user, assistant("ambiguous"))).rejects.toThrow(
    "appears more than once",
  )
  await expect(read(user, later, assistant("unrelated"))).rejects.toThrow(
    "could not attribute",
  )
})

describe("parseCommandTranscript", () => {
  it("returns a nested subagent result and ignores earlier session text", () => {
    const transcript = JSON.stringify({
      data: {
        messages: [
          {
            type: "assistant",
            time: { created: 100 },
            content: [
              { type: "text", text: "READY_FOR_AGENT_RESULT: REVIEW_FIXED" },
            ],
          },
          {
            type: "synthetic",
            time: { created: 2_000 },
            text: '<subagent sessionID="ses_child" state="completed" description="review">\nREADY_FOR_AGENT_RESULT: REVIEW_CLEAN\n</subagent>',
          },
        ],
      },
    })

    expect(
      parseCommandTranscript({
        transcript,
        command: "/review",
        startedAfterMs,
      }),
    ).toBe("READY_FOR_AGENT_RESULT: REVIEW_CLEAN")
  })

  it("prefers a matching task result over a later parent summary", () => {
    const transcript = JSON.stringify({
      messages: [
        {
          type: "assistant",
          time: { created: 2_000 },
          content: [
            {
              type: "tool",
              state: {
                status: "completed",
                input: { command: "review" },
                content: [
                  {
                    type: "text",
                    text: "<task_result>\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium\n</task_result>",
                  },
                ],
              },
            },
            {
              type: "text",
              text: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            },
          ],
        },
      ],
    })

    expect(
      parseCommandTranscript({
        transcript,
        command: "review",
        startedAfterMs,
      }),
    ).toBe("READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium")
  })
})
