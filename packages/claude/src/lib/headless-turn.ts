import { Effect, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import {
  AgentBackendExitError,
  malformedOutput,
  runCliTurn,
} from "@ready-for-agent/agent-backend"
import {
  buildPromptBody,
  buildRunArgs,
  shouldUsePromptStdin,
} from "./build-args.js"
import {
  claudeAssistantText,
  createClaudeStreamParseState,
  foldClaudeStreamLine,
  isSuccessfulClaudeTurn,
} from "./parse-stream.js"
import { CLAUDE_BACKEND, type ClaudeTurn } from "./types.js"

/** One print-mode process per prompt. Handles large prompts on stdin. */
export const runHeadlessTurn = (
  input: ClaudeTurn,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const { binary, environment } = input
    const args = buildRunArgs({
      prompt: input.prompt,
      ...(input.command === undefined ? {} : { command: input.command }),
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      ...(input.resume
        ? { resumeSessionId: input.sessionId }
        : { sessionId: input.sessionId }),
    })
    const promptOnStdin = shouldUsePromptStdin(input)

    let stream = createClaudeStreamParseState()

    const turn = yield* runCliTurn({
      spawner,
      backend: CLAUDE_BACKEND,
      binary,
      args,
      cwd: input.cwd,
      env: environment,
      timeout: input.timeout,
      knownSessionId: input.sessionId,
      onTerminalReply: input.onTerminalReply,
      observerLabel: "Claude Code",
      parseLine: (line) => {
        const previous = stream
        stream = foldClaudeStreamLine(stream, line)
        if (
          !previous.promptAccepted &&
          stream.promptAccepted &&
          stream.sessionId === input.sessionId
        )
          input.onPromptAccepted?.()

        if (stream.malformedLine) {
          return {}
        }
        if (stream.resultSeen && stream.isError) {
          return {
            sessionId: stream.sessionId ?? input.sessionId,
            errorMessage: stream.errorMessage ?? "Claude Code turn failed",
          }
        }
        if (stream.resultSeen && isSuccessfulClaudeTurn(stream)) {
          return {
            sessionId: stream.sessionId ?? input.sessionId,
            finalizeText: claudeAssistantText(stream),
          }
        }
        return {}
      },
      stdin: promptOnStdin
        ? Stream.fromIterable([
            new TextEncoder().encode(buildPromptBody(input)),
          ])
        : "ignore",
    })

    if (stream.malformedLine) {
      return yield* malformedOutput(input.cwd, "(malformed stream line)")
    }
    if (stream.resultSeen && stream.isError) {
      yield* Effect.logWarning("Claude Code turn result is_error", {
        sessionId: input.sessionId,
        message: stream.errorMessage ?? "Claude Code turn failed",
      })
      return yield* AgentBackendExitError.new({
        exitCode: 1,
        cwd: input.cwd,
        sessionId: input.sessionId,
        message: stream.errorMessage ?? "Claude Code turn failed",
      })
    }
    if (!stream.resultSeen || !isSuccessfulClaudeTurn(stream)) {
      return yield* malformedOutput(
        input.cwd,
        "(missing or unsuccessful terminal result event)",
      )
    }
    if (
      stream.sessionId !== undefined &&
      stream.sessionId !== input.sessionId
    ) {
      return yield* malformedOutput(
        input.cwd,
        `(session id mismatch: expected ${input.sessionId}, got ${stream.sessionId})`,
      )
    }

    return {
      sessionId: input.sessionId,
      assistantText: turn.assistantText,
    }
  })
