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

const textFromContent = (content: unknown, preserveSpacing = false): string => {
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
      const text = preserveSpacing ? part.text : part.text.trim()
      return text.length > 0 ? [text] : []
    })
    .join(preserveSpacing ? "" : "\n")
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
        readonly assistantReplies?: readonly string[]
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

type Message = Record<string, unknown>

// Export also contains messages removed from model context by compaction.
// Only trust the retained suffix and successfully settled harness prompts.
export const retainedPrompts = (
  history: Message | undefined,
  sessionId: string,
) => {
  if (
    !isRecord(history?.info) ||
    history.info.id !== sessionId ||
    !Array.isArray(history.messages) ||
    !history.messages.every(isRecord)
  )
    return []
  const messages: Message[] = history.messages
  let start = 0
  const prompts: string[] = []
  let pending: string | undefined
  for (const [index, message] of messages.entries()) {
    if (message.type === "compaction") {
      const keep = isRecord(message.metadata)
        ? message.metadata.keepID
        : undefined
      const retained =
        typeof keep === "string" ? messages.findIndex((m) => m.id === keep) : -1
      start = Math.max(
        start,
        retained >= 0 && retained < index ? retained : index + 1,
      )
    }
  }
  let continuingTools = false
  for (const message of messages.slice(start)) {
    if (message.type === "assistant") continuingTools = continuesTools(message)
    if (message.type === "user") {
      const prompt =
        typeof message.text === "string"
          ? /^\[Ready for Agent turn [\da-f-]+\]\n\n([\s\S]+)$/.exec(
              message.text,
            )?.[1]
          : undefined
      // Operator steering during tool work belongs to the pending turn.
      if (continuingTools && !prompt) continue
      pending = prompt
      continuingTools = false
    }
    if (message.type === "idle") {
      if (
        pending &&
        message.outcome === "succeeded" &&
        message.error === undefined
      ) {
        prompts.push(pending)
      }
      pending = undefined
      continuingTools = false
    }
  }
  return prompts
}

// OpenCode can deliver steering after local tools even when the
// provider reports "stop" or "length" instead of "tool-calls".
const continuesTools = (message: Message) =>
  message.finish === "tool-calls" ||
  ((message.finish === "stop" || message.finish === "length") &&
    Array.isArray(message.content) &&
    message.content.some(
      (part: unknown) =>
        isRecord(part) && part.type === "tool" && part.executed !== true,
    ))

// A notice alone is session-wide. Link it to an outstanding local shell
// started during this busy period, using structured IDs, never output text.
const ownsShellCompletion = (
  steps: readonly Message[],
  notice: Message | undefined,
) => {
  if (notice?.type !== "synthetic" || !isRecord(notice.metadata)) return false
  const { source, state, shellID, jobID, exit } = notice.metadata
  if (
    source !== "shell" ||
    state !== "completed" ||
    exit !== 0 ||
    typeof shellID !== "string" ||
    !shellID ||
    jobID !== shellID
  )
    return false
  return (
    steps.some(
      (step) =>
        step.type === "assistant" &&
        step.error === undefined &&
        step.finish !== "error" &&
        Array.isArray(step.content) &&
        step.content.some(
          (part: unknown) =>
            isRecord(part) &&
            part.type === "tool" &&
            part.name === "shell" &&
            part.executed !== true &&
            isRecord(part.state) &&
            part.state.status === "completed" &&
            isRecord(part.state.metadata) &&
            part.state.metadata.status === "running" &&
            part.state.metadata.shellID === shellID,
        ),
    ) &&
    !steps.some(
      (step) =>
        step.type === "synthetic" &&
        isRecord(step.metadata) &&
        step.metadata.shellID === shellID,
    )
  )
}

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
    readonly verbatim?: boolean
    readonly collectBackgroundReplies?: boolean
    readonly hasBackgroundResult?: (text: string) => boolean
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

  if (input.collectBackgroundReplies) {
    if (messages.length !== parsed.messages.length)
      return { kind: "missing", verifiedHistory: false }
    return collectPromptReplies(messages.slice(start + 1))
  }
  return parseReplySteps(
    messages.slice(start + 1),
    "promptDigest" in input,
    messages.length === parsed.messages.length
      ? input.hasBackgroundResult
      : undefined,
    input.verbatim,
  )
}

// A stop ends a reply even when more jobs finish before the next idle.
// Follow only jobs launched in an owned reply, consuming each notice once.
const collectPromptReplies = (
  messages: readonly Message[],
): PromptExecution => {
  const pending = new Set<string>()
  const assistantReplies: string[] = []
  let active = true
  let queued = 0
  let noticeOwned: boolean | undefined
  let continuingTools = false
  let start = 0
  let latest: PromptExecution | undefined
  for (const [index, message] of messages.entries()) {
    if (message.type === "user") {
      if (active && continuingTools) continue
      if (active) return ambiguousUserMessage
      break
    }
    if (message.type === "idle") {
      if (active)
        return parseReplySteps(
          messages.slice(start, index + 1),
          false,
          undefined,
        )
      // Several completions can be answered together before idle.
      queued = 0
      noticeOwned = undefined
      continue
    }
    if (message.type === "synthetic" && isRecord(message.metadata)) {
      const { source, shellID, jobID, childID, state } = message.metadata
      if (state !== "completed" && state !== "error" && state !== "cancelled")
        continue
      const id =
        source === "subagent"
          ? childID
          : source === "shell" && shellID === jobID
            ? shellID
            : undefined
      const owned = typeof id === "string" && pending.delete(`${source}:${id}`)
      // Stops have no job ID. When different jobs share a reply window,
      // arrival order cannot tell us which one supplied a decision.
      if (noticeOwned !== undefined && noticeOwned !== owned) {
        return {
          kind: "ambiguous",
          message:
            "OpenCode cannot distinguish this repair's reply from unrelated background work. Check the session before retrying.",
        }
      }
      noticeOwned = owned
      if (owned) {
        if (active) queued++
        else {
          active = true
          start = index + 1
        }
      } else if (!active) {
        queued = 0
      }
      continue
    }
    if (message.type !== "assistant") continue
    if (message.finish === "stop" && !continuesTools(message))
      noticeOwned = undefined
    if (!active) {
      if (!queued) continue
      queued--
      active = true
      start = index
    }
    continuingTools = message.error === undefined && continuesTools(message)
    if (continuingTools && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (
          !isRecord(part) ||
          part.type !== "tool" ||
          part.executed === true ||
          !isRecord(part.state) ||
          part.state.status !== "completed" ||
          !isRecord(part.state.metadata) ||
          part.state.metadata.status !== "running"
        )
          continue
        const metadata = part.state.metadata
        const id =
          part.name === "subagent"
            ? metadata.sessionID
            : part.name === "shell"
              ? metadata.shellID
              : undefined
        if (typeof id === "string" && id) pending.add(`${part.name}:${id}`)
      }
      continue
    }
    if (message.finish !== "stop") continue
    const end = index + (messages[index + 1]?.type === "idle" ? 2 : 1)
    latest = parseReplySteps(messages.slice(start, end), false, undefined)
    if (latest.kind !== "found" || latest.outcome?.kind !== "reply")
      return latest
    assistantReplies.push(latest.outcome.reply.assistantText)
    active = false
  }
  if (active || latest?.kind !== "found" || latest.outcome?.kind !== "reply")
    return parseReplySteps(messages.slice(start), false, undefined)
  return {
    ...latest,
    outcome: {
      ...latest.outcome,
      reply: { ...latest.outcome.reply, assistantReplies },
    },
  }
}

const parseReplySteps = (
  afterPrompt: readonly Message[],
  recovering: boolean,
  hasBackgroundResult: ((text: string) => boolean) | undefined,
  verbatim = false,
): PromptExecution => {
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
      : recovering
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
    // A text part can start with list indentation or end with a paragraph break.
    const text = textFromContent(message.content, verbatim)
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
    continuingTools = continuesTools(message)
    if (continuingTools || message.finish === "length") {
      preceding.push(text)
      continue
    }
    if (message.finish !== "stop") return invalid(index)
    const laterUser = followedByUser(index)
    // Only cross a successful stop/idle immediately followed by our shell
    // completion. Attribute the whole continuation before looking for markers:
    // its first step may be truncated or still using tools.
    if (
      hasBackgroundResult &&
      index === steps.length - 1 &&
      idle?.outcome === "succeeded" &&
      idle.error === undefined &&
      ownsShellCompletion(steps, afterPrompt[idleIndex + 1])
    ) {
      const continuation = settleBackgroundContinuation({
        resumed: afterPrompt.slice(idleIndex + 2),
        recovering,
        hasBackgroundResult,
        preceding,
        text,
      })
      if (continuation) return continuation
    }
    // Idle settles the busy period. A failure belongs to this reply only
    // if no later user exchange or background assistant step intervenes.
    if (
      (idle?.outcome === "failed" ||
        idle?.error !== undefined ||
        (hasBackgroundResult && idle && idle.outcome !== "succeeded")) &&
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

const settleBackgroundContinuation = ({
  resumed,
  recovering,
  hasBackgroundResult,
  preceding,
  text,
}: {
  readonly resumed: readonly Message[]
  readonly recovering: boolean
  readonly hasBackgroundResult: (text: string) => boolean
  readonly preceding: readonly string[]
  readonly text: string
}): PromptExecution | undefined => {
  if (resumed[0]?.type !== "assistant") return
  const idle = resumed.find((step) => step.type === "idle")
  if (!idle) return

  // Each recursive call starts after the prior idle and its owned shell notice,
  // so the remaining transcript strictly shrinks.
  const continuation = parseReplySteps(resumed, recovering, hasBackgroundResult)
  if (continuation.kind !== "found" || continuation.outcome?.kind !== "reply") {
    // Preserve attribution errors on successful runs. Failed or cancelled
    // continuations leave the original reply eligible for missing-outcome recovery.
    if (
      idle.outcome === "succeeded" &&
      idle.error === undefined &&
      !hasBackgroundResult(text)
    )
      return continuation
    return
  }

  // Keep every marker attempt for strict validation, but never replace the
  // original reply with a plain background summary.
  const { reply } = continuation.outcome
  if (
    !hasBackgroundResult(reply.assistantText) &&
    !hasBackgroundResult(reply.precedingAssistantText)
  )
    return
  return {
    ...continuation,
    outcome: {
      ...continuation.outcome,
      reply: {
        ...reply,
        precedingAssistantText: [
          ...preceding,
          text,
          reply.precedingAssistantText,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    },
  }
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
