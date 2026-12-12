import { createHash } from "node:crypto"
import { Effect } from "effect"
import { AgentBackendConfigError } from "@ready-for-agent/agent-backend"
import { normalizeCommandName } from "./parse-command-task-result.js"
import type { OpenCodeStructuredError } from "./parse-error-classification.js"

const taskResultFromOutput = (output: string): string | undefined => {
  const match = /<task_result>\s*([\s\S]*?)\s*<\/task_result>/i.exec(output)
  if (match === null) {
    return undefined
  }
  const text = match[1]?.trim() ?? ""
  return text.length > 0 ? text : undefined
}

const subagentText = (text: string): string | undefined => {
  const match = /<subagent\b[^>]*>\s*([\s\S]*?)\s*<\/subagent>/i.exec(text)
  if (match === null) {
    return undefined
  }
  const inner = match[1]?.trim() ?? ""
  return inner.length > 0 ? inner : undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const createdMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

const textFromContent = (content: unknown): string => {
  if (!Array.isArray(content)) {
    return ""
  }
  return content
    .flatMap((part) => {
      if (
        !isRecord(part) ||
        part.type !== "text" ||
        typeof part.text !== "string"
      ) {
        return []
      }
      const text = part.text.trim()
      return text.length > 0 ? [text] : []
    })
    .join("\n")
}

const commandTaskResult = (
  message: Record<string, unknown>,
  commandName: string,
): string | undefined => {
  if (message.type !== "assistant" || !Array.isArray(message.content)) {
    return undefined
  }
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== "tool") {
      continue
    }
    const state = part.state
    if (!isRecord(state) || state.status !== "completed") {
      continue
    }
    const input = state.input
    if (
      !isRecord(input) ||
      typeof input.command !== "string" ||
      normalizeCommandName(input.command) !== commandName
    ) {
      continue
    }
    const output = textFromContent(state.content)
    const result = taskResultFromOutput(output)
    if (result !== undefined) {
      return result
    }
  }
  return undefined
}

const presentText = (text: string): string | undefined => {
  const nested = subagentText(text)
  if (nested !== undefined) {
    return nested
  }
  const trimmed = text.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const messageText = (message: Record<string, unknown>): string | undefined => {
  if (message.type === "assistant") {
    const text = textFromContent(message.content)
    return text.length > 0 ? presentText(text) : undefined
  }
  if (
    (message.type === "synthetic" || message.type === "system") &&
    typeof message.text === "string"
  ) {
    return presentText(message.text)
  }
  return undefined
}

const messagesFromTranscript = (parsed: unknown): ReadonlyArray<unknown> => {
  if (Array.isArray(parsed)) {
    return parsed
  }
  if (!isRecord(parsed)) {
    return []
  }
  if (Array.isArray(parsed.messages)) {
    return parsed.messages
  }
  const data = parsed.data
  if (isRecord(data) && Array.isArray(data.messages)) {
    return data.messages
  }
  return []
}

export const parseCreatedSessionId = (stdout: string): string | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  const data = isRecord(parsed) && isRecord(parsed.data) ? parsed.data : parsed
  if (
    !isRecord(data) ||
    typeof data.id !== "string" ||
    !data.id.startsWith("ses")
  ) {
    return undefined
  }
  return data.id
}

const isStructuredError = (error: unknown): error is OpenCodeStructuredError =>
  isRecord(error) &&
  typeof error.type === "string" &&
  typeof error.message === "string"

type ReplyOutcome =
  | {
      readonly kind: "reply"
      readonly completedAt: number
      readonly reply: {
        readonly assistantText: string
        readonly precedingAssistantText: string
      }
    }
  | { readonly kind: "error"; readonly error: OpenCodeStructuredError }
  | { readonly kind: "pending-assistant"; readonly id: string }

type PromptExecution =
  | {
      readonly kind: "missing"
      readonly verifiedHistory: boolean
      readonly outcome?: never
    }
  | { readonly kind: "ambiguous"; readonly message: string }
  | {
      readonly kind: "found"
      readonly settlement: "idle" | "later-user" | "open"
      readonly outcome: ReplyOutcome | undefined
    }

const ambiguousUserMessage = {
  kind: "ambiguous",
  message:
    "OpenCode could not attribute the reply: another user message appeared without evidence it continued the submitted turn. Check the original session before retrying.",
} satisfies PromptExecution

export const promptDigest = (prompt: string) =>
  createHash("sha256").update(prompt).digest("hex")

/**
 * The export lists messages in projection order (not by message ID or time).
 * For queued submission the API accepts the user message ID. `run` does not
 * expose it, so use the unique prompt we sent on stdin.
 *
 * Step                              | Attribution
 * Tool work, then user messages     | Steering; keep looking for a stop.
 * Error, then another assistant     | Possible recovery within this turn.
 * Error, then a user                | Preserve the failure.
 * Stop without local tools          | Owns the reply, even before idle.
 * Incomplete or otherwise unclear   | Never borrow a later user's reply.
 *
 * Settlement describes the available evidence for cleanup and recovery:
 * idle ends the busy period, even if a later user already separated replies.
 */
const parsePromptReply = (
  input: {
    readonly transcript: unknown
    readonly sessionId: string
  } & (
    | { readonly submittedPrompt: string }
    | { readonly promptDigest: string }
    | { readonly submittedMessageId: string }
  ),
): PromptExecution => {
  let parsed = input.transcript
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return { kind: "missing", verifiedHistory: false }
    }
  }
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.info) ||
    parsed.info.id !== input.sessionId ||
    !Array.isArray(parsed.messages)
  ) {
    return { kind: "missing", verifiedHistory: false }
  }
  const messages = parsed.messages.filter(isRecord)
  const isSubmission = (message: Record<string, unknown>) =>
    message.type === "user" &&
    ("submittedMessageId" in input
      ? message.id === input.submittedMessageId
      : "promptDigest" in input
        ? typeof message.text === "string" &&
          promptDigest(message.text) === input.promptDigest
        : message.text === input.submittedPrompt)
  const start = messages.findIndex(isSubmission)
  if (start < 0) {
    // Only a readable user history from the expected session can establish
    // that a plain prompt was never submitted.
    return {
      kind: "missing",
      verifiedHistory:
        messages.length === parsed.messages.length &&
        messages.every(
          (message) =>
            typeof message.type === "string" &&
            (message.type !== "user" || typeof message.text === "string"),
        ),
    }
  }
  if (
    messages.some((message, index) => index > start && isSubmission(message))
  ) {
    return {
      kind: "ambiguous",
      message:
        "OpenCode could not attribute the reply: the submitted prompt appears more than once. Check the original session before retrying.",
    }
  }

  const afterPrompt = messages.slice(start + 1)
  const idleIndex = afterPrompt.findIndex((message) => message.type === "idle")
  const idle = afterPrompt[idleIndex]
  const steps = idleIndex < 0 ? afterPrompt : afterPrompt.slice(0, idleIndex)
  const found = (
    outcome?: ReplyOutcome,
    laterUser = false,
  ): PromptExecution => ({
    kind: "found",
    settlement: idle !== undefined ? "idle" : laterUser ? "later-user" : "open",
    outcome,
  })
  const followedByUser = (index: number) =>
    steps.slice(index + 1).some((message) => message.type === "user")
  const invalid = (index: number): PromptExecution =>
    followedByUser(index)
      ? ambiguousUserMessage
      : "promptDigest" in input
        ? {
            kind: "ambiguous",
            message:
              "OpenCode returned an incomplete or malformed Implement history. Check the original session before retrying.",
          }
        : found()

  const preceding: string[] = []
  let unrecoveredError: OpenCodeStructuredError | undefined
  let continuingTools = false
  for (const [index, message] of steps.entries()) {
    if (message.type === "user") {
      if (continuingTools) continue
      if (unrecoveredError !== undefined) {
        return found({ kind: "error", error: unrecoveredError }, true)
      }
      return ambiguousUserMessage
    }
    if (message.type !== "assistant") continue
    if (!isRecord(message.time) || !Array.isArray(message.content)) {
      return invalid(index)
    }
    if (message.time.completed === undefined) {
      // Live history includes the step blocked on a tool permission. Export
      // may only show a missing/incomplete result; neither is a final answer.
      if (index === steps.length - 1 && typeof message.id === "string") {
        return found({ kind: "pending-assistant", id: message.id })
      }
      return invalid(index)
    }
    if (
      typeof message.time.completed !== "number" ||
      !Number.isFinite(message.time.completed)
    ) {
      return invalid(index)
    }
    const text = textFromContent(message.content)
    continuingTools = false
    if (message.finish === "error") {
      const error = message.error
      if (error !== undefined && !isStructuredError(error))
        return invalid(index)
      unrecoveredError = error
      preceding.push(text)
      continue
    }
    if (
      message.finish === "content-filter" &&
      isStructuredError(message.error)
    ) {
      return found(
        { kind: "error", error: message.error },
        followedByUser(index),
      )
    }
    if (message.error !== undefined) return invalid(index)
    // A later assistant step supersedes the failed attempt. If it never
    // reaches a valid stop, only a new failure can supply a diagnostic.
    unrecoveredError = undefined
    // OpenCode can deliver steering after local tools even when the
    // provider reports "stop" or "length" instead of "tool-calls".
    continuingTools =
      message.finish === "tool-calls" ||
      ((message.finish === "stop" || message.finish === "length") &&
        message.content.some(
          (part: unknown) =>
            isRecord(part) && part.type === "tool" && part.executed !== true,
        ))
    if (continuingTools || message.finish === "length") {
      preceding.push(text)
      continue
    }
    if (message.finish !== "stop") return invalid(index)
    const laterUser = followedByUser(index)
    // Idle settles the busy period. A failure belongs to this reply only
    // if no later user exchange or background assistant step intervenes.
    if (
      (idle?.outcome === "failed" || idle?.error !== undefined) &&
      !laterUser &&
      !steps.slice(index + 1).some((step) => step.type === "assistant")
    ) {
      return found(
        isStructuredError(idle.error)
          ? { kind: "error", error: idle.error }
          : undefined,
      )
    }
    return found(
      {
        kind: "reply",
        completedAt: message.time.completed,
        reply: {
          assistantText: text,
          precedingAssistantText: preceding.join("\n"),
        },
      },
      laterUser,
    )
  }
  const error = isStructuredError(idle?.error) ? idle.error : unrecoveredError
  return found(error === undefined ? undefined : { kind: "error", error })
}

export const readPromptExecution = (
  input: Parameters<typeof parsePromptReply>[0],
) =>
  Effect.gen(function* () {
    const execution = parsePromptReply(input)
    if (execution.kind === "ambiguous") {
      return yield* new AgentBackendConfigError({ message: execution.message })
    }
    return execution
  })

/**
 * Result of a V2 Agent Command from a session export.
 *
 * Only messages created after the command was submitted count, so a continued
 * Session does not replay an earlier Implement turn. A nested task or subagent
 * result wins over a later parent summary.
 */
export const parseCommandTranscript = (input: {
  readonly transcript: string
  readonly command: string
  readonly startedAfterMs: number
}): string | undefined => {
  const wanted = normalizeCommandName(input.command)
  if (wanted.length === 0) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(input.transcript)
  } catch {
    return undefined
  }
  const messages = messagesFromTranscript(parsed)
  let fallback: string | undefined
  for (const message of messages) {
    if (!isRecord(message)) {
      continue
    }
    const time = isRecord(message.time)
      ? createdMs(message.time.created)
      : undefined
    if (time === undefined || time < input.startedAfterMs) {
      continue
    }
    const taskResult = commandTaskResult(message, wanted)
    if (taskResult !== undefined) {
      return taskResult
    }
    const text = messageText(message)
    if (text !== undefined) {
      fallback = text
    }
  }
  return fallback
}
