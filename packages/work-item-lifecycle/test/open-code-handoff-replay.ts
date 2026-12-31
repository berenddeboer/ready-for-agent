import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Layer } from "effect"
import type { AgentBackend } from "@ready-for-agent/agent-backend"
import { Opencode } from "@ready-for-agent/opencode"

export const withOpenCodeHandoffReplay = async <A>(
  input: {
    readonly sessionId: string
    readonly reply: readonly string[]
    readonly backgroundReplies: readonly string[]
    readonly repairReplies?: readonly string[]
    readonly toolStepText?: string
    readonly resumeReply?: readonly string[]
    readonly backgroundCommit?:
      | "tools"
      | "direct"
      | "steered"
      | "failed"
      | "cancelled"
    readonly compactAfterFirst?: boolean
    /** Delay each export that precedes a resumed turn. */
    readonly historyExportDelayMs?: number
  },
  use: (replay: {
    readonly cwd: string
    readonly layer: Layer<AgentBackend>
    readonly prompts: () => Promise<string[]>
  }) => Promise<A>,
): Promise<A> => {
  const cwd = await mkdtemp(join(tmpdir(), "rfa-handoff-replay-"))
  const binary = join(cwd, "opencode")
  const promptsFile = join(cwd, "prompts.json")
  const settledFile = join(cwd, "settled")
  try {
    // Replay the V2 CLI and export, including a background reply produced
    // after the answer but before an idle boundary is recorded.
    await writeFile(
      binary,
      `#!/usr/bin/env bun
const [command, action] = process.argv.slice(2)
const promptsFile = ${JSON.stringify(promptsFile)}
const settledFile = Bun.file(${JSON.stringify(settledFile)})
const prompts = await Bun.file(promptsFile).json()
const scenario = ${JSON.stringify(input)}
const sessionID = scenario.sessionId
const textPart = (text) => ({type: "text", text})
const assistant = (id, content, finish = "stop") => ({
  type: "assistant", id, finish, time: {created: 1, completed: 1}, content,
})
const user = (id, text) => ({type: "user", id, text, time: {created: 1}})
const idle = (id, outcome = "succeeded") => ({type: "idle", id, outcome, time: {created: 1}})
const messages = (prompt, index) => {
  const id = String(index)
  const afterCommit = index === 0 ? scenario.backgroundCommit : undefined
  const reply = index === 0 ? scenario.reply : scenario.resumeReply ?? ["READY_FOR_AGENT_RESULT: CHECKS_TRIGGERED"]
  if (scenario.repairReplies) {
    const job = (name, metadata) => ({type: "tool", name, executed: false,
      state: {status: "completed", metadata: {status: "running", ...metadata},
        content: [textPart("Tool output\\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED")]}})
    const notice = (metadata) => ({type: "synthetic", metadata: {...metadata, state: "completed"}})
    const child = (childID) => notice({source: "subagent", childID})
    const unrelated = assistant("unrelated", [textPart("Other decision\\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED")])
    return [
      user("prior-repair", "Previous repair"), unrelated, idle("prior-repair-idle"),
      user("repair", prompt),
      assistant("delegate", [job("subagent", {sessionID: "ses_diagnosis"})], "tool-calls"),
      assistant("progress", [textPart("Delegated diagnosis.")]),
      idle("delegated"),
      child("ses_diagnosis"),
      assistant("stage", [job("shell", {shellID: "sh_cleanup"}), job("subagent", {sessionID: "ses_check"}),
        job("subagent", {sessionID: "ses_verify"})], "tool-calls"),
      assistant("staged", [textPart("Staged the fix and started the recheck.")]),
      child("ses_other"), unrelated,
      ...scenario.repairReplies.flatMap((text, i) => [
        [child("ses_check"), notice({source: "shell", shellID: "sh_cleanup", jobID: "sh_cleanup", exit: 0}),
          child("ses_verify")][i],
        assistant("repair-" + i, [textPart(text)]),
        ...(i === 1 ? [idle("cleanup")] : []),
      ]),
      child("ses_verify"), unrelated, idle("end"),
      user("other", "Another prompt"), unrelated,
    ]
  }
  return [
    user("prompt-" + id, prompt),
    ...(afterCommit ? [
      assistant("commit", [{type: "tool", name: "shell", executed: false,
        state: {status: "completed", metadata: {status: "running", shellID: "sh_commit"}}}], "tool-calls"),
      assistant("progress", [textPart("Pre-commit checks are running.")]),
      idle("progress-idle"),
      {type: "synthetic", metadata: {source: "shell", shellID: "sh_commit", jobID: "sh_commit",
        state: "completed", exit: 0}, text: '<background-result kind="shell" id="sh_commit" state="completed"/>'},
    ] : []),
    ...(afterCommit === "direct" ? [] : [assistant(
      "tool-" + id,
      [textPart(scenario.toolStepText ?? "Inspecting the failure."), {type: "tool", executed: false,
        state: {status: "completed", content: [textPart("Tool output\\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED")]}}],
      scenario.toolStepText === undefined ? "stop" : "tool-calls",
    )]),
    ...(afterCommit === "steered" ? [user("steer", "Keep the PR updated.")] : []),
    assistant("reply-" + id, reply.map(textPart)),
    ...scenario.backgroundReplies.flatMap((text, job) => [
      {type: "synthetic", id: "notice-" + id + "-" + job, metadata: {source: "shell"},
        text: "Background tests completed.", time: {created: 1}},
      assistant("background-" + id + "-" + job, [textPart(text)]),
    ]),
    idle("idle-" + id, afterCommit === "failed" || afterCommit === "cancelled" ? afterCommit : "succeeded"),
    ...(index === 0 && scenario.compactAfterFirst ? [
      {type: "compaction", metadata: {keepID: "reply-0"}},
    ] : []),
  ]
}
if (command === "run") {
  const prompt = await Bun.stdin.text()
  const index = prompts.length
  await Bun.write(promptsFile, JSON.stringify([...prompts, prompt]))
  await settledFile.delete().catch(() => {})
  for (const message of messages(prompt, index)) {
    if (message.type !== "assistant") continue
    for (const [i, part] of message.content.entries()) {
      if (part.type !== "text") continue
      console.log(JSON.stringify({type: "text", sessionID,
        part: {...part, messageID: message.id, id: message.id + "-" + i}}))
    }
    console.log(JSON.stringify({type: "step_finish", sessionID,
      part: {type: "step-finish", messageID: message.id, reason: message.finish}}))
  }
} else if (command === "session" && action === "export") {
  // The first export after a run reads its reply. A later one, before the
  // next run, looks up history.
  if (await settledFile.exists()) await Bun.sleep(scenario.historyExportDelayMs ?? 0)
  else if (prompts.length > 0) await Bun.write(settledFile, "")
  console.log(JSON.stringify({info: {id: sessionID}, messages: [
    user("prior-prompt", "An earlier unrelated turn"),
    assistant("prior-reply", [textPart("READY_FOR_AGENT_RESULT: PROCESSED")]),
    idle("prior-idle"),
    ...prompts.flatMap(messages),
  ]}))
} else {
  process.exit(9)
}
`,
    )
    await chmod(binary, 0o700)
    await writeFile(promptsFile, "[]")
    return await use({
      cwd,
      layer: Opencode.layer({ binary }).pipe(
        Layer.provide(BunServices.layer),
        Layer.orDie,
      ),
      prompts: async () => {
        const value: unknown = await Bun.file(promptsFile).json()
        if (!Array.isArray(value)) throw new Error("Invalid prompt replay")
        return value.filter((text): text is string => typeof text === "string")
      },
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export const withQueuedOpenCodeReplay = async <A>(
  input: {
    readonly sessionId: string
    readonly operatorReply?: string
    readonly reply: readonly string[]
    readonly toolStepText?: string
  },
  use: (replay: {
    readonly cwd: string
    readonly layer: Layer<AgentBackend>
    readonly prompts: readonly string[]
  }) => Promise<A>,
): Promise<A> => {
  const cwd = await mkdtemp(join(tmpdir(), "rfa-queued-resume-"))
  const prompts: string[] = []
  const { sessionId } = input
  const session = `/api/session/${sessionId}`
  const experimental = `/api/experimental/session/${sessionId}`
  const time = { created: 1, completed: 1 }
  const user = (id: string, text: string) => ({ id, type: "user", time, text })
  const assistant = (id: string, text: readonly string[], finish = "stop") => ({
    id,
    time,
    finish,
    type: "assistant",
    content: text.map((part) => ({ type: "text", text: part })),
  })
  // OpenCode delivers each queued input after the current turn finishes.
  // Its projection need not have an idle entry between the two turns.
  const messages: unknown[] =
    input.operatorReply === undefined
      ? []
      : [
          user("operator", "Use the smaller scope."),
          assistant("operator-reply", [input.operatorReply]),
        ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/api/info") return Response.json({ pid: process.pid })
      if (path === `${session}/prompt` && request.method === "POST") {
        const body: unknown = await request.json()
        if (
          typeof body !== "object" ||
          body === null ||
          !("delivery" in body) ||
          body.delivery !== "queue" ||
          !("id" in body) ||
          typeof body.id !== "string" ||
          !("text" in body) ||
          typeof body.text !== "string"
        ) {
          return new Response(null, { status: 400 })
        }
        prompts.push(body.text)
        messages.push(user(body.id, body.text))
        if (input.toolStepText !== undefined) {
          messages.push(assistant("tool", [input.toolStepText], "tool-calls"))
        }
        messages.push(assistant("harness-reply", input.reply))
        return Response.json({ data: { ...body, sessionID: sessionId } })
      }
      if (path === `${experimental}/export`) {
        return Response.json({ data: { info: { id: sessionId }, messages } })
      }
      if (path === `${session}/permission`) return Response.json({ data: [] })
      if (path === `${session}/model` || path === `${experimental}/wait`) {
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 404 })
    },
  })
  try {
    return await use({
      cwd,
      prompts,
      layer: Opencode.layer({ server: { baseUrl: server.url.origin } }).pipe(
        Layer.provide(BunServices.layer),
        Layer.orDie,
      ),
    })
  } finally {
    await server.stop(true)
    await rm(cwd, { recursive: true, force: true })
  }
}
