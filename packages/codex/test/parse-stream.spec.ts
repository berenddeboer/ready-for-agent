import {
  type CodexStreamParseState,
  codexAssistantText,
  createCodexStreamParseState,
  foldCodexStreamLine,
  isSuccessfulCodexTurn,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

const NOW = Date.parse("2026-08-15T12:00:00.000Z")

const fold = (state: CodexStreamParseState, line: string) =>
  foldCodexStreamLine(state, line, NOW)

describe("parse-stream", () => {
  it("captures thread_id and concatenates agent_message text", () => {
    let state = createCodexStreamParseState()
    state = fold(state, '{"type":"thread.started","thread_id":"thread-1"}')
    state = fold(state, '{"type":"turn.started"}')
    state = fold(
      state,
      '{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"ignore"}}',
    )
    state = fold(
      state,
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Hel"}}',
    )
    state = fold(
      state,
      '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"lo"}}',
    )
    state = fold(
      state,
      '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}',
    )
    expect(state.threadId).toBe("thread-1")
    expect(codexAssistantText(state)).toBe("Hello")
    expect(isSuccessfulCodexTurn(state)).toBe(true)
  })

  it("marks non-json lines malformed", () => {
    let state = createCodexStreamParseState()
    state = fold(state, "not-json")
    expect(state.malformedLine).toBe(true)
  })

  it("marks thread.started without thread_id malformed", () => {
    let state = createCodexStreamParseState()
    state = fold(state, '{"type":"thread.started"}')
    expect(state.malformedLine).toBe(true)
  })

  it("tracks turn.failed", () => {
    let state = createCodexStreamParseState()
    state = fold(state, '{"type":"thread.started","thread_id":"t1"}')
    state = fold(
      state,
      '{"type":"turn.failed","error":{"message":"model overloaded"}}',
    )
    expect(state.turnFailed).toBe(true)
    expect(state.turnFailedMessage).toBe("model overloaded")
    expect(state.turnFailedClassification).toBeUndefined()
    expect(isSuccessfulCodexTurn(state)).toBe(false)
  })

  it("classifies the observed capacity message on turn.failed", () => {
    let state = createCodexStreamParseState()
    state = fold(
      state,
      '{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}',
    )
    expect(state.turnFailedClassification).toBe("retryable_provider_error")
    expect(state.turnFailedProviderCode).toBeUndefined()
  })

  it("keeps a structured server_overloaded code from the exec error object", () => {
    let state = createCodexStreamParseState()
    state = fold(
      state,
      '{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model.","codex_error_info":"server_overloaded"}}',
    )
    expect(state.turnFailedClassification).toBe("retryable_provider_error")
    expect(state.turnFailedProviderCode).toBe("server_overloaded")
  })

  it("ignores empty lines and unknown event types", () => {
    let state = createCodexStreamParseState()
    state = fold(state, "")
    state = fold(state, "   ")
    state = fold(state, '{"type":"thread.started","thread_id":"t1"}')
    state = fold(
      state,
      '{"type":"item.started","item":{"type":"command_execution"}}',
    )
    state = fold(state, '{"type":"turn.completed"}')
    expect(state.malformedLine).toBe(false)
    expect(isSuccessfulCodexTurn(state)).toBe(true)
  })

  it("stops folding after malformed or turn.failed", () => {
    let state = createCodexStreamParseState()
    state = fold(state, "not-json")
    state = fold(state, '{"type":"thread.started","thread_id":"late"}')
    expect(state.malformedLine).toBe(true)
    expect(state.threadId).toBeUndefined()

    state = createCodexStreamParseState()
    state = fold(state, '{"type":"thread.started","thread_id":"t1"}')
    state = fold(state, '{"type":"turn.failed","error":{"message":"boom"}}')
    state = fold(
      state,
      '{"type":"item.completed","item":{"id":"i0","type":"agent_message","text":"after"}}',
    )
    state = fold(state, '{"type":"turn.completed"}')
    expect(state.turnFailed).toBe(true)
    expect(state.agentMessages).toEqual([])
    expect(state.turnCompleted).toBe(false)
  })
})
