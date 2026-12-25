import { Schema } from "effect"
import { classifyProviderCredentialText } from "./classify-credential-error.js"
import { sanitizeAgentBackendExitMessage } from "./sanitize-exit-message.js"

const AgentBackendProviderSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
})

/**
 * Classification of a provider-side failure recognized from a backend's
 * JSONL error event, e.g. OpenCode's `error` / `step_finish` stream events.
 * `retryable_provider_error` covers rate limits and transient 5xx that the
 * lifecycle's retry should attempt again. `length_limit_truncation` covers a
 * response cut off by the model's output/context limit (finish reason
 * `"length"`, or a provider context-overflow error) — a Work Item hand-off
 * case, not a retry. `terminal_auth_error` covers a provider rejecting
 * credentials mid-turn — also a hand-off case, kept distinct from
 * `length_limit_truncation` so a human sees the real cause. Unrecognized
 * error payloads carry no classification, so callers fall back to generic
 * handling.
 */
export const AgentBackendErrorClassification = Schema.Literals([
  "retryable_provider_error",
  "length_limit_truncation",
  "terminal_auth_error",
])
export type AgentBackendErrorClassification =
  typeof AgentBackendErrorClassification.Type

export class AgentBackendConfigError extends Schema.TaggedError<AgentBackendConfigError>()(
  "AgentBackendConfigError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    /**
     * Optional hosting provider known at inspect failure (e.g. Claude Code
     * reported `apiProvider` while unauthenticated). Callers must not invent
     * this from env flags alone.
     */
    provider: Schema.optionalKey(AgentBackendProviderSchema),
  },
) {}

const SILENT_AGENT_BACKEND_LABEL = "Agent Backend"

/** Stable reason when a non-zero exit has no parsed adapter text or stderr. */
export const formatSilentAgentBackendExitMessage = (input: {
  readonly backendLabel: string
  readonly exitCode: number
}): string => `${input.backendLabel} failed with exit code ${input.exitCode}`

const SAFE_PROVIDER_CODE = /^[a-z][a-z0-9_]{0,63}$/

const identityText = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined
  }
  const sanitized = sanitizeAgentBackendExitMessage(value)
  if (sanitized.length === 0 || sanitized.includes("[redacted]")) {
    return undefined
  }
  return sanitized
}

type AgentBackendExitErrorProps = {
  readonly exitCode: number
  readonly cwd: string
  readonly sessionId?: string
  readonly classification?: AgentBackendErrorClassification
  /**
   * Trustworthy machine-readable provider retry instant (epoch ms), when the
   * adapter extracted one from a quota or rate-limit failure.
   */
  readonly retryAt?: number
  /** Agent Model used for the turn, when known. Never a credential. */
  readonly model?: string
  /**
   * Non-credential account identity, when the adapter already has one.
   * API keys, tokens, and other secrets must not be passed here.
   */
  readonly accountId?: string
  /** Hosting provider known at failure time. Id and label only. */
  readonly provider?: {
    readonly id: string
    readonly label: string
  }
  /**
   * Structured provider discriminator from the CLI event, when present
   * (`server_overloaded`, `usage_limit_exceeded`, …).
   */
  readonly providerCode?: string
  /**
   * `message` tells the operator what to do next, so the Work Item lifecycle
   * shows it as the visible failure instead of the step's generic message.
   */
  readonly operatorActionable?: true
  /** Best available human-readable reason. Always non-empty after `.new()`. */
  readonly message: string
}

export class AgentBackendExitError extends Schema.TaggedError<AgentBackendExitError>()(
  "AgentBackendExitError",
  {
    exitCode: Schema.Finite,
    cwd: Schema.String,
    sessionId: Schema.optionalKey(Schema.String),
    /**
     * Set when a backend's JSONL stream contained a recognizable provider
     * error event before exit, so the Work Item lifecycle's retry/handoff
     * decisions can distinguish e.g. a rate limit from context overflow.
     * Absent when the stream carried no recognizable error (today's
     * behavior) or an unrecognized error payload.
     */
    classification: Schema.optionalKey(AgentBackendErrorClassification),
    /**
     * Epoch-ms retry instant extracted from a trustworthy provider payload.
     * Absent when the adapter had no machine-readable retry time.
     */
    retryAt: Schema.optionalKey(Schema.Finite),
    model: Schema.optionalKey(Schema.String),
    accountId: Schema.optionalKey(Schema.String),
    provider: Schema.optionalKey(AgentBackendProviderSchema),
    providerCode: Schema.optionalKey(Schema.String),
    operatorActionable: Schema.optionalKey(Schema.Literal(true)),
    /** Best available human-readable reason. Never empty after construction. */
    message: Schema.String,
  },
) {
  /** Sanitize the operator-visible reason before the Schema constructor. */
  static new(props: AgentBackendExitErrorProps): AgentBackendExitError {
    const sanitized = sanitizeAgentBackendExitMessage(props.message)
    const classifiedFromText =
      props.classification === undefined
        ? classifyProviderCredentialText(props.message)
        : undefined
    const classification =
      props.classification ?? classifiedFromText?.classification
    const retryAt =
      typeof props.retryAt === "number" && Number.isFinite(props.retryAt)
        ? props.retryAt
        : undefined
    const model = identityText(props.model)
    const accountId = identityText(props.accountId)
    const providerId = identityText(props.provider?.id)
    const providerLabel = identityText(props.provider?.label)
    const providerCode =
      props.providerCode !== undefined &&
      SAFE_PROVIDER_CODE.test(props.providerCode)
        ? props.providerCode
        : undefined
    return new AgentBackendExitError({
      exitCode: props.exitCode,
      cwd: props.cwd,
      ...(props.sessionId !== undefined ? { sessionId: props.sessionId } : {}),
      ...(classification !== undefined ? { classification } : {}),
      ...(retryAt !== undefined ? { retryAt } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(providerId !== undefined && providerLabel !== undefined
        ? { provider: { id: providerId, label: providerLabel } }
        : {}),
      ...(providerCode !== undefined ? { providerCode } : {}),
      ...(props.operatorActionable ? { operatorActionable: true } : {}),
      message:
        sanitized.length > 0
          ? sanitized
          : formatSilentAgentBackendExitMessage({
              backendLabel: SILENT_AGENT_BACKEND_LABEL,
              exitCode: props.exitCode,
            }),
    })
  }
}

export class AgentBackendTimeoutError extends Schema.TaggedError<AgentBackendTimeoutError>()(
  "AgentBackendTimeoutError",
  {
    cwd: Schema.String,
    timeoutMs: Schema.Finite,
    sessionId: Schema.optionalKey(Schema.String),
    /** Operator-facing detail when the timeout leaves the outcome uncertain. */
    message: Schema.optionalKey(Schema.String),
  },
) {}

/**
 * The Agent Turn CLI produced no stdout output within the startup window, so
 * it never began the turn (bad auth, broken config, crash during startup).
 * Distinct from AgentBackendTimeoutError, which means the turn ran out of time.
 */
export class AgentBackendStartupTimeoutError extends Schema.TaggedError<AgentBackendStartupTimeoutError>()(
  "AgentBackendStartupTimeoutError",
  {
    cwd: Schema.String,
    startupTimeoutMs: Schema.Finite,
    sessionId: Schema.optionalKey(Schema.String),
    /** Agent Model used for the silent continuation, when known. */
    model: Schema.optionalKey(Schema.String),
    /**
     * How many silent startup attempts failed. `2` means the known-Session
     * continuation was replayed once and both attempts produced no output.
     */
    attemptCount: Schema.optionalKey(Schema.Literals([1, 2])),
  },
) {}

/**
 * Operator-facing startup-timeout text. Names Session, Agent Model, Lifecycle
 * phase, startup window, and attempt numbers when present. Never includes
 * prompt contents or credentials.
 */
export const formatAgentBackendStartupTimeoutMessage = (input: {
  readonly backendLabel: string
  readonly action: string
  readonly cause: AgentBackendStartupTimeoutError
  readonly model?: string
  readonly phase?: string
}): string => {
  const sessionId = input.cause.sessionId
  const model = input.model ?? input.cause.model
  const attemptCount = input.cause.attemptCount ?? 1
  const attempts = attemptCount === 2 ? "attempts 1 and 2" : "attempt 1"
  const details = [
    `no output within the startup window (${input.cause.startupTimeoutMs}ms)`,
    sessionId !== undefined ? `session ${sessionId}` : undefined,
    model !== undefined ? `model ${model}` : undefined,
    input.phase !== undefined ? `phase ${input.phase}` : undefined,
    attempts,
  ].filter((part): part is string => part !== undefined)
  return `${input.backendLabel} failed ${input.action}: ${details.join("; ")}`
}

export class AgentBackendSessionIdMissingError extends Schema.TaggedError<AgentBackendSessionIdMissingError>()(
  "AgentBackendSessionIdMissingError",
  {
    cwd: Schema.String,
  },
) {}

export class AgentBackendMalformedOutputError extends Schema.TaggedError<AgentBackendMalformedOutputError>()(
  "AgentBackendMalformedOutputError",
  {
    cwd: Schema.String,
    byteLength: Schema.Finite,
  },
) {}

export const isAgentBackendMalformedOutputError = (
  value: unknown,
): value is AgentBackendMalformedOutputError =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "AgentBackendMalformedOutputError"

const AgentBackendDescriptorSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
})

/** Agent Backend CLI binary was not found on the Harness PATH (spawn ENOENT). */
export class AgentBackendNotInstalledError extends Schema.TaggedError<AgentBackendNotInstalledError>()(
  "AgentBackendNotInstalledError",
  {
    message: Schema.String,
    backend: AgentBackendDescriptorSchema,
    binary: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const isAgentBackendNotInstalledError = (
  value: unknown,
): value is AgentBackendNotInstalledError =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "AgentBackendNotInstalledError"

/**
 * Walk a nested `cause` / `_tag` chain for AgentBackendNotInstalledError.
 * Step handlers wrap the spawn error, so `instanceof` on the top-level
 * failure is not enough.
 */
export const findAgentBackendNotInstalledError = (
  cause: unknown,
): AgentBackendNotInstalledError | undefined => {
  const seen = new Set<unknown>()
  let current: unknown = cause
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (isAgentBackendNotInstalledError(current)) {
      return current
    }
    if (typeof current === "object" && "cause" in current) {
      current = Reflect.get(current, "cause")
      continue
    }
    break
  }
  return undefined
}

const isAgentBackendExitError = (
  value: unknown,
): value is AgentBackendExitError =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "AgentBackendExitError"

/**
 * Walk a nested `cause` / `_tag` chain for AgentBackendExitError. Step
 * handlers wrap the spawn error, so `instanceof` on the top-level failure
 * is not enough.
 */
export const findAgentBackendExitError = (
  cause: unknown,
): AgentBackendExitError | undefined => {
  const seen = new Set<unknown>()
  let current: unknown = cause
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (isAgentBackendExitError(current)) {
      return current
    }
    if (typeof current === "object" && "cause" in current) {
      current = Reflect.get(current, "cause")
      continue
    }
    break
  }
  return undefined
}
