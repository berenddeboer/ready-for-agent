import { readFileSync } from "node:fs"
import { join } from "node:path"
import { resolveClaudeConfigDir } from "./session-store.js"
import type { ClaudeTurn } from "./types.js"

export type ClaudeStatus = {
  readonly busy: boolean
  readonly updatedAt: number
  readonly url: string | null
}

// Claude updates this small per-process record when *all* Stop hooks have
// finished and whenever the bridge connects or disconnects. Never infer
// completion from terminal text, or retain a link across a missing record.
export const readClaudeStatus = (
  turn: ClaudeTurn,
  pid: number,
): ClaudeStatus | null => {
  try {
    const config = resolveClaudeConfigDir({ env: turn.environment })
    const record: unknown = JSON.parse(
      readFileSync(join(config, "sessions", `${pid}.json`), "utf8"),
    )
    if (
      !record ||
      typeof record !== "object" ||
      !("pid" in record) ||
      record.pid !== pid ||
      !("sessionId" in record) ||
      record.sessionId !== turn.sessionId ||
      !("status" in record) ||
      typeof record.status !== "string" ||
      !("statusUpdatedAt" in record) ||
      typeof record.statusUpdatedAt !== "number"
    )
      return null
    const bridge =
      "bridgeSessionId" in record ? record.bridgeSessionId : undefined
    return {
      busy: record.status !== "idle",
      updatedAt: record.statusUpdatedAt,
      url:
        typeof bridge === "string" &&
        /^session_[A-Za-z0-9_-]{1,160}$/.test(bridge)
          ? `https://claude.ai/code/${bridge}`
          : null,
    }
  } catch {
    return null
  }
}
