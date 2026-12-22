import { randomUUID } from "node:crypto"
import { Clock, Duration, Effect, Layer } from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  AgentBackend,
  AgentBackendConfigError,
  type AgentBackendError,
  type ContinueTurnInput,
  type InspectInput,
  type StartTurnInput,
  malformedOutput,
  retrySilentKnownSessionStartup,
  runCliCapture,
} from "@ready-for-agent/agent-backend"
import { discoverBedrockModelsFromAws } from "./discover-bedrock-profiles.js"
import { discoverClaudeModels } from "./discover-models.js"
import { makeClaudeEnvironment } from "./environment.js"
import { runHeadlessTurn } from "./headless-turn.js"
import { parseClaudeAuthStatus } from "./parse-auth-status.js"
import { claudeProviderIdentity } from "./provider-identity.js"
import { canUseRemoteControl } from "./remote-preference.js"
import {
  CLAUDE_BACKEND,
  CLAUDE_BEDROCK_UNAVAILABLE_MESSAGE,
  CLAUDE_STATIC_CATALOG,
  CLAUDE_UNAUTHENTICATED_MESSAGE,
  type ClaudeLayerOptions,
  type ClaudeTurn,
} from "./types.js"

const DEFAULT_TIMEOUT = Duration.minutes(30)
const DEFAULT_BINARY = "claude"

/** Cap CLI probe text so Unavailable reasons stay readable in the UI. */
const clipProbeOutput = (text: string, maxChars = 240): string => {
  const trimmed = text.trim().replace(/\s+/g, " ")
  if (trimmed.length === 0) {
    return "(no output)"
  }
  if (trimmed.length <= maxChars) {
    return trimmed
  }
  return `${trimmed.slice(0, maxChars)}…`
}

/**
 * Claude Code adapter implementing the backend-neutral AgentBackend contract.
 *
 * Readiness inspection ships with this layer. First-party Claude Code exposes
 * the models the installed CLI reports, with a built-in list as the fallback;
 * authenticated Amazon Bedrock replaces the catalog
 * with Anthropic-backed system-defined and application inference profiles from
 * AWS (issues #820 / #821). Both transports
 * preassign a Session UUID via `--session-id` (reported through `onSessionId`
 * while the first turn runs), resume later turns with `--resume`, and
 * return the Session ID and final assistant text from JSONL or a Stop hook confirmed at idle
 * (issue #778 / ADR 0047).
 */
export const Claude = {
  layer: (options: ClaudeLayerOptions = {}) =>
    Layer.effect(
      AgentBackend,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const binary = options.binary ?? DEFAULT_BINARY
        const defaultTimeout = options.defaultTimeout ?? DEFAULT_TIMEOUT
        const environment = makeClaudeEnvironment(
          options.environment !== undefined
            ? { environment: options.environment }
            : {},
        )
        const discoverBedrockModels =
          options.discoverBedrockModels ?? discoverBedrockModelsFromAws
        // Environment map for Bedrock region resolution (same ambient vars as
        // CLI spawns). Credentials still follow the AWS default chain.
        const discoveryEnvironment =
          options.environment ??
          (process.env as Record<string, string | undefined>)

        const inspect = Effect.fn("Claude.inspect")(function* (
          input: InspectInput,
        ) {
          const timeout = input.timeout ?? defaultTimeout
          const startedAt = yield* Clock.currentTimeMillis
          // Real `claude auth status` defaults to JSON on stdout. Capture both
          // streams and allow non-zero exit so unauthenticated states keep
          // text for actionable ConfigError mapping.
          const result = yield* runCliCapture({
            spawner,
            backend: CLAUDE_BACKEND,
            binary,
            args: ["auth", "status"],
            cwd: input.cwd,
            env: environment,
            timeout,
            allowNonZeroExit: true,
            captureStderr: true,
          })

          const statusOutput = [result.stdout, result.stderr]
            .filter((part) => part.length > 0)
            .join("\n")
          const status = parseClaudeAuthStatus(statusOutput, result.exitCode)
          if (status.kind === "unauthenticated") {
            // Bedrock third-party unusable readiness must not point at
            // `claude auth login` / first-party API key alone (#802).
            // Attach provider when known so Status/Preview can show
            // "Claude Code · Amazon Bedrock · Unavailable" on first failure (#819).
            const provider = claudeProviderIdentity(status.provider)
            return yield* new AgentBackendConfigError({
              message:
                status.provider === "bedrock"
                  ? CLAUDE_BEDROCK_UNAVAILABLE_MESSAGE
                  : CLAUDE_UNAUTHENTICATED_MESSAGE,
              ...(provider !== null ? { provider } : {}),
            })
          }
          if (status.kind === "failed") {
            return yield* new AgentBackendConfigError({
              message: `Claude Code readiness probe failed (claude auth status exit ${status.exitCode}): ${clipProbeOutput(statusOutput)}`,
            })
          }
          if (status.kind === "malformed") {
            return yield* malformedOutput(input.cwd, statusOutput)
          }

          // Provider identity travels with inspect so Active status, Preview,
          // and Recheck can present Bedrock vs first-party without re-deriving
          // it from process env (issue #819).
          const provider = claudeProviderIdentity(status.provider)

          // Direct Anthropic: offer what this CLI reports, within what is left
          // of the readiness timeout after the auth probe.
          if (status.provider === "firstParty") {
            const elapsed = (yield* Clock.currentTimeMillis) - startedAt
            const discovered = yield* discoverClaudeModels({
              spawner,
              binary,
              cwd: input.cwd,
              env: environment,
              timeout: Duration.millis(
                Math.max(0, Duration.toMillis(timeout) - elapsed),
              ),
            })
            return { backend: CLAUDE_BACKEND, provider, ...discovered }
          }

          // Foundry and unknown providers: built-in list, no AWS discovery.
          if (status.provider !== "bedrock") {
            return {
              backend: CLAUDE_BACKEND,
              models: CLAUDE_STATIC_CATALOG.map((model) => ({
                id: model.id,
                thinkingLevels: [...model.thinkingLevels],
              })),
              provider,
              warnings: [] as const,
            }
          }

          // Bedrock: replace floating aliases with discovered Anthropic
          // inference profiles (system ID + application ARN). Discovery is
          // best-effort — Ready stays Ready with a warning when listing fails
          // (issues #820 / #821). Bound by the same inspect timeout so a hung
          // Bedrock API cannot stall Activate / Recheck / Preview indefinitely.
          const discovery = yield* discoverBedrockModels({
            environment: discoveryEnvironment,
            timeout,
          })
          const warnings =
            discovery.warning !== null && discovery.warning.trim().length > 0
              ? [discovery.warning.trim()]
              : []

          return {
            backend: CLAUDE_BACKEND,
            models: discovery.models.map((model) => ({
              id: model.id,
              thinkingLevels: [...model.thinkingLevels],
              ...(model.name !== undefined && model.name !== null
                ? { name: model.name }
                : {}),
              ...(model.kind !== undefined && model.kind !== null
                ? { kind: model.kind }
                : {}),
            })),
            provider,
            warnings,
          }
        })

        const runTurn = (
          input: ContinueTurnInput & { readonly resume: boolean },
        ): Effect.Effect<
          { readonly sessionId: string; readonly assistantText: string },
          AgentBackendError
        > =>
          Effect.gen(function* () {
            // Preassigned Session ID is durable before the process exits
            // (ADR 0031 / 0047). Report it while the first turn is still running.
            const reportSession =
              !input.resume && input.onSessionId !== undefined
                ? input.onSessionId(input.sessionId).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Claude onSessionId observer failed", {
                        sessionId: input.sessionId,
                        error,
                      }),
                    ),
                  )
                : Effect.void

            const turn: ClaudeTurn = {
              ...input,
              binary,
              environment,
              timeout: input.timeout ?? defaultTimeout,
            }
            const remote = options.remoteControl
            const headless = runHeadlessTurn(turn, spawner)
            if (!remote)
              return yield* reportSession.pipe(Effect.andThen(headless))
            return yield* remote.withSession(
              turn,
              reportSession.pipe(
                Effect.andThen(
                  canUseRemoteControl(turn, spawner, () => remote.hookUrl()),
                ),
                Effect.flatMap((enabled) =>
                  enabled ? remote.runTurn(turn) : headless,
                ),
              ),
            )
          })

        return AgentBackend.of({
          inspect,
          startTurn: Effect.fn("Claude.startTurn")((input: StartTurnInput) =>
            runTurn({
              ...input,
              sessionId: randomUUID(),
              resume: false,
            }),
          ),
          continueTurn: Effect.fn("Claude.continueTurn")(
            (input: ContinueTurnInput) =>
              retrySilentKnownSessionStartup(
                () =>
                  runTurn({
                    ...input,
                    resume: true,
                  }),
                {
                  sessionId: input.sessionId,
                  model: input.model,
                  observerLabel: "Claude Code",
                },
              ),
          ),
        })
      }),
    ),

  layerForTests: () => Claude.layer({}),
}
