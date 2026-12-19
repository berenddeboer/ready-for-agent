import {
  Clock,
  Context,
  Deferred,
  Effect,
  Layer,
  Ref,
  Result,
  Schema,
  Semaphore,
} from "effect"
import type { AgentBackend, AgentBackendError } from "./agent-backend.js"
import { AgentBackend as AgentBackendService } from "./agent-backend.js"
import {
  type AgentTurnTail,
  missingAgentTurnTail,
  unsupportedAgentTurnTail,
} from "./agent-turn-tail.js"
import {
  AgentBackendConfigError,
  isAgentBackendMalformedOutputError,
} from "./errors.js"
import {
  type AgentBackendRegistration,
  capabilitySupported,
  defaultAgentBackendId,
  getBuiltInAgentBackend,
  isSelectableAgentBackendId,
} from "./registry.js"
import {
  type SessionTelemetry,
  SessionTelemetryProvider,
  missingSessionTelemetry,
  unsupportedSessionTelemetry,
} from "./session-telemetry.js"
import {
  AGENT_BACKEND_IDS,
  type AgentBackendDescriptor,
  type AgentBackendId,
  type AgentBackendProvider,
  type AgentModel,
  type AgentTurnResult,
  type ContinueTurnInput,
  type InspectInput,
  type InspectResult,
  type StartTurnInput,
} from "./types.js"

export type AgentBackendStatusKind = "ready" | "unavailable"

/**
 * Per-backend readiness for one Active Agent Backend: Ready or Unavailable
 * with reason and model catalog.
 */
export type AgentBackendRuntimeStatus = {
  readonly backend: AgentBackendDescriptor
  readonly kind: AgentBackendStatusKind
  readonly reason: string | null
  readonly models: ReadonlyArray<AgentModel>
  /**
   * Last known hosting provider from inspect: a successful Ready result, or an
   * unauth ConfigError that carried identity (e.g. Claude Code Amazon Bedrock).
   */
  readonly provider: AgentBackendProvider | null
  /**
   * Non-fatal inspect warnings cached with Ready status (e.g. Bedrock catalog
   * discovery). Empty when Unavailable or when inspect reported none.
   */
  readonly warnings: ReadonlyArray<string>
}

/**
 * Singular Selected/Active status view used by GraphQL until multi-status
 * lands (#467). `selectedBackend` and `activeBackend` are the same descriptor
 * for a registry entry (no Selected≠Active limbo).
 */
export type AgentBackendStatus = {
  readonly selectedBackend: AgentBackendDescriptor
  readonly activeBackend: AgentBackendDescriptor
  readonly kind: AgentBackendStatusKind
  readonly reason: string | null
  readonly models: ReadonlyArray<AgentModel>
  readonly provider: AgentBackendProvider | null
  readonly warnings: ReadonlyArray<string>
}

export type AgentBackendPreviewKind = "ready" | "unavailable"

export type AgentBackendPreview = {
  readonly backend: AgentBackendDescriptor
  readonly kind: AgentBackendPreviewKind
  readonly reason: string | null
  readonly models: ReadonlyArray<AgentModel>
  readonly provider: AgentBackendProvider | null
  readonly warnings: ReadonlyArray<string>
}

/**
 * Non-OpenCode Save reuses a catalog newer than this. Opening Settings or
 * Implement With for those backends always inspects.
 */
export const AGENT_MODEL_CATALOG_FRESHNESS_MS = 60_000

/**
 * Settings, Implement With, and Save reuse a successful OpenCode catalog
 * newer than this. Do not expire it sooner. A missing or failed catalog is
 * not reused. Restart the Harness to load a new catalog before this ends.
 */
export const OPENCODE_AGENT_MODEL_CATALOG_FRESHNESS_MS = 15 * 60 * 1000

export type RefreshAgentModelCatalogOptions = {
  /**
   * When true, always inspect. Non-OpenCode Preview sets this. OpenCode
   * Preview and Save omit it so a successful catalog inside that backend's
   * freshness window is reused.
   */
  readonly force?: boolean
}

export const toAgentBackendPreview = (
  status: Pick<
    AgentBackendRuntimeStatus,
    "backend" | "kind" | "reason" | "models" | "provider" | "warnings"
  >,
): AgentBackendPreview => ({
  backend: status.backend,
  kind: status.kind,
  reason: status.reason,
  models: status.models,
  provider: status.provider,
  warnings: status.warnings,
})

export class AgentBackendUnavailableError extends Schema.TaggedError<AgentBackendUnavailableError>()(
  "AgentBackendUnavailableError",
  {
    message: Schema.String,
    reason: Schema.String,
  },
) {}

/** @deprecated Restart boundary removed; kept only for type narrowing during removal. */
export type AgentBackendBlockedError = AgentBackendUnavailableError

export type AgentBackendAdapter = {
  readonly inspect: AgentBackend["Service"]["inspect"]
  readonly startTurn: AgentBackend["Service"]["startTurn"]
  readonly continueTurn: AgentBackend["Service"]["continueTurn"]
  readonly verifyImplementStopped?: NonNullable<
    AgentBackend["Service"]["verifyImplementStopped"]
  >
  readonly recoverImplementTurn?: NonNullable<
    AgentBackend["Service"]["recoverImplementTurn"]
  >
  readonly reconcileQueuedImplementStop?: NonNullable<
    AgentBackend["Service"]["reconcileQueuedImplementStop"]
  >
}

export type AgentBackendTelemetry = {
  readonly getSession: (
    sessionId: string,
  ) => Effect.Effect<SessionTelemetry, never>
  readonly getTail: (sessionId: string) => Effect.Effect<AgentTurnTail, never>
}

export type ResolvedAgentBackendRuntime = {
  readonly registration: AgentBackendRegistration
  readonly adapter: AgentBackendAdapter
  readonly telemetry: AgentBackendTelemetry
}

export type ResolveAgentBackendRuntime = (
  backendId: AgentBackendId,
) => Effect.Effect<ResolvedAgentBackendRuntime, unknown>

type ActiveEntry = {
  readonly registration: AgentBackendRegistration
  readonly adapter: AgentBackendAdapter
  readonly telemetry: AgentBackendTelemetry
  readonly models: ReadonlyArray<AgentModel>
  readonly unavailableReason: string | null
  /**
   * Last known inspect provider (Ready success or unauth ConfigError identity),
   * or null when unknown / not reported.
   */
  readonly provider: AgentBackendProvider | null
  /** Non-fatal Ready warnings from the last successful inspect. */
  readonly warnings: ReadonlyArray<string>
  /**
   * Monotonic inspect generation for this entry. Bumped when an inspect starts
   * so a slower concurrent Recheck cannot apply stale provider/catalog/warning
   * state over a newer result (issue #822).
   */
  readonly inspectGeneration: number
  /**
   * Clock millis of the last applied inspect (Ready or Unavailable). Null
   * until the first apply; Save treats null as stale.
   */
  readonly catalogInspectedAt: number | null
}

const normalizeInspectProvider = (
  provider: InspectResult["provider"],
): AgentBackendProvider | null => provider ?? null

const normalizeInspectWarnings = (
  warnings: InspectResult["warnings"],
): ReadonlyArray<string> => {
  if (warnings === undefined) {
    return []
  }
  return warnings
    .map((warning) => warning.trim())
    .filter((warning) => warning.length > 0)
}

type RegistryState = {
  /** Active backends keyed by backend id. */
  readonly entries: ReadonlyMap<string, ActiveEntry>
  /**
   * Backend id used by the process-wide AgentBackend / SessionTelemetryProvider
   * proxies until lifecycle routes by captured Work Item backend (#466).
   */
  readonly proxyBackendId: AgentBackendId
}

const descriptorFor = (id: AgentBackendId): AgentBackendDescriptor => {
  const registration = getBuiltInAgentBackend(id)
  if (registration !== undefined) {
    return registration.descriptor
  }
  return { id, label: id }
}

const normalizeBackendId = (backendId: string): AgentBackendId =>
  isSelectableAgentBackendId(backendId) ? backendId : defaultAgentBackendId

const toRuntimeStatus = (entry: ActiveEntry): AgentBackendRuntimeStatus => {
  const backend = entry.registration.descriptor
  if (entry.unavailableReason !== null) {
    return {
      backend,
      kind: "unavailable",
      reason: entry.unavailableReason,
      models: [],
      // Keep last-known provider on Unavailable so Settings can still show
      // which hosting path failed when inspect previously reported one.
      provider: entry.provider,
      // Warnings are Ready-only catalog signals; clear them when Unavailable.
      warnings: [],
    }
  }
  return {
    backend,
    kind: "ready",
    reason: null,
    models: entry.models,
    provider: entry.provider,
    warnings: entry.warnings,
  }
}

/** Map a runtime status to the singular GraphQL-facing shape. */
export const toAgentBackendStatus = (
  status: AgentBackendRuntimeStatus,
): AgentBackendStatus => ({
  selectedBackend: status.backend,
  activeBackend: status.backend,
  kind: status.kind,
  reason: status.reason,
  models: status.models,
  provider: status.provider,
  warnings: status.warnings,
})

const notActiveStatus = (
  backendId: AgentBackendId,
): AgentBackendRuntimeStatus => ({
  backend: descriptorFor(backendId),
  kind: "unavailable",
  reason: "Agent Backend is not Active",
  models: [],
  provider: null,
  warnings: [],
})

const formatInspectFailure = (error: unknown): string => {
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    const message = (error as { message: string }).message.trim()
    if (message.length > 0) {
      return message
    }
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof (error as { _tag: unknown })._tag === "string"
  ) {
    return `Agent Backend inspection failed (${(error as { _tag: string })._tag})`
  }
  return "Agent Backend inspection failed"
}

/**
 * Provider identity attached to an inspect ConfigError (e.g. Claude unauth
 * with known apiProvider). Null when the failure does not carry one.
 */
const providerFromInspectFailure = (
  error: unknown,
): AgentBackendProvider | null => {
  if (
    error instanceof AgentBackendConfigError &&
    error.provider !== undefined
  ) {
    const id = error.provider.id.trim()
    const label = error.provider.label.trim()
    if (id.length > 0 && label.length > 0) {
      return { id, label }
    }
  }
  return null
}

const emptyEntry = (
  runtime: ResolvedAgentBackendRuntime,
  unavailableReason: string | null,
): ActiveEntry => ({
  registration: runtime.registration,
  adapter: runtime.adapter,
  telemetry: runtime.telemetry,
  models: [],
  unavailableReason,
  provider: null,
  warnings: [],
  inspectGeneration: 0,
  catalogInspectedAt: null,
})

export type ActiveAgentBackendShape = {
  /** Status for every Active backend (order not significant). */
  readonly listStatuses: Effect.Effect<ReadonlyArray<AgentBackendRuntimeStatus>>
  /**
   * Status for one backend if it is Active; `null` when the id is not in the
   * Active set.
   */
  readonly getBackendStatus: (
    backendId: AgentBackendId,
  ) => Effect.Effect<AgentBackendRuntimeStatus | null>
  /**
   * Singular status of the process-wide proxy backend (legacy GraphQL/lifecycle
   * surface until multi-status #467 and lifecycle routing #466).
   */
  readonly getStatus: Effect.Effect<AgentBackendStatus>
  /**
   * Make `backendIds` the exact selected-or-in-use Active set: activate and
   * inspect missing ids, drop the rest. Same-backend members that are already
   * Active are left as-is (no re-inspect; Recheck stays explicit).
   */
  readonly setSelectedOrInUse: (
    backendIds: ReadonlyArray<AgentBackendId>,
    input: InspectInput,
  ) => Effect.Effect<ReadonlyArray<AgentBackendRuntimeStatus>>
  /**
   * Hot-activate one backend on demand. Inspect failure leaves that backend
   * Active and Unavailable. When already Active, returns current status without
   * re-inspect (same-backend re-Save skips full re-inspect). Also moves the
   * process-wide proxy to this backend until lifecycle routes by captured id.
   */
  readonly activate: (
    backendId: AgentBackendId,
    input: InspectInput,
  ) => Effect.Effect<AgentBackendRuntimeStatus>
  /** Drop a backend from the Active set when it leaves selected-or-in-use. */
  readonly drop: (backendId: AgentBackendId) => Effect.Effect<void>
  /**
   * Recheck (inspect) one backend that is already Active. Does not add missing
   * ids to the Active set — use `activate` or `setSelectedOrInUse` for that.
   */
  readonly recheck: (
    backendId: AgentBackendId,
    input: InspectInput,
  ) => Effect.Effect<AgentBackendRuntimeStatus>
  /**
   * Startup-only inspect for one Active backend. Like `recheck`, but confirms a
   * transient `AgentBackendMalformedOutputError` once (bounded by the same
   * inspect input timeout) before declaring the backend Unavailable. Explicit
   * Preview and Recheck keep their single-attempt semantics; only automatic
   * Harness startup uses this method.
   */
  readonly inspectStartupBackend: (
    backendId: AgentBackendId,
    input: InspectInput,
  ) => Effect.Effect<AgentBackendRuntimeStatus>
  readonly requireAgentTurnsAllowed: (
    backendId: AgentBackendId,
  ) => Effect.Effect<void, AgentBackendUnavailableError>
  /**
   * Settings and Implement With catalog inspection. Does not activate an
   * inactive backend. OpenCode reuses a successful Harness catalog younger
   * than {@link OPENCODE_AGENT_MODEL_CATALOG_FRESHNESS_MS}. Other backends
   * always inspect. When the backend is already Active, a successful inspect
   * publishes the catalog; a failed inspect leaves the previous Active
   * catalog and readiness unchanged.
   */
  readonly preview: (
    backendId: AgentBackendId,
    input: InspectInput,
  ) => Effect.Effect<AgentBackendPreview>
  /**
   * Load the Agent Model catalog for Settings, Implement With, or Save.
   * `force` always inspects. Otherwise a reusable snapshot inside the
   * backend freshness window is reused. OpenCode reuses only a successful
   * catalog for fifteen minutes; other backends reuse any snapshot for one
   * minute. Overlapping calls for the same backend join one in-flight
   * inspect.
   */
  readonly refreshCatalog: (
    backendId: AgentBackendId,
    input: InspectInput,
    options?: RefreshAgentModelCatalogOptions,
  ) => Effect.Effect<AgentBackendPreview>
  /**
   * Serialize Config/Repository backend commits + activate with Work Item
   * creation so a concurrent Implement Now cannot capture a pre-activate
   * backend.
   */
  readonly withConfigCoordination: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>
  readonly getRegistration: (
    backendId: AgentBackendId,
  ) => Effect.Effect<AgentBackendRegistration>
  /**
   * Registration for the process-wide proxy backend (legacy until #466 routes
   * by captured Work Item backend).
   */
  readonly getActiveRegistration: Effect.Effect<AgentBackendRegistration>
  /** Dispatch startTurn to the Active adapter for `backendId`. */
  readonly startTurn: (
    backendId: AgentBackendId,
    input: StartTurnInput,
  ) => Effect.Effect<AgentTurnResult, AgentBackendError>
  /** Dispatch continueTurn to the Active adapter for `backendId`. */
  readonly continueTurn: (
    backendId: AgentBackendId,
    input: ContinueTurnInput,
  ) => Effect.Effect<AgentTurnResult, AgentBackendError>
  readonly verifyImplementStopped?: (
    backendId: AgentBackendId,
    input: Parameters<
      NonNullable<AgentBackend["Service"]["verifyImplementStopped"]>
    >[0],
  ) => Effect.Effect<void, AgentBackendError>
  readonly recoverImplementTurn?: (
    backendId: AgentBackendId,
    input: Parameters<
      NonNullable<AgentBackend["Service"]["recoverImplementTurn"]>
    >[0],
  ) => ReturnType<NonNullable<AgentBackend["Service"]["recoverImplementTurn"]>>
  readonly reconcileQueuedImplementStop?: (
    backendId: AgentBackendId,
    input: Parameters<
      NonNullable<AgentBackend["Service"]["reconcileQueuedImplementStop"]>
    >[0],
  ) => ReturnType<
    NonNullable<AgentBackend["Service"]["reconcileQueuedImplementStop"]>
  >
  /** Dispatch inspect to the Active adapter for `backendId`. */
  readonly inspectBackend: (
    backendId: AgentBackendId,
    input: InspectInput,
  ) => Effect.Effect<InspectResult, AgentBackendError>
  readonly getSessionTelemetry: (input: {
    readonly backendId: string
    readonly sessionId: string | null
  }) => Effect.Effect<SessionTelemetry>
  readonly getAgentTurnTail: (input: {
    readonly backendId: string
    readonly sessionId: string | null
  }) => Effect.Effect<AgentTurnTail>
}

export class ActiveAgentBackend extends Context.Service<
  ActiveAgentBackend,
  ActiveAgentBackendShape
>()("@ready-for-agent/agent-backend/ActiveAgentBackend") {}

export type ActiveAgentBackendLiveOptions = {
  /**
   * Initial selected-or-in-use backend ids. When empty or omitted, falls back
   * to `selectedBackendId` or the built-in default.
   */
  readonly initialBackendIds?: ReadonlyArray<AgentBackendId>
  /**
   * Single initial backend (and process-wide proxy default). Prefer
   * `initialBackendIds` when multiple backends should be Active at startup.
   */
  readonly selectedBackendId?: AgentBackendId
  readonly resolveRuntime: ResolveAgentBackendRuntime
}

/**
 * Multi-backend Active Agent Backend registry: readiness, catalog, activate,
 * recheck, and turn/telemetry dispatch by backend id. Also provides process-wide
 * AgentBackend + SessionTelemetryProvider proxies that route to the proxy
 * default backend until lifecycle routes by captured Work Item id.
 */
export const ActiveAgentBackendLive = (
  options: ActiveAgentBackendLiveOptions,
): Layer.Layer<
  ActiveAgentBackend | AgentBackendService | SessionTelemetryProvider
> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const resolveOrUnavailable = (
        backendId: AgentBackendId,
      ): Effect.Effect<ResolvedAgentBackendRuntime> =>
        options.resolveRuntime(backendId).pipe(
          Effect.catch((error) => {
            const registration = resolveActiveRegistration(backendId)
            const reason = formatInspectFailure(error)
            const failConfig = () =>
              Effect.fail(new AgentBackendConfigError({ message: reason }))
            return Effect.succeed({
              registration,
              adapter: {
                inspect: failConfig,
                startTurn: failConfig,
                continueTurn: failConfig,
              },
              telemetry: {
                getSession: (sessionId: string) =>
                  Effect.succeed(
                    unsupportedSessionTelemetry(
                      sessionId,
                      registration.descriptor,
                    ),
                  ),
                getTail: () =>
                  Effect.succeed(
                    unsupportedAgentTurnTail(registration.descriptor),
                  ),
              },
            } satisfies ResolvedAgentBackendRuntime)
          }),
        )

      const seedIds = (() => {
        const fromList = options.initialBackendIds ?? []
        if (fromList.length > 0) {
          const ids = [...new Set(fromList.map(normalizeBackendId))]
          // Ensure Config's selected backend is in the Active set even if the
          // selected-or-in-use list was incomplete, so proxy can target it.
          if (options.selectedBackendId !== undefined) {
            const preferred = normalizeBackendId(options.selectedBackendId)
            if (!ids.includes(preferred)) {
              ids.unshift(preferred)
            }
          }
          return ids
        }
        const single = options.selectedBackendId ?? defaultAgentBackendId
        return [normalizeBackendId(single)]
      })()
      // Prefer Config's selected backend as the process-wide proxy when it is
      // Active; do not use list order alone (product-default-first lists would
      // otherwise steal the proxy from a non-default harness selection).
      const preferredProxy =
        options.selectedBackendId !== undefined
          ? normalizeBackendId(options.selectedBackendId)
          : undefined
      const proxyBackendId =
        preferredProxy !== undefined && seedIds.includes(preferredProxy)
          ? preferredProxy
          : (seedIds[0] ?? defaultAgentBackendId)

      const initialEntries = new Map<string, ActiveEntry>()
      for (const id of seedIds) {
        const runtime = yield* resolveOrUnavailable(id)
        initialEntries.set(
          id,
          emptyEntry(runtime, "Agent Backend has not been inspected yet"),
        )
      }

      const stateRef = yield* Ref.make<RegistryState>({
        entries: initialEntries,
        proxyBackendId,
      })
      const inFlightRefreshRef = yield* Ref.make(
        new Map<string, Deferred.Deferred<AgentBackendPreview>>(),
      )
      const previewCacheRef = yield* Ref.make(
        new Map<
          string,
          {
            readonly preview: AgentBackendPreview
            readonly inspectedAt: number
          }
        >(),
      )
      const configCoordination = yield* Semaphore.make(1)
      const withConfigCoordination = <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, R> => configCoordination.withPermits(1)(effect)
      const previewFlightsRef = yield* Ref.make(
        new Map<string, Deferred.Deferred<void>>(),
      )

      const listStatuses = Ref.get(stateRef).pipe(
        Effect.map((state) =>
          [...state.entries.values()].map((entry) => toRuntimeStatus(entry)),
        ),
      )

      const getBackendStatus = (backendId: AgentBackendId) =>
        Ref.get(stateRef).pipe(
          Effect.map((state) => {
            const entry = state.entries.get(normalizeBackendId(backendId))
            return entry === undefined ? null : toRuntimeStatus(entry)
          }),
        )

      const getStatus = Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const entry = state.entries.get(state.proxyBackendId)
          if (entry === undefined) {
            return toAgentBackendStatus(notActiveStatus(state.proxyBackendId))
          }
          return toAgentBackendStatus(toRuntimeStatus(entry))
        }),
      )

      type EnsureOutcome = {
        readonly resolvedId: AgentBackendId
        readonly entry: ActiveEntry
        readonly created: boolean
      }

      /**
       * Install a registry entry if missing. Resolve outside the ref, then
       * install only when still absent so concurrent first-activates cannot
       * clobber a finished inspect with a fresh empty entry.
       */
      const ensureEntry = Effect.fn("ActiveAgentBackend.ensureEntry")(
        function* (backendId: AgentBackendId) {
          const resolvedId = normalizeBackendId(backendId)
          const current = yield* Ref.get(stateRef)
          const existing = current.entries.get(resolvedId)
          if (existing !== undefined) {
            return {
              resolvedId,
              entry: existing,
              created: false,
            } satisfies EnsureOutcome
          }
          const runtime = yield* resolveOrUnavailable(resolvedId)
          const candidate = emptyEntry(
            runtime,
            "Agent Backend has not been inspected yet",
          )
          return yield* Ref.modify(
            stateRef,
            (state): [EnsureOutcome, RegistryState] => {
              const present = state.entries.get(resolvedId)
              if (present !== undefined) {
                return [
                  {
                    resolvedId,
                    entry: present,
                    created: false,
                  },
                  state,
                ]
              }
              const entries = new Map(state.entries)
              entries.set(resolvedId, candidate)
              return [
                {
                  resolvedId,
                  entry: candidate,
                  created: true,
                },
                { ...state, entries },
              ]
            },
          )
        },
      )

      type InspectFailurePolicy = "mark-unavailable" | "preserve"

      type InspectActiveOutcome = {
        readonly status: AgentBackendRuntimeStatus
        /** The raw inspect failure, or null when inspect succeeded. */
        readonly failure: unknown | null
        /**
         * Catalog discovered by this inspect, even when the result was not
         * applied (backend left Active, or preserve-on-failure).
         */
        readonly discovered: AgentBackendPreview
      }

      const completePreviewFlight = (
        inspectedBackendId: AgentBackendId,
        flight: Deferred.Deferred<void>,
      ) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(flight, undefined)
          yield* Ref.update(previewFlightsRef, (current) => {
            if (current.get(inspectedBackendId) !== flight) {
              return current
            }
            const next = new Map(current)
            next.delete(inspectedBackendId)
            return next
          })
        })

      const inspectActiveEntryBody = (
        inspectedBackendId: AgentBackendId,
        entryAtStart: ActiveEntry,
        input: InspectInput,
        failurePolicy: InspectFailurePolicy,
      ): Effect.Effect<InspectActiveOutcome> =>
        Effect.gen(function* () {
          const backend = entryAtStart.registration.descriptor
          // Claim a generation before inspect so a slower earlier inspect
          // cannot clobber a newer snapshot (issue #822), including Settings
          // Preview vs Recheck. Preserve-failure releases the claim if it is
          // still current so a concurrent Recheck can still apply.
          const claimedGeneration = yield* Ref.modify(
            stateRef,
            (state): [number | null, RegistryState] => {
              const previous = state.entries.get(inspectedBackendId)
              if (
                previous === undefined ||
                previous.adapter !== entryAtStart.adapter
              ) {
                return [null, state]
              }
              const nextGeneration = previous.inspectGeneration + 1
              const entries = new Map(state.entries)
              entries.set(inspectedBackendId, {
                ...previous,
                inspectGeneration: nextGeneration,
              })
              return [nextGeneration, { ...state, entries }]
            },
          )

          const inspected = yield* Effect.result(
            entryAtStart.adapter.inspect(input),
          )
          const discovered: AgentBackendPreview = Result.isFailure(inspected)
            ? {
                backend,
                kind: "unavailable",
                reason: formatInspectFailure(inspected.failure),
                models: [],
                provider: providerFromInspectFailure(inspected.failure),
                warnings: [],
              }
            : {
                backend,
                kind: "ready",
                reason: null,
                models: inspected.success.models,
                provider: normalizeInspectProvider(inspected.success.provider),
                warnings: normalizeInspectWarnings(inspected.success.warnings),
              }

          if (claimedGeneration === null) {
            // Entry was dropped or replaced between the caller's snapshot and
            // claim (e.g. deselect/reselect installed a new adapter). Return
            // the current status when still Active under the replacement;
            // only report not-Active when the id is truly absent.
            const current = yield* getBackendStatus(inspectedBackendId)
            return {
              status: current ?? notActiveStatus(inspectedBackendId),
              failure: Result.isFailure(inspected) ? inspected.failure : null,
              discovered,
            }
          }

          const stillCurrentInspect = (state: RegistryState): boolean => {
            const previous = state.entries.get(inspectedBackendId)
            return (
              previous !== undefined &&
              previous.adapter === entryAtStart.adapter &&
              previous.inspectGeneration === claimedGeneration
            )
          }
          const applyIfCurrent = (
            mutate: (previous: ActiveEntry) => ActiveEntry,
          ) =>
            Ref.update(stateRef, (state) => {
              if (!stillCurrentInspect(state)) {
                return state
              }
              const previous = state.entries.get(inspectedBackendId)
              if (previous === undefined) {
                return state
              }
              const entries = new Map(state.entries)
              entries.set(inspectedBackendId, mutate(previous))
              return { ...state, entries }
            })
          // Recheck apply is otherwise one-shot. If Settings Preview claimed a
          // newer generation, wait it out and retry: a failed Preview restores
          // generation, and Recheck must still publish Ready or Unavailable. A
          // successful Preview is newer, so the retry stays discarded.
          // Overlapping Rechecks do not wait (no Preview flight).
          const waitForPreviewThenApply = (
            apply: Effect.Effect<void>,
          ): Effect.Effect<void> =>
            Effect.gen(function* () {
              yield* apply
              if (failurePolicy !== "mark-unavailable") {
                return
              }
              while (true) {
                const state = yield* Ref.get(stateRef)
                if (stillCurrentInspect(state)) {
                  break
                }
                const flight = (yield* Ref.get(previewFlightsRef)).get(
                  inspectedBackendId,
                )
                if (flight === undefined) {
                  yield* apply
                  break
                }
                yield* Deferred.await(flight)
                yield* apply
              }
            })
          if (Result.isFailure(inspected)) {
            if (failurePolicy === "mark-unavailable") {
              const reason = formatInspectFailure(inspected.failure)
              // Prefer provider reported with this failure (first Unavailable);
              // otherwise keep last known identity across recheck failures.
              const failureProvider = providerFromInspectFailure(
                inspected.failure,
              )
              const now = yield* Clock.currentTimeMillis
              yield* waitForPreviewThenApply(
                applyIfCurrent((previous) => ({
                  ...previous,
                  models: [],
                  unavailableReason: reason,
                  provider: failureProvider ?? previous.provider,
                  warnings: [],
                  catalogInspectedAt: now,
                })),
              )
            } else {
              yield* applyIfCurrent((previous) => ({
                ...previous,
                inspectGeneration: claimedGeneration - 1,
              }))
            }
            const status = yield* getBackendStatus(inspectedBackendId)
            return {
              status: status ?? notActiveStatus(inspectedBackendId),
              failure: inspected.failure,
              discovered,
            }
          }
          const now = yield* Clock.currentTimeMillis
          yield* waitForPreviewThenApply(
            applyIfCurrent((previous) => ({
              ...previous,
              // Atomic Ready refresh: models, provider, and warnings together.
              models: inspected.success.models,
              unavailableReason: null,
              provider: normalizeInspectProvider(inspected.success.provider),
              warnings: normalizeInspectWarnings(inspected.success.warnings),
              catalogInspectedAt: now,
            })),
          )
          const status = yield* getBackendStatus(inspectedBackendId)
          return {
            status: status ?? notActiveStatus(inspectedBackendId),
            failure: null,
            discovered,
          }
        })

      const inspectActiveEntry = (
        inspectedBackendId: AgentBackendId,
        entryAtStart: ActiveEntry,
        input: InspectInput,
        failurePolicy: InspectFailurePolicy = "mark-unavailable",
      ): Effect.Effect<InspectActiveOutcome> => {
        const body = inspectActiveEntryBody(
          inspectedBackendId,
          entryAtStart,
          input,
          failurePolicy,
        )
        if (failurePolicy !== "preserve") {
          return body
        }
        return Effect.gen(function* () {
          const flight = yield* Deferred.make<void>()
          yield* Ref.update(previewFlightsRef, (current) => {
            const next = new Map(current)
            next.set(inspectedBackendId, flight)
            return next
          })
          return yield* body.pipe(
            Effect.ensuring(completePreviewFlight(inspectedBackendId, flight)),
          )
        })
      }

      const recheck = Effect.fn("ActiveAgentBackend.recheck")(function* (
        backendId: AgentBackendId,
        input: InspectInput,
      ) {
        const resolvedId = normalizeBackendId(backendId)
        const current = yield* Ref.get(stateRef)
        const entry = current.entries.get(resolvedId)
        if (entry === undefined) {
          // Recheck does not expand the Active set.
          return notActiveStatus(resolvedId)
        }
        return (yield* inspectActiveEntry(resolvedId, entry, input)).status
      })

      const inspectStartupBackend = Effect.fn(
        "ActiveAgentBackend.inspectStartupBackend",
      )(function* (backendId: AgentBackendId, input: InspectInput) {
        const resolvedId = normalizeBackendId(backendId)
        const current = yield* Ref.get(stateRef)
        const entry = current.entries.get(resolvedId)
        if (entry === undefined) {
          // Startup inspect does not expand the Active set.
          return notActiveStatus(resolvedId)
        }
        const first = yield* inspectActiveEntry(resolvedId, entry, input)
        // Confirm once only for the transient cold-start malformed-output race;
        // definite failures (not installed, config, non-zero exit) stay final.
        if (
          first.failure === null ||
          !isAgentBackendMalformedOutputError(first.failure)
        ) {
          return first.status
        }
        const confirmed = yield* inspectActiveEntry(resolvedId, entry, input)
        return confirmed.status
      })

      const activate = Effect.fn("ActiveAgentBackend.activate")(function* (
        backendId: AgentBackendId,
        input: InspectInput,
      ) {
        const resolvedId = normalizeBackendId(backendId)
        const current = yield* Ref.get(stateRef)
        if (current.entries.has(resolvedId)) {
          // Already Active: move proxy, skip full re-inspect (Recheck explicit).
          yield* Ref.update(stateRef, (state) => ({
            ...state,
            proxyBackendId: resolvedId,
          }))
          const entry = current.entries.get(resolvedId)
          if (entry !== undefined) {
            return toRuntimeStatus(entry)
          }
        }
        // Ensure the registry row exists before retargeting the process-wide
        // proxy so concurrent AgentBackend calls never see a missing entry.
        const ensured = yield* ensureEntry(resolvedId)
        yield* Ref.update(stateRef, (state) => ({
          ...state,
          proxyBackendId: resolvedId,
        }))
        return (yield* inspectActiveEntry(
          ensured.resolvedId,
          ensured.entry,
          input,
        )).status
      })

      const drop = Effect.fn("ActiveAgentBackend.drop")(function* (
        backendId: AgentBackendId,
      ) {
        const resolvedId = normalizeBackendId(backendId)
        yield* Ref.update(stateRef, (state) => {
          if (!state.entries.has(resolvedId)) {
            return state
          }
          const entries = new Map(state.entries)
          entries.delete(resolvedId)
          let nextProxy = state.proxyBackendId
          if (nextProxy === resolvedId) {
            const remaining = entries.keys().next()
            // Prefer another Active backend; otherwise fall back to built-in
            // default rather than leaving proxy on a deleted id.
            nextProxy =
              remaining.done === true
                ? defaultAgentBackendId
                : (remaining.value as AgentBackendId)
          }
          return { entries, proxyBackendId: nextProxy }
        })
      })

      const setSelectedOrInUse = Effect.fn(
        "ActiveAgentBackend.setSelectedOrInUse",
      )(function* (
        backendIds: ReadonlyArray<AgentBackendId>,
        input: InspectInput,
      ) {
        const desired = [
          ...new Set(
            (backendIds.length > 0 ? backendIds : [defaultAgentBackendId]).map(
              normalizeBackendId,
            ),
          ),
        ]
        const current = yield* Ref.get(stateRef)
        for (const id of current.entries.keys()) {
          if (!desired.includes(id as AgentBackendId)) {
            yield* drop(id as AgentBackendId)
          }
        }
        for (const id of desired) {
          const status = yield* getBackendStatus(id)
          if (status === null) {
            // Activate (ensure + inspect) rather than recheck: recheck does
            // not expand the Active set.
            yield* ensureEntry(id).pipe(
              Effect.flatMap((ensured) =>
                inspectActiveEntry(ensured.resolvedId, ensured.entry, input),
              ),
              Effect.map((outcome) => outcome.status),
            )
          }
        }
        // Prefer keeping the previous proxy when it remains selected-or-in-use.
        yield* Ref.update(stateRef, (state) => {
          if (desired.includes(state.proxyBackendId)) {
            return state
          }
          return {
            ...state,
            proxyBackendId: desired[0] ?? defaultAgentBackendId,
          }
        })
        return yield* listStatuses
      })

      const requireAgentTurnsAllowed = (backendId: AgentBackendId) =>
        Effect.gen(function* () {
          const resolvedId = normalizeBackendId(backendId)
          const status = yield* getBackendStatus(resolvedId)
          if (status === null) {
            return yield* new AgentBackendUnavailableError({
              message: "Agent Backend is not Active",
              reason: "Agent Backend is not Active",
            })
          }
          if (status.kind === "unavailable") {
            return yield* new AgentBackendUnavailableError({
              message: status.reason ?? "Agent Backend is unavailable",
              reason: status.reason ?? "Agent Backend is unavailable",
            })
          }
        }).pipe(Effect.asVoid)

      const catalogFreshnessMs = (backendId: AgentBackendId): number =>
        backendId === AGENT_BACKEND_IDS.opencode
          ? OPENCODE_AGENT_MODEL_CATALOG_FRESHNESS_MS
          : AGENT_MODEL_CATALOG_FRESHNESS_MS

      /**
       * OpenCode only reuses a successful catalog: Ready and at least one
       * model. A missing, empty, or failed snapshot is not served, so the
       * next open inspects again. Other backends keep today's Save behavior
       * and may reuse any snapshot.
       */
      const isReusableCatalogSnapshot = (
        backendId: AgentBackendId,
        snapshot: AgentBackendPreview,
      ): boolean => {
        if (backendId !== AGENT_BACKEND_IDS.opencode) {
          return true
        }
        return snapshot.kind === "ready" && snapshot.models.length > 0
      }

      const readFreshCatalog = (
        resolvedId: AgentBackendId,
      ): Effect.Effect<AgentBackendPreview | null> =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const freshnessMs = catalogFreshnessMs(resolvedId)
          const current = yield* Ref.get(stateRef)
          const existing = current.entries.get(resolvedId)
          if (
            existing !== undefined &&
            existing.catalogInspectedAt !== null &&
            now - existing.catalogInspectedAt < freshnessMs
          ) {
            const snapshot = toAgentBackendPreview(toRuntimeStatus(existing))
            if (isReusableCatalogSnapshot(resolvedId, snapshot)) {
              return snapshot
            }
          }
          if (existing === undefined) {
            const cached = (yield* Ref.get(previewCacheRef)).get(resolvedId)
            if (
              cached !== undefined &&
              now - cached.inspectedAt < freshnessMs &&
              isReusableCatalogSnapshot(resolvedId, cached.preview)
            ) {
              return cached.preview
            }
          }
          return null
        })

      const inspectCatalog = (
        resolvedId: AgentBackendId,
        input: InspectInput,
      ): Effect.Effect<AgentBackendPreview> =>
        Effect.gen(function* () {
          const backend = descriptorFor(resolvedId)
          const current = yield* Ref.get(stateRef)
          const existing = current.entries.get(resolvedId)
          if (existing !== undefined) {
            const outcome = yield* inspectActiveEntry(
              resolvedId,
              existing,
              input,
              "preserve",
            )
            // Settings dropdown uses this payload. A successful inspect that
            // lost to a newer Recheck must still return the published catalog
            // so Save and Agent Turns see the same snapshot. A failed inspect
            // keeps `discovered` so Settings can show the Preview error
            // without marking the Active backend Unavailable. A backend that
            // left the Active set stays catalog-only (do not activate).
            if (outcome.failure === null) {
              const published = yield* getBackendStatus(resolvedId)
              if (published !== null) {
                return toAgentBackendPreview(published)
              }
            }
            return outcome.discovered
          }

          const adapter = (yield* resolveOrUnavailable(resolvedId)).adapter
          const inspected = yield* Effect.result(adapter.inspect(input))
          if (Result.isFailure(inspected)) {
            return {
              backend,
              kind: "unavailable" as const,
              reason: formatInspectFailure(inspected.failure),
              models: [] as ReadonlyArray<AgentModel>,
              provider: providerFromInspectFailure(inspected.failure),
              warnings: [] as ReadonlyArray<string>,
            }
          }
          const previewResult: AgentBackendPreview = {
            backend,
            kind: "ready",
            reason: null,
            models: inspected.success.models,
            provider: normalizeInspectProvider(inspected.success.provider),
            warnings: normalizeInspectWarnings(inspected.success.warnings),
          }
          const inspectedAt = yield* Clock.currentTimeMillis
          if (isReusableCatalogSnapshot(resolvedId, previewResult)) {
            yield* Ref.update(previewCacheRef, (cache) => {
              const next = new Map(cache)
              next.set(resolvedId, {
                preview: previewResult,
                inspectedAt,
              })
              return next
            })
          }
          return previewResult
        })

      const refreshCatalog = Effect.fn("ActiveAgentBackend.refreshCatalog")(
        function* (
          backendId: AgentBackendId,
          input: InspectInput,
          options?: RefreshAgentModelCatalogOptions,
        ) {
          const resolvedId = normalizeBackendId(backendId)
          const force = options?.force === true
          const inflight = (yield* Ref.get(inFlightRefreshRef)).get(resolvedId)
          if (inflight !== undefined) {
            return yield* Deferred.await(inflight)
          }
          if (!force) {
            const fresh = yield* readFreshCatalog(resolvedId)
            if (fresh !== null) {
              return fresh
            }
          }
          const deferred = yield* Deferred.make<AgentBackendPreview>()
          const claimed = yield* Ref.modify(
            inFlightRefreshRef,
            (
              currentInflight,
            ): [
              (
                | {
                    readonly kind: "run"
                    readonly deferred: Deferred.Deferred<AgentBackendPreview>
                  }
                | {
                    readonly kind: "join"
                    readonly deferred: Deferred.Deferred<AgentBackendPreview>
                  }
              ),
              Map<string, Deferred.Deferred<AgentBackendPreview>>,
            ] => {
              const existingInflight = currentInflight.get(resolvedId)
              if (existingInflight !== undefined) {
                return [
                  { kind: "join", deferred: existingInflight },
                  currentInflight,
                ]
              }
              const next = new Map(currentInflight)
              next.set(resolvedId, deferred)
              return [{ kind: "run", deferred }, next]
            },
          )
          if (claimed.kind === "join") {
            return yield* Deferred.await(claimed.deferred)
          }
          return yield* inspectCatalog(resolvedId, input).pipe(
            Effect.tap((previewResult) =>
              Deferred.succeed(claimed.deferred, previewResult),
            ),
            Effect.tapCause((cause) =>
              Deferred.failCause(claimed.deferred, cause),
            ),
            Effect.ensuring(
              Ref.update(inFlightRefreshRef, (currentInflight) => {
                const next = new Map(currentInflight)
                next.delete(resolvedId)
                return next
              }),
            ),
          )
        },
      )

      const preview = (
        backendId: AgentBackendId,
        input: InspectInput,
      ): Effect.Effect<AgentBackendPreview> => {
        const resolvedId = normalizeBackendId(backendId)
        if (resolvedId === AGENT_BACKEND_IDS.opencode) {
          return refreshCatalog(resolvedId, input)
        }
        return refreshCatalog(resolvedId, input, { force: true })
      }

      const getRegistration = (backendId: AgentBackendId) =>
        Ref.get(stateRef).pipe(
          Effect.map((state) => {
            const resolvedId = normalizeBackendId(backendId)
            const entry = state.entries.get(resolvedId)
            if (entry !== undefined) {
              return entry.registration
            }
            return resolveActiveRegistration(resolvedId)
          }),
        )

      const getActiveRegistration = Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const entry = state.entries.get(state.proxyBackendId)
          if (entry !== undefined) {
            return entry.registration
          }
          return resolveActiveRegistration(state.proxyBackendId)
        }),
      )

      const requireActiveEntry = (
        backendId: AgentBackendId,
      ): Effect.Effect<ActiveEntry, AgentBackendError> =>
        Ref.get(stateRef).pipe(
          Effect.flatMap((state) => {
            const resolvedId = normalizeBackendId(backendId)
            const entry = state.entries.get(resolvedId)
            if (entry === undefined) {
              return Effect.fail(
                new AgentBackendConfigError({
                  message: `Agent Backend is not Active: ${resolvedId}`,
                }),
              )
            }
            return Effect.succeed(entry)
          }),
        )

      const startTurn = (
        backendId: AgentBackendId,
        input: StartTurnInput,
      ): Effect.Effect<AgentTurnResult, AgentBackendError> =>
        requireActiveEntry(backendId).pipe(
          Effect.flatMap((entry) => entry.adapter.startTurn(input)),
        )

      const continueTurn = (
        backendId: AgentBackendId,
        input: ContinueTurnInput,
      ): Effect.Effect<AgentTurnResult, AgentBackendError> =>
        requireActiveEntry(backendId).pipe(
          Effect.flatMap((entry) => entry.adapter.continueTurn(input)),
        )

      const inspectBackend = (
        backendId: AgentBackendId,
        input: InspectInput,
      ): Effect.Effect<InspectResult, AgentBackendError> =>
        requireActiveEntry(backendId).pipe(
          Effect.flatMap((entry) => entry.adapter.inspect(input)),
        )

      // Recovery is read-only even when the backend's model catalog is unavailable.
      const recoveryEntry = (backendId: AgentBackendId) =>
        Ref.get(stateRef).pipe(
          Effect.flatMap((state) =>
            state.entries.get(backendId) === undefined
              ? resolveOrUnavailable(backendId)
              : Effect.succeed(state.entries.get(backendId)),
          ),
        )

      const verifyImplementStopped: NonNullable<
        ActiveAgentBackend["Service"]["verifyImplementStopped"]
      > = (backendId, input) =>
        recoveryEntry(backendId).pipe(
          Effect.flatMap(
            (entry) =>
              entry?.adapter.verifyImplementStopped?.(input) ??
              Effect.fail(
                new AgentBackendConfigError({
                  message: `Cannot verify that session ${input.sessionId} stopped on ${backendId}.`,
                }),
              ),
          ),
        )

      const recoverImplementTurn: NonNullable<
        ActiveAgentBackend["Service"]["recoverImplementTurn"]
      > = (backendId, input) =>
        recoveryEntry(backendId).pipe(
          Effect.flatMap(
            (entry) =>
              entry?.adapter.recoverImplementTurn?.(input) ??
              Effect.fail(
                new AgentBackendConfigError({
                  message: `Cannot read the original Implement turn on ${backendId}.`,
                }),
              ),
          ),
        )

      const reconcileQueuedImplementStop: NonNullable<
        ActiveAgentBackend["Service"]["reconcileQueuedImplementStop"]
      > = (backendId, input) =>
        recoveryEntry(backendId).pipe(
          Effect.flatMap(
            (entry) =>
              entry?.adapter.reconcileQueuedImplementStop?.(input) ??
              Effect.fail(
                new AgentBackendConfigError({
                  message: `Cannot verify queued prompt ${input.queuedPromptId} in session ${input.sessionId}.`,
                }),
              ),
          ),
        )

      const getSessionTelemetry = Effect.fn(
        "ActiveAgentBackend.getSessionTelemetry",
      )(function* (input: {
        readonly backendId: string
        readonly sessionId: string | null
      }) {
        const registration =
          getBuiltInAgentBackend(input.backendId) ??
          resolveActiveRegistration(
            isSelectableAgentBackendId(input.backendId)
              ? input.backendId
              : defaultAgentBackendId,
          )
        const backend = registration.descriptor
        if (!capabilitySupported(registration, "SessionTelemetry")) {
          return unsupportedSessionTelemetry(input.sessionId ?? "", backend)
        }
        if (input.sessionId === null || input.sessionId.trim() === "") {
          return missingSessionTelemetry("", backend)
        }
        const state = yield* Ref.get(stateRef)
        const entry = state.entries.get(registration.descriptor.id)
        if (entry !== undefined) {
          return yield* entry.telemetry.getSession(input.sessionId)
        }
        // Historical provenance for a non-active backend: build telemetry once.
        const runtime = yield* resolveOrUnavailable(registration.descriptor.id)
        return yield* runtime.telemetry.getSession(input.sessionId)
      })

      const getAgentTurnTail = Effect.fn("ActiveAgentBackend.getAgentTurnTail")(
        function* (input: {
          readonly backendId: string
          readonly sessionId: string | null
        }) {
          const registration =
            getBuiltInAgentBackend(input.backendId) ??
            resolveActiveRegistration(
              isSelectableAgentBackendId(input.backendId)
                ? input.backendId
                : defaultAgentBackendId,
            )
          const backend = registration.descriptor
          if (!capabilitySupported(registration, "AgentTurnTail")) {
            return unsupportedAgentTurnTail(backend)
          }
          if (input.sessionId === null || input.sessionId.trim() === "") {
            return missingAgentTurnTail(backend)
          }
          const state = yield* Ref.get(stateRef)
          const entry = state.entries.get(registration.descriptor.id)
          if (entry !== undefined) {
            return yield* entry.telemetry.getTail(input.sessionId)
          }
          const runtime = yield* resolveOrUnavailable(
            registration.descriptor.id,
          )
          return yield* runtime.telemetry.getTail(input.sessionId)
        },
      )

      const activeService = ActiveAgentBackend.of({
        listStatuses,
        getBackendStatus,
        getStatus,
        setSelectedOrInUse,
        activate,
        drop,
        recheck,
        inspectStartupBackend,
        requireAgentTurnsAllowed,
        preview,
        refreshCatalog,
        withConfigCoordination,
        getRegistration,
        getActiveRegistration,
        startTurn,
        continueTurn,
        verifyImplementStopped,
        recoverImplementTurn,
        reconcileQueuedImplementStop,
        inspectBackend,
        getSessionTelemetry,
        getAgentTurnTail,
      })

      const agentBackendService = AgentBackendService.of({
        inspect: (input) =>
          Ref.get(stateRef).pipe(
            Effect.flatMap((state) => {
              const entry = state.entries.get(state.proxyBackendId)
              if (entry === undefined) {
                return Effect.fail(
                  new AgentBackendConfigError({
                    message: `Agent Backend is not Active: ${state.proxyBackendId}`,
                  }),
                )
              }
              return entry.adapter.inspect(input)
            }),
          ),
        startTurn: (input) =>
          Ref.get(stateRef).pipe(
            Effect.flatMap((state) => {
              const entry = state.entries.get(state.proxyBackendId)
              if (entry === undefined) {
                return Effect.fail(
                  new AgentBackendConfigError({
                    message: `Agent Backend is not Active: ${state.proxyBackendId}`,
                  }),
                )
              }
              return entry.adapter.startTurn(input)
            }),
          ),
        continueTurn: (input) =>
          Ref.get(stateRef).pipe(
            Effect.flatMap((state) => {
              const entry = state.entries.get(state.proxyBackendId)
              if (entry === undefined) {
                return Effect.fail(
                  new AgentBackendConfigError({
                    message: `Agent Backend is not Active: ${state.proxyBackendId}`,
                  }),
                )
              }
              return entry.adapter.continueTurn(input)
            }),
          ),
      })

      const telemetryService = SessionTelemetryProvider.of({
        getSession: (sessionId) =>
          Ref.get(stateRef).pipe(
            Effect.flatMap((state) => {
              const entry = state.entries.get(state.proxyBackendId)
              if (entry === undefined) {
                return Effect.succeed(
                  unsupportedSessionTelemetry(
                    sessionId,
                    descriptorFor(state.proxyBackendId),
                  ),
                )
              }
              return entry.telemetry.getSession(sessionId)
            }),
          ),
        getTail: (sessionId) =>
          Ref.get(stateRef).pipe(
            Effect.flatMap((state) => {
              const entry = state.entries.get(state.proxyBackendId)
              if (entry === undefined) {
                return Effect.succeed(
                  unsupportedAgentTurnTail(descriptorFor(state.proxyBackendId)),
                )
              }
              return entry.telemetry.getTail(sessionId)
            }),
          ),
      })

      return Layer.mergeAll(
        Layer.succeed(ActiveAgentBackend, activeService),
        Layer.succeed(AgentBackendService, agentBackendService),
        Layer.succeed(SessionTelemetryProvider, telemetryService),
      )
    }),
  )

export const resolveActiveRegistration = (
  selectedBackendId: string,
): AgentBackendRegistration => {
  const selected = getBuiltInAgentBackend(selectedBackendId)
  if (selected !== undefined) {
    return selected
  }
  const fallback = getBuiltInAgentBackend(defaultAgentBackendId)
  if (fallback === undefined) {
    throw new Error("Built-in OpenCode Agent Backend registration is missing")
  }
  return fallback
}
