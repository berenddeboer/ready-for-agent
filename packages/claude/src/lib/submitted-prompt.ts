import { readFileSync } from "node:fs"
import {
  findClaudeSessionTranscript,
  resolveClaudeConfigDir,
} from "./session-store.js"
import type { ClaudeTurn } from "./types.js"

const matches = (content: string, prompt: string) => {
  if (content.trim() === prompt.trim()) return true
  // Claude records a slash command as tags rather than the submitted text.
  const command = /^(\/\S+)\s*([\s\S]*)$/.exec(prompt.trim())
  return (
    command !== null &&
    content.startsWith("<command-") &&
    content.includes(`<command-name>${command[1]}</command-name>`) &&
    content.includes(`<command-args>${command[2]}</command-args>`)
  )
}

/**
 * Second source of prompt identity for when `UserPromptSubmit` is lost or does
 * not match: Claude's own transcript records each delivered prompt with the
 * `prompt_id` its hooks carry. Only this launch's main-conversation records of
 * exactly this prompt count, so stale turns, browser prompts and subagents
 * cannot be adopted. Returns prompt ID to record time.
 */
export const findSubmittedPrompts = (
  turn: ClaudeTurn,
  prompt: string,
  since: number,
): ReadonlyMap<string, number> => {
  const found = new Map<string, number>()
  const transcript = findClaudeSessionTranscript({
    claudeConfigDir: resolveClaudeConfigDir({ env: turn.environment }),
    sessionId: turn.sessionId,
  })
  if (transcript.kind !== "found") return found
  let lines: string[]
  try {
    lines = readFileSync(transcript.path, "utf8").split("\n")
  } catch {
    return found
  }
  for (const line of lines) {
    if (!line.includes('"promptId"')) continue
    try {
      const record = JSON.parse(line)
      const at = Date.parse(record.timestamp)
      if (
        record.type === "user" &&
        !record.isSidechain &&
        !record.isMeta &&
        typeof record.promptId === "string" &&
        at >= since &&
        typeof record.message?.content === "string" &&
        matches(record.message.content, prompt)
      )
        found.set(record.promptId, at)
    } catch {
      // Claude may still be writing the last line.
    }
  }
  return found
}
