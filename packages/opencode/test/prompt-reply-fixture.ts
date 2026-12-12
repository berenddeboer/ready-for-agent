export const statusCheckPrompt = "Repair the status check"

const time = { created: 1, completed: 2 }
const marker = "READY_FOR_AGENT_RESULT: CHECKS_TRIGGERED"
const terminal = {
  type: "assistant",
  finish: "stop",
  time,
  content: [{ type: "text", text: marker }],
}
const idle = { type: "idle", outcome: "succeeded" }
const backgroundNotice = {
  type: "synthetic",
  text: "Background job completed",
  metadata: { source: "shell", state: "completed" },
}
const providerError = {
  type: "provider.transport",
  message: "Provider WebSocket closed (1012)",
}
export const failedIdle = { ...idle, outcome: "failed", error: providerError }
const failed = {
  ...terminal,
  finish: "error",
  error: providerError,
  content: [{ type: "text", text: "Checking the failure." }],
}
export const tools = {
  ...terminal,
  finish: "tool-calls",
  content: [
    { type: "text", text: "Pushing the fix." },
    { type: "tool", state: { status: "completed" } },
  ],
}
export const operatorMessage = {
  type: "user",
  id: "msg_operator",
  text: "Almost ready?",
}
const followUp = {
  ...terminal,
  content: [{ type: "text", text: "An unrelated answer." }],
}
const rateLimit = {
  type: "provider.rate-limit",
  message: "Provider rate limit reached",
  response: { body: JSON.stringify({ reset_at: 4_102_444_800 }) },
}
const transportFailure = {
  _tag: "AgentBackendExitError",
  message: providerError.message,
  classification: "retryable_provider_error",
}
const ambiguous = {
  _tag: "AgentBackendConfigError",
  message:
    "OpenCode could not attribute the reply: another user message appeared without evidence it continued the submitted turn. Check the original session before retrying.",
}

// Reduced from the BER-99 projection order, with synthetic IDs and text.
export const promptReplyCases = [
  {
    name: "an operator asks for progress during tool work",
    messages: [
      tools,
      operatorMessage,
      { ...tools, finish: "stop" },
      terminal,
      idle,
    ],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Pushing the fix.\nPushing the fix.",
    },
  },
  {
    name: "steering after a tool step that hit the output limit",
    messages: [{ ...tools, finish: "length" }, operatorMessage, terminal, idle],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Pushing the fix.",
    },
  },
  {
    name: "multiple steering messages after a progress marker",
    messages: [
      { ...tools, content: terminal.content },
      operatorMessage,
      { ...operatorMessage, id: "msg_steer_again", text: "Change direction." },
      terminal,
      idle,
    ],
    expected: { assistantText: marker, precedingAssistantText: marker },
  },
  ...[[], [idle]].map((boundary) => ({
    name: `a later exchange ${boundary.length ? "with" : "without"} intervening idle`,
    messages: [
      tools,
      operatorMessage,
      terminal,
      ...boundary,
      { ...operatorMessage, id: "msg_unrelated" },
      followUp,
      idle,
    ],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Pushing the fix.",
    },
  })),
  {
    name: "a completed steered reply followed by failed idle without another exchange",
    messages: [tools, operatorMessage, terminal, failedIdle],
    expected: transportFailure,
  },
  {
    name: "a completed steered reply followed by successful idle with an error",
    messages: [
      tools,
      operatorMessage,
      terminal,
      { ...idle, error: providerError },
    ],
    expected: transportFailure,
  },
  {
    name: "a completed steered reply followed by failed idle without a diagnostic",
    messages: [
      tools,
      operatorMessage,
      terminal,
      { ...idle, outcome: "failed" },
    ],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "a completed steered reply before a later operator exchange fails",
    messages: [
      tools,
      operatorMessage,
      terminal,
      { ...operatorMessage, id: "msg_unrelated" },
      failedIdle,
    ],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Pushing the fix.",
    },
  },
  {
    name: "a completed steered reply before a later background reply fails",
    messages: [
      tools,
      operatorMessage,
      terminal,
      backgroundNotice,
      failed,
      failedIdle,
    ],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Pushing the fix.",
    },
  },
  {
    name: "an interrupted execution after steering, before unrelated success",
    messages: [
      tools,
      operatorMessage,
      { ...idle, outcome: "interrupted" },
      { ...operatorMessage, id: "msg_unrelated" },
      followUp,
      idle,
    ],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "a failed execution after steering, before unrelated success",
    messages: [
      tools,
      operatorMessage,
      { ...idle, outcome: "failed", error: providerError },
      { ...operatorMessage, id: "msg_unrelated" },
      followUp,
      idle,
    ],
    expected: transportFailure,
  },
  {
    name: "an incomplete step before steering and unrelated success",
    messages: [
      { ...tools, time: { created: 1 } },
      operatorMessage,
      followUp,
      idle,
    ],
    expected: ambiguous,
  },
  {
    name: "a second user message without evidence of an active execution",
    messages: [operatorMessage, followUp, idle],
    expected: ambiguous,
  },
  {
    name: "an unsteered successful reply",
    messages: [terminal, idle],
    expected: { assistantText: marker, precedingAssistantText: "" },
  },
  {
    name: "a contradictory stop with an attached error",
    messages: [
      tools,
      operatorMessage,
      { ...terminal, error: providerError },
      idle,
    ],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "steering followed by idle without a final answer",
    messages: [tools, operatorMessage, idle],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "recovered provider error with a background notice before tools resume",
    messages: [failed, backgroundNotice, tools, terminal, idle],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Checking the failure.\nPushing the fix.",
    },
  },
  {
    name: "a marker in a failed step followed by an empty terminal reply",
    messages: [
      { ...failed, content: terminal.content },
      { ...terminal, content: [] },
      idle,
    ],
    expected: {
      assistantText: "",
      precedingAssistantText: marker,
    },
  },
  {
    name: "unrecovered error recorded only on idle",
    messages: [{ ...idle, outcome: "failed", error: providerError }],
    expected: transportFailure,
  },
  {
    name: "unrecovered provider error after an earlier failure",
    messages: [
      failed,
      tools,
      { ...failed, error: rateLimit },
      { ...idle, outcome: "failed", error: rateLimit },
    ],
    expected: {
      ...transportFailure,
      message: rateLimit.message,
      retryAt: 4_102_444_800_000,
    },
  },
  {
    name: "unrelated success after idle",
    messages: [failed, { ...idle, outcome: "failed" }, terminal],
    expected: transportFailure,
  },
  {
    name: "unrelated background reply after failed idle",
    messages: [
      failed,
      { ...idle, outcome: "failed", error: providerError },
      backgroundNotice,
      terminal,
      idle,
    ],
    expected: transportFailure,
  },
  {
    name: "idle records a different final provider error",
    messages: [failed, { ...idle, outcome: "failed", error: rateLimit }],
    expected: {
      ...transportFailure,
      message: rateLimit.message,
      retryAt: 4_102_444_800_000,
    },
  },
  {
    name: "unrecovered provider content filter with a distinct finish reason",
    messages: [
      {
        ...failed,
        finish: "content-filter",
        error: {
          type: "provider.content-filter",
          message: "Provider blocked the response",
        },
      },
      { ...idle, outcome: "failed" },
    ],
    expected: {
      _tag: "AgentBackendExitError",
      message: "Provider blocked the response",
    },
  },
  {
    name: "unrelated success after a new user message",
    messages: [failed, { type: "user", id: "msg_unrelated" }, terminal, idle],
    expected: transportFailure,
  },
  {
    name: "malformed reply after recovery",
    messages: [failed, tools, { ...terminal, finish: "unknown" }, idle],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "invalid error payload before a terminal reply",
    messages: [{ ...failed, error: 42 }, terminal, idle],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "invalid structured error type before a terminal reply",
    messages: [
      { ...failed, error: { ...providerError, type: 42 } },
      terminal,
      idle,
    ],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
  {
    name: "recovered error finish without an optional error payload",
    messages: [{ ...failed, error: undefined }, terminal, idle],
    expected: {
      assistantText: marker,
      precedingAssistantText: "Checking the failure.",
    },
  },
  {
    name: "unrecovered error finish without a diagnostic",
    messages: [
      { ...failed, error: undefined },
      { ...idle, outcome: "failed" },
    ],
    expected: { _tag: "AgentBackendMalformedOutputError" },
  },
]
