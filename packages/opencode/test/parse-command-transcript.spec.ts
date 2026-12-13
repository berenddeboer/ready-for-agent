import { Effect } from "effect"
import {
  parseCommandTranscript,
  promptDigest,
  readPromptExecution,
  retainedPrompts,
} from "../src/lib/parse-command-transcript.js"
import { describe, expect, it } from "bun:test"

const startedAfterMs = 1_000

it("follows only the submitted turn's completed shell work and retains all earlier marker attempts", async () => {
  const prompt = { type: "user", text: "Investigate" }
  const stop = (text: string) => ({
    type: "assistant",
    finish: "stop",
    time: { completed: 2 },
    content: [{ type: "text", text }],
  })
  const commit = {
    ...stop("starting"),
    finish: "tool-calls",
    content: [
      {
        type: "tool",
        name: "shell",
        state: {
          status: "completed",
          metadata: { status: "running", shellID: "sh_commit" },
        },
      },
    ],
  }
  const idle = { type: "idle", outcome: "succeeded" }
  const notice = (id: string) => ({
    type: "synthetic",
    metadata: {
      source: "shell",
      state: "completed",
      shellID: id,
      jobID: id,
      exit: 0,
    },
  })
  const completion = notice("sh_commit")
  const progress = stop("Waiting for pre-commit.")
  const marker = "READY_FOR_AGENT_RESULT: CHECKS_TRIGGERED"
  const resumed = [{ ...stop("Pushing."), finish: "tool-calls" }, stop(marker)]
  const steering = { type: "user", text: "Keep the PR updated." }
  const execution = (...messages: unknown[]) =>
    Effect.runPromise(
      readPromptExecution({
        sessionId: "ses_pr",
        submittedPrompt: prompt.text,
        hasBackgroundResult: (text) => /^READY_FOR_AGENT_RESULT/im.test(text),
        transcript: {
          info: { id: "ses_pr" },
          messages: [prompt, commit, ...messages],
        },
      }),
    )
  const read = async (...messages: unknown[]) =>
    (await execution(...messages)).outcome
  for (const after of [
    [],
    [completion, ...resumed],
    [notice("sh_other"), ...resumed, idle],
    [completion, steering, stop(marker), idle],
    [
      {
        ...completion,
        metadata: { ...completion.metadata, state: "cancelled" },
      },
      ...resumed,
      idle,
    ],
    [
      { type: "user", text: "Later conversation" },
      completion,
      ...resumed,
      idle,
    ],
    [
      completion,
      stop("Background tests passed."),
      { type: "user", text: "Later conversation" },
      stop(marker),
      idle,
    ],
  ]) {
    expect(await read(progress, idle, ...after)).toMatchObject({
      kind: "reply",
      reply: { assistantText: "Waiting for pre-commit." },
    })
  }
  const direct = { ...stop(marker), time: { completed: 5 } }
  expect(await execution(progress, idle, completion, direct, idle)).toEqual({
    kind: "found",
    settlement: "idle",
    outcome: {
      kind: "reply",
      completedAt: 5,
      reply: {
        assistantText: marker,
        precedingAssistantText: "Waiting for pre-commit.",
      },
    },
  })
  for (const continuation of [
    [{ ...stop("Checking the replacement"), finish: "length" }, stop(marker)],
    [resumed[0], steering, stop(marker)],
    [resumed[0], notice("sh_other"), stop(marker)],
    [stop(marker), steering, stop("Unrelated reply")],
    [stop(marker), notice("sh_other"), stop("Unrelated report")],
  ]) {
    expect(
      await read(progress, idle, completion, ...continuation, idle),
    ).toMatchObject({
      kind: "reply",
      reply: {
        assistantText: marker,
        precedingAssistantText: expect.stringContaining(
          "Waiting for pre-commit.",
        ),
      },
    })
  }
  for (const summary of [
    [stop("Tests passed.")],
    [resumed[0], stop("Tests passed.")],
  ]) {
    expect(
      await read(stop(marker), idle, completion, ...summary, idle),
    ).toMatchObject({
      kind: "reply",
      reply: { assistantText: marker, precedingAssistantText: "" },
    })
  }
  const malformed = "READY_FOR_AGENT_RESULT CHECKS_TRIGGERED"
  expect(
    await read(progress, idle, completion, stop(malformed), idle),
  ).toMatchObject({
    kind: "reply",
    reply: { assistantText: malformed },
  })
  for (const outcome of ["failed", "interrupted", "cancelled"]) {
    const failed = { ...idle, outcome }
    const error = { type: "provider.transport", message: "Later failure" }
    expect(
      await read(
        progress,
        idle,
        completion,
        ...resumed,
        steering,
        { ...stop(""), finish: "error", error },
        { ...failed, error },
      ),
    ).toMatchObject({ kind: "reply", reply: { assistantText: marker } })
    expect(
      await read(stop(marker), idle, completion, resumed[0], failed),
    ).toMatchObject({
      kind: "reply",
      reply: { assistantText: marker, precedingAssistantText: "" },
    })
    for (const settlement of [failed, { ...failed, error }]) {
      expect(
        await read(progress, idle, completion, ...resumed, settlement),
      ).toMatchObject({
        kind: "reply",
        reply: {
          assistantText: "Waiting for pre-commit.",
          precedingAssistantText: "",
        },
      })
    }
    expect(
      await read(progress, failed, completion, ...resumed, idle),
    ).toBeUndefined()
  }
  const earlier = "READY_FOR_AGENT_RESULT: PROCESSED"
  expect(
    await read(
      stop(earlier),
      idle,
      completion,
      { ...stop(malformed), finish: "tool-calls" },
      stop("Tests passed."),
      idle,
    ),
  ).toMatchObject({
    kind: "reply",
    reply: { precedingAssistantText: expect.stringContaining(malformed) },
  })
  expect(
    await read(stop(earlier), idle, completion, ...resumed, idle),
  ).toMatchObject({
    kind: "reply",
    reply: {
      assistantText: marker,
      precedingAssistantText: expect.stringContaining(earlier),
    },
  })
})

it("retains instructions through steering only during ongoing tool work", () => {
  const info = { id: "ses_pr" }
  const prompt = {
    type: "user",
    text: "[Ready for Agent turn abc]\n\nInstructions",
  }
  const steering = { type: "user", text: "Inspect the latest review." }
  const stop = {
    type: "assistant",
    finish: "stop",
    content: [],
    time: { completed: 1 },
  }
  const idle = { type: "idle", outcome: "succeeded" }
  const read = (...steps: unknown[]) =>
    retainedPrompts({ info, messages: [prompt, ...steps] }, info.id)

  for (const tool of [
    { ...stop, finish: "tool-calls" },
    { ...stop, content: [{ type: "tool", executed: false }] },
  ]) {
    expect(read(tool, steering, stop, idle)).toEqual(["Instructions"])
    expect(read(tool, steering, stop, { ...idle, outcome: "failed" })).toEqual(
      [],
    )
    expect(read(tool, stop, steering, stop, idle)).toEqual([])
  }
})

it("uses only retained instructions in the expected session after compaction", () => {
  const info = { id: "ses_pr" }
  const user = {
    id: "prompt",
    type: "user",
    text: "[Ready for Agent turn abc]\n\nInstructions",
  }
  const messages = [
    user,
    { type: "compaction", metadata: { keepID: user.id } },
    { type: "idle", outcome: "succeeded" },
  ]
  expect(retainedPrompts({ info, messages }, info.id)).toEqual(["Instructions"])
  expect(retainedPrompts({ info, messages }, "ses_other")).toEqual([])
  expect(
    retainedPrompts(
      { info, messages: [...messages, { type: "compaction" }] },
      info.id,
    ),
  ).toEqual([])
})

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
