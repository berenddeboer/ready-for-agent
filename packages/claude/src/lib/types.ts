import type { Duration, Effect } from "effect"
import {
  AGENT_BACKEND_IDS,
  type AgentModel,
  CLAUDE_BEDROCK_CREDENTIAL_REMEDIATION,
  CLAUDE_FIRST_PARTY_AUTH_REMEDIATION,
  type ContinueTurnInput,
} from "@ready-for-agent/agent-backend"

/**
 * Injectable Bedrock catalog discovery result (issue #820).
 * Defined here to avoid a cycle with the AWS SDK discovery module.
 */
export type ClaudeBedrockDiscoveryResult = {
  readonly models: ReadonlyArray<AgentModel>
  readonly warning: string | null
}

export type ClaudeDiscoverBedrockModels = (input: {
  readonly environment: Readonly<Record<string, string | undefined>>
  /**
   * Bound for the AWS control-plane list. Defaults in the production
   * discoverer; inspect passes the InspectInput timeout so Activate /
   * Recheck / Preview cannot hang on a stalled Bedrock API.
   */
  readonly timeout?: Duration.Input
}) => Effect.Effect<ClaudeBedrockDiscoveryResult>

export const CLAUDE_BACKEND = {
  id: AGENT_BACKEND_IDS.claude,
  label: "Claude Code",
} as const

export interface ClaudeTurn extends ContinueTurnInput {
  readonly resume: boolean
  readonly timeout: Duration.Input
  readonly binary: string
  readonly environment: Record<string, string>
}

export interface ClaudeLayerOptions {
  /** Owned by the application, across backend inspections and reloads. */
  readonly remoteControl?: import("./remote-control.js").ClaudeRemoteControl
  readonly binary?: string
  readonly defaultTimeout?: Duration.Input
  /**
   * Override process environment for Claude inspect/turn spawns (tests).
   * Production omits this so the harness process env is inherited.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /**
   * Injectable Bedrock inference-profile discovery (issue #820). Production
   * defaults to the AWS SDK ListInferenceProfiles path. Tests inject a fake
   * so inspect proves catalog/warning behavior without live AWS.
   */
  readonly discoverBedrockModels?: ClaudeDiscoverBedrockModels
}

/**
 * Actionable readiness-failure copy when `claude auth status` reports no auth.
 * Operators may use Claude.ai OAuth (`claude auth login`) or an API key.
 */
export const CLAUDE_UNAUTHENTICATED_MESSAGE = `Claude Code is not authenticated. ${CLAUDE_FIRST_PARTY_AUTH_REMEDIATION}`

/**
 * Actionable readiness-failure copy when Claude reports Amazon Bedrock as the
 * provider but readiness is unusable (credentials, region, or probe failure).
 * Primary action is AWS credentials/region — this path already implies Bedrock
 * mode — not first-party login (issue #802 / epic #799).
 */
export const CLAUDE_BEDROCK_UNAVAILABLE_MESSAGE = `Claude Code Amazon Bedrock is not ready. ${CLAUDE_BEDROCK_CREDENTIAL_REMEDIATION}`

/** Official Thinking Levels for Claude Code v1 (ADR 0047). No `ultracode`. */
export const CLAUDE_THINKING_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const

/** Shown when the installed Claude Code did not report a usable model list. */
export const CLAUDE_BUILT_IN_MODELS_WARNING =
  "Could not read the model list from Claude Code, so the built-in list is in use and may be out of date. Update Claude Code if needed, then Recheck Agent Backend."

/**
 * Built-in model catalog (ADR 0047): the fallback when first-party Claude Code
 * does not report its own models, and the catalog for other non-Bedrock
 * providers.
 *
 * Floating aliases, which Anthropic resolves, then pinned versions for operators
 * who want a fixed model. Excludes `default`, `best`, `opusplan`, and
 * context-window variants such as `sonnet[1m]`.
 * Amazon Bedrock mode replaces this catalog with AWS-discovered inference
 * profile IDs (issue #820); none of these are offered while Bedrock is active.
 */
export const CLAUDE_STATIC_CATALOG: ReadonlyArray<AgentModel> = [
  { id: "haiku", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "sonnet", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "opus", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "fable", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "claude-fable-5-2", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "claude-opus-5-6", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "claude-opus-5-5", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "claude-sonnet-5-6", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "claude-sonnet-5-5", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
  { id: "claude-haiku-5-5", thinkingLevels: [...CLAUDE_THINKING_LEVELS] },
]

/** Floating aliases excluded from the Bedrock-mode catalog (issue #820). */
export const CLAUDE_FLOATING_ALIAS_IDS = [
  "haiku",
  "sonnet",
  "opus",
  "fable",
] as const
