import {
  type AgentBackendErrorClassification,
  AgentBackendExitError,
  extractProviderRetryAt,
} from "@ready-for-agent/agent-backend"

/**
 * Error names OpenCode's `error` stream event carries when a provider call
 * fails outright (`opencode run --format json`), matching the SDK's
 * `AssistantMessage["error"]["name"]` union. `UnknownError` is deliberately
 * excluded from every set below: it is OpenCode's own catch-all for an
 * unrecognized failure, so it falls back to generic classification.
 */
const LENGTH_LIMIT_ERROR_NAMES = new Set([
  "MessageOutputLengthError",
  "ContextOverflowError",
])
const TERMINAL_AUTH_ERROR_NAMES = new Set(["ProviderAuthError"])

/**
 * `isRetryable: false` on an `APIError` means the provider itself said this
 * exact call will not succeed on retry (bad request, quota exhausted).
 * 5xx and 429 are treated as retryable regardless of that flag, matching how
 * OpenCode's own retry policy (`session/retry.ts`) treats transient server
 * failures the provider SDK didn't explicitly mark.
 */
const isRetryableApiErrorData = (data: unknown): boolean => {
  if (typeof data !== "object" || data === null) {
    return false
  }
  if ("isRetryable" in data && data.isRetryable === true) {
    return true
  }
  if ("statusCode" in data && typeof data.statusCode === "number") {
    return data.statusCode === 429 || data.statusCode >= 500
  }
  return false
}

const RETRYABLE_V2_ERROR_TYPES = new Set([
  "provider.rate-limit",
  "provider.quota",
  "provider.timeout",
  "provider.transport",
  "provider.internal",
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

const classifyV2Error = (
  error: Record<string, unknown>,
): AgentBackendErrorClassification | undefined => {
  const type = error.type
  if (typeof type !== "string") {
    return undefined
  }
  if (type === "provider.auth") {
    return "terminal_auth_error"
  }
  if (RETRYABLE_V2_ERROR_TYPES.has(type)) {
    return "retryable_provider_error"
  }
  if (typeof error.status === "number") {
    return error.status === 429 || error.status >= 500
      ? "retryable_provider_error"
      : undefined
  }
  return undefined
}

const classifyError = (
  error: unknown,
): AgentBackendErrorClassification | undefined => {
  if (!isRecord(error)) {
    return undefined
  }
  if (!("name" in error)) {
    return classifyV2Error(error)
  }
  const name = error.name
  if (typeof name !== "string") {
    return classifyV2Error(error)
  }

  if (LENGTH_LIMIT_ERROR_NAMES.has(name)) {
    return "length_limit_truncation"
  }

  if (TERMINAL_AUTH_ERROR_NAMES.has(name)) {
    return "terminal_auth_error"
  }

  if (name === "APIError") {
    const data = "data" in error ? error.data : undefined
    return isRetryableApiErrorData(data)
      ? "retryable_provider_error"
      : undefined
  }

  return classifyV2Error(error)
}

/**
 * A `step_finish` part's `reason` truncated by the model's own output/context
 * limit rather than a natural stop. Mirrors the Vercel AI SDK `FinishReason`
 * OpenCode forwards verbatim onto `step-finish` parts.
 */
const classifyStepFinishEvent = (
  event: Record<string, unknown>,
): AgentBackendErrorClassification | undefined => {
  const part = event.part
  if (typeof part !== "object" || part === null || !("reason" in part)) {
    return undefined
  }
  return part.reason === "length" ? "length_limit_truncation" : undefined
}

/**
 * Recognize an OpenCode JSONL stream line as a classified provider error, so
 * `AgentBackendExitError` can carry that classification instead of a generic
 * exit code when the turn goes on to fail. Two event shapes carry a
 * classifiable failure: a top-level `error` event (provider call failed) and
 * a `step_finish` part with `reason: "length"` (output truncated by a limit
 * while the turn otherwise completed the step).
 */
const parseErrorEvent = (line: string): Record<string, unknown> | undefined => {
  const trimmed = line.trim()
  if (trimmed.length === 0) {
    return undefined
  }

  let event: unknown
  try {
    event = JSON.parse(trimmed)
  } catch {
    return undefined
  }

  if (typeof event !== "object" || event === null || !("type" in event)) {
    return undefined
  }
  return event as Record<string, unknown>
}

/**
 * Human-readable reason from an OpenCode 2 `error` event (`error.type` plus
 * `error.message`). Name-based events keep their reason in `error.data`
 * and stay on stderr handling.
 */
export const parseV2ErrorMessageFromLine = (
  line: string,
): string | undefined => {
  const event = parseErrorEvent(line)
  if (event === undefined || event.type !== "error" || !isRecord(event.error)) {
    return undefined
  }
  if (typeof event.error.type !== "string") {
    return undefined
  }
  const message = event.error.message
  if (typeof message !== "string") {
    return undefined
  }
  const trimmed = message.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const parseErrorClassificationFromLine = (
  line: string,
): AgentBackendErrorClassification | undefined => {
  const event = parseErrorEvent(line)
  if (event === undefined) {
    return undefined
  }

  if (event.type === "error") {
    return classifyError(event.error)
  }

  if (event.type === "step_finish") {
    return classifyStepFinishEvent(event)
  }

  return undefined
}

/**
 * Trustworthy machine-readable retry instant from an OpenCode error event.
 * Only returned for quota/rate-limit (`retryable_provider_error`) payloads.
 */
export const parseProviderRetryAtFromLine = (
  line: string,
  now: number,
): number | undefined => {
  const event = parseErrorEvent(line)
  if (event === undefined || event.type !== "error") {
    return undefined
  }
  const error = event.error
  if (!isRecord(error) || classifyError(error) !== "retryable_provider_error") {
    return undefined
  }
  return providerRetryAt(error, now)
}

const providerRetryAt = (
  error: Record<string, unknown>,
  now: number,
): number | undefined => {
  const response = error.response
  const body =
    isRecord(response) && typeof response.body === "string"
      ? response.body
      : undefined
  let parsedBody: unknown
  if (body !== undefined) {
    try {
      parsedBody = JSON.parse(body)
    } catch {
      parsedBody = undefined
    }
  }
  return (
    extractProviderRetryAt({ data: parsedBody, now }) ??
    extractProviderRetryAt({ data: error, now })
  )
}

export type OpenCodeStructuredError = Record<string, unknown> & {
  readonly type: string
  readonly message: string
}

export const openCodePromptExitError = (input: {
  readonly error: OpenCodeStructuredError
  readonly cwd: string
  readonly sessionId: string
  readonly model: string
  /** Epoch ms that relative retry delays count from. */
  readonly now: number
}): AgentBackendExitError => {
  const { error, now, ...context } = input
  const classification = classifyError(error)
  return AgentBackendExitError.new({
    ...context,
    exitCode: 1,
    message: error.message,
    classification,
    retryAt:
      classification === "retryable_provider_error"
        ? providerRetryAt(error, now)
        : undefined,
  })
}
