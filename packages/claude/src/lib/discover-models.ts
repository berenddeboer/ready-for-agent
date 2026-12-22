import { type Duration, Effect, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { type AgentModel, runCliCapture } from "@ready-for-agent/agent-backend"
import {
  CLAUDE_BACKEND,
  CLAUDE_BUILT_IN_MODELS_WARNING,
  CLAUDE_STATIC_CATALOG,
  CLAUDE_THINKING_LEVELS,
} from "./types.js"

const REQUEST_ID = "r1"

/**
 * An initialize control request reports the model list without sending a prompt
 * or running a turn. `--safe-mode` keeps repository hooks, plugins and MCP
 * servers from loading.
 */
const INITIALIZE_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: REQUEST_ID,
  request: { subtype: "initialize" },
})}\n`

const INITIALIZE_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--safe-mode",
] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : ""

/** `default`, `best`, `opusplan` and context-window variants like `sonnet[1m]`. */
const isOffered = (id: string): boolean =>
  id !== "" &&
  !["default", "best", "opusplan"].includes(id) &&
  !/\[.*\]/.test(id)

const parseLine = (line: string): unknown => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

const reportedEntries = (
  stdout: string,
): ReadonlyArray<Record<string, unknown>> => {
  for (const line of stdout.split("\n")) {
    const message = parseLine(line)
    if (
      isRecord(message) &&
      message.type === "control_response" &&
      isRecord(message.response) &&
      message.response.request_id === REQUEST_ID &&
      isRecord(message.response.response) &&
      Array.isArray(message.response.response.models)
    ) {
      return message.response.response.models.filter(isRecord)
    }
  }
  return []
}

/** Project initialize output to a catalog. Empty when nothing usable was reported. */
const parseClaudeReportedModels = (
  stdout: string,
): ReadonlyArray<AgentModel> => {
  const models = new Map<string, AgentModel>()
  const add = (id: string, entry: Record<string, unknown>, name: string) => {
    if (!isOffered(id) || models.has(id)) return
    const efforts: ReadonlyArray<unknown> = Array.isArray(
      entry.supportedEffortLevels,
    )
      ? entry.supportedEffortLevels
      : []
    models.set(id, {
      id,
      thinkingLevels: CLAUDE_THINKING_LEVELS.filter((level) =>
        efforts.includes(level),
      ),
      ...(name === "" ? {} : { name }),
    })
  }

  const entries = reportedEntries(stdout)
  for (const entry of entries) {
    const value = text(entry.value)
    if (!isOffered(value)) continue
    const name = text(entry.displayName)
    add(value, entry, name)
    add(text(entry.resolvedModel), entry, name)
  }
  // An excluded entry can be the only one naming its concrete model. Its
  // display name ("Default (recommended)") describes the entry, not the model.
  for (const entry of entries) {
    if (!isOffered(text(entry.value))) add(text(entry.resolvedModel), entry, "")
  }
  return [...models.values()]
}

/** Never fails: anything but a usable reply yields the built-in list and a warning. */
export const discoverClaudeModels = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]
  readonly binary: string
  readonly cwd: string
  readonly env: Record<string, string>
  readonly timeout: Duration.Input
}): Effect.Effect<{
  readonly models: ReadonlyArray<AgentModel>
  readonly warnings: ReadonlyArray<string>
}> =>
  runCliCapture({
    ...input,
    backend: CLAUDE_BACKEND,
    args: INITIALIZE_ARGS,
    stdin: Stream.make(new TextEncoder().encode(INITIALIZE_REQUEST)),
  }).pipe(
    Effect.map((result) => parseClaudeReportedModels(result.stdout)),
    Effect.catch((error) =>
      Effect.logWarning("Claude Code model discovery failed", { error }).pipe(
        Effect.as<ReadonlyArray<AgentModel>>([]),
      ),
    ),
    Effect.map((models) =>
      models.length > 0
        ? { models, warnings: [] }
        : {
            models: CLAUDE_STATIC_CATALOG,
            warnings: [CLAUDE_BUILT_IN_MODELS_WARNING],
          },
    ),
  )
