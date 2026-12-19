import type { Effect } from "effect"
import { Context } from "effect"
import type { PlatformError } from "effect/PlatformError"
import type {
  AgentBackendConfigError,
  AgentBackendExitError,
  AgentBackendMalformedOutputError,
  AgentBackendNotInstalledError,
  AgentBackendSessionIdMissingError,
  AgentBackendStartupTimeoutError,
  AgentBackendTimeoutError,
} from "./errors.js"
import type {
  AgentTurnResult,
  AttachedImplementStop,
  ContinueTurnInput,
  InspectInput,
  InspectResult,
  PendingImplementStop,
  StartTurnInput,
} from "./types.js"

export type AgentBackendError =
  | AgentBackendConfigError
  | AgentBackendExitError
  | AgentBackendTimeoutError
  | AgentBackendStartupTimeoutError
  | AgentBackendSessionIdMissingError
  | AgentBackendMalformedOutputError
  | AgentBackendNotInstalledError
  | PlatformError

/**
 * Backend-neutral Agent Backend service: atomic inspection and Agent Turns.
 */
export class AgentBackend extends Context.Service<
  AgentBackend,
  {
    readonly inspect: (
      input: InspectInput,
    ) => Effect.Effect<InspectResult, AgentBackendError>
    readonly startTurn: (
      input: StartTurnInput,
    ) => Effect.Effect<AgentTurnResult, AgentBackendError>
    readonly continueTurn: (
      input: ContinueTurnInput,
    ) => Effect.Effect<AgentTurnResult, AgentBackendError>
    /**
     * Recover only the recorded invocation or verify the original attached session.
     * Retry also checks the current session if the original local server exited.
     */
    readonly verifyImplementStopped?: (
      input: PendingImplementStop & {
        readonly cwd: string
        readonly forRetry?: boolean
      },
    ) => Effect.Effect<void, AgentBackendError>
    /** Read-only. An unsubmitted prompt never delivered its inputs. Only a missing session permits a fresh start. */
    readonly recoverImplementTurn?: (
      input: PendingImplementStop & {
        readonly promptDigest: string
        readonly cwd: string
      },
    ) => Effect.Effect<
      AgentTurnResult | "missing" | "unsubmitted" | undefined,
      AgentBackendError
    >
    /** Only a verified cancellation before delivery leaves the queued inputs owed. */
    readonly reconcileQueuedImplementStop?: (
      input: AttachedImplementStop & {
        readonly queuedPromptId: string
        readonly cwd: string
      },
    ) => Effect.Effect<
      AgentTurnResult | "cancelled_before_delivery" | undefined,
      AgentBackendError
    >
  }
>()("@ready-for-agent/agent-backend/AgentBackend") {}
