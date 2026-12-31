import type { Scope } from "effect"
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Latch,
  Layer,
  Option,
  Schema,
} from "effect"
import { SqlClient as SqlClientModule } from "effect/sql"
import type { SqlClient } from "effect/sql/SqlClient"
import type {
  AgentBackendError,
  AgentTurnResult,
  ContinueTurnInput,
  InspectInput,
  InspectResult,
  StartTurnInput,
  TrackImplementStop,
} from "@ready-for-agent/agent-backend"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import { DbService, type DbServiceShape } from "@ready-for-agent/db-service"
import {
  type OperationalLifecycleStep,
  STEP_RUN_REASON,
  WAITING_FOR_AGENT_TURN_MESSAGE,
  WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
} from "./types.js"

const DEFAULT_LIMITS = { model: 2, local: 5 }
const CONFIG_RECHECK_INTERVAL = Duration.millis(200)
const WAIT_REASON_REFRESH_INTERVAL = Duration.seconds(1)

/** Units of each resource an activity takes while it runs. */
export type CapacityDemand = {
  readonly model: 0 | 1
  readonly local: 0 | 1
}

/** An Agent Turn that can edit code or run builds or tests. */
export const AGENT_WORK: CapacityDemand = { model: 1, local: 1 }
/** An Agent Turn that only reads, decides or writes text. */
export const AGENT_DECISION: CapacityDemand = { model: 1, local: 0 }
/** A pre-commit check the harness runs, directly or through `git commit`. */
export const LOCAL_WORK: CapacityDemand = { model: 0, local: 1 }
/**
 * Any other operation the harness runs itself, such as a checkout, install or
 * push. It never waits, but it starts the Step Run: a later wait for an agent
 * must not run the operation again.
 */
export const HARNESS_WORK: CapacityDemand = { model: 0, local: 0 }

/** Closest to merged first. Taken from the Lifecycle Step, not the activity. */
const STAGE_RANK = { pull_request: 0, review: 1, build: 2 } as const
export type SchedulingStage = keyof typeof STAGE_RANK

export const schedulingStage = (
  step: OperationalLifecycleStep,
): SchedulingStage => {
  switch (step) {
    case "create_worktree":
    case "install_dependencies":
    case "implement":
    case "assess_changes":
    case "pre_commit":
      return "build"
    case "review":
    case "validate_spec":
      return "review"
    default:
      return "pull_request"
  }
}

export type LimitingResource = "model" | "local"

/** Step Run reason shown while the named limit causes a wait. */
export const capacityWaitReason = (resource: LimitingResource) =>
  resource === "model"
    ? {
        code: STEP_RUN_REASON.waitingForAgentTurn,
        message: WAITING_FOR_AGENT_TURN_MESSAGE,
      }
    : {
        code: STEP_RUN_REASON.waitingForLocalCapacity,
        message: WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
      }

export const isCapacityWaitReason = (reasonCode: string | null): boolean =>
  reasonCode === STEP_RUN_REASON.waitingForAgentTurn ||
  reasonCode === STEP_RUN_REASON.waitingForLocalCapacity

/** One entry on the waiting list, and the grant it turns into. */
export type CapacityRequest = {
  readonly demand: CapacityDemand
  /** A resource the last scheduling pass found missing. */
  readonly lacking: () => LimitingResource
  /** Resolves once granted. Reports the limiting resource when it changes. */
  readonly awaitGrant: <E, R>(
    onLimit: (resource: LimitingResource) => Effect.Effect<void, E, R>,
  ) => Effect.Effect<void, E, R>
  /** Withdraw while waiting, or give the capacity back. Safe to repeat. */
  readonly release: Effect.Effect<void>
}

/**
 * Tracks whether a Step Run has had any capacity yet. Its first request that
 * cannot be granted at once ends the attempt: the runner puts the Step Run
 * back to Queued, waits, and starts it again with `request` in hand.
 */
export type StepRunAdmission = {
  started: boolean
  request: CapacityRequest | undefined
  readonly deferred: Deferred.Deferred<void>
}

export const makeStepRunAdmission = (
  request?: CapacityRequest,
): StepRunAdmission => ({
  started: false,
  request,
  deferred: Deferred.makeUnsafe<void>(),
})

/**
 * Ambient Step Run identity for the fiber executing a Lifecycle Step handler.
 * Orders its capacity requests and projects its wait state.
 */
export type CurrentStepRunValue = {
  readonly stepRunId: string
  readonly repositoryId: string
  readonly step?: OperationalLifecycleStep
  readonly ciRepair?: boolean
  /** The Work Item's checkout runs elsewhere, so it takes no local capacity. */
  readonly remote?: boolean
  readonly workItemCreatedAt?: number
  readonly admission?: StepRunAdmission
} | null

export const CurrentStepRun = Context.Reference<CurrentStepRunValue>(
  "@ready-for-agent/work-item-lifecycle/CurrentStepRun",
  { defaultValue: () => null },
)

/** Work to start immediately after an Agent Turn is granted capacity. */
export const OnAgentTurnAdmitted = Context.Reference<Effect.Effect<void>>(
  "@ready-for-agent/work-item-lifecycle/OnAgentTurnAdmitted",
  { defaultValue: () => Effect.void },
)

/** What an Agent Turn takes. Work that can use the machine is the default. */
const AgentTurnDemand = Context.Reference<CapacityDemand>(
  "@ready-for-agent/work-item-lifecycle/AgentTurnDemand",
  { defaultValue: () => AGENT_WORK },
)

/** Mark an Agent Turn as read-only, a decision or text: no local capacity. */
export const asAgentDecision = Effect.provideService(
  AgentTurnDemand,
  AGENT_DECISION,
)

/** Capacity the current fiber already holds, so nested work counts once. */
const HeldCapacity = Context.Reference<CapacityDemand>(
  "@ready-for-agent/work-item-lifecycle/HeldCapacity",
  { defaultValue: (): CapacityDemand => ({ model: 0, local: 0 }) },
)

export interface AgentBackendService {
  readonly startTurn: (
    input: StartTurnInput,
  ) => Effect.Effect<AgentTurnResult, AgentBackendError>
  readonly continueTurn: (
    input: ContinueTurnInput,
  ) => Effect.Effect<AgentTurnResult, AgentBackendError>
  readonly inspect: (
    input: InspectInput,
  ) => Effect.Effect<InspectResult, AgentBackendError>
}

/**
 * Captured Agent Backend id for the Work Item whose Step Run is executing.
 * Lifecycle sets this for the handler fiber so Agent Turns and Session ops
 * route to the captured adapter instead of re-resolving settings each turn.
 */
export type CurrentCapturedAgentBackendIdValue = string | null

export const CurrentCapturedAgentBackendId =
  Context.Reference<CurrentCapturedAgentBackendIdValue>(
    "@ready-for-agent/work-item-lifecycle/CurrentCapturedAgentBackendId",
    { defaultValue: () => null },
  )

/**
 * Records the stop obligation of each turn the current Step Run starts, so an
 * unconfirmed stop outlives the Step Run. Implement passes its own tracker.
 */
export const CurrentTurnStopTracker = Context.Reference<
  TrackImplementStop | undefined
>("@ready-for-agent/work-item-lifecycle/CurrentTurnStopTracker", {
  defaultValue: () => undefined,
})

type SavedStepRunReason = {
  readonly reasonCode: string | null
  readonly reasonMessage: string | null
}

/** Groups calls made with no ambient Step Run, such as direct test calls. */
const NO_REPOSITORY = "@ready-for-agent/work-item-lifecycle/no-repository"

const GuaranteedMinSqlRow = Schema.Struct({
  id: Schema.String,
  guaranteedMin: Schema.Int,
})

type Entry = {
  readonly demand: CapacityDemand
  readonly repositoryId: string
  readonly ciRepair: boolean
  readonly stage: SchedulingStage
  readonly workItemCreatedAt: number
  readonly arrival: number
  readonly granted: Deferred.Deferred<void>
  status: "waiting" | "granted" | "released"
  lacking: LimitingResource
}

/**
 * The scheduler's state and its one pass. Every method is synchronous, so a
 * grant, a release and a withdrawal can never interleave.
 */
const makeScheduler = () => {
  let limits: Record<LimitingResource, number> = DEFAULT_LIMITS
  let minimums: ReadonlyMap<string, number> = new Map()
  const used = { model: 0, local: 0 }
  const activeTurns = new Map<string, number>()
  const lastGranted = new Map<string, number>()
  const waiting = new Set<Entry>()
  let arrivals = 0
  let grants = 0

  const belowMinimum = (entry: Entry) =>
    entry.demand.model > 0 &&
    (activeTurns.get(entry.repositoryId) ?? 0) <
      (minimums.get(entry.repositoryId) ?? 0)

  /** Lowest first, compared left to right. */
  const orderKey = (entry: Entry) => [
    entry.ciRepair ? 0 : 1,
    STAGE_RANK[entry.stage],
    belowMinimum(entry) ? 0 : 1,
    lastGranted.get(entry.repositoryId) ?? 0,
    entry.workItemCreatedAt,
    entry.arrival,
  ]

  const comesBefore = (left: Entry, right: Entry) => {
    const rightKey = orderKey(right)
    for (const [index, value] of orderKey(left).entries()) {
      const other = rightKey[index] ?? 0
      if (value !== other) return value < other
    }
    return false
  }

  /** CI Repair never waits, but `count` still charges it to the limits. */
  const missingResource = ({
    ciRepair,
    demand,
  }: Entry): LimitingResource | undefined =>
    ciRepair
      ? undefined
      : demand.model > 0 && used.model >= limits.model
        ? "model"
        : demand.local > 0 && used.local >= limits.local
          ? "local"
          : undefined

  const count = (entry: Entry, change: 1 | -1) => {
    used.model += change * entry.demand.model
    used.local += change * entry.demand.local
    if (entry.demand.model > 0) {
      activeTurns.set(
        entry.repositoryId,
        (activeTurns.get(entry.repositoryId) ?? 0) + change,
      )
    }
  }

  /**
   * Consider each waiting request once, best first. Grants move minimums and
   * recency, so the next best is chosen again after each one. A request that
   * does not fit is skipped and reserves nothing.
   */
  const pass = () => {
    const remaining = new Set(waiting)
    while (remaining.size > 0) {
      let next: Entry | undefined
      for (const entry of remaining) {
        if (next === undefined || comesBefore(entry, next)) next = entry
      }
      if (next === undefined) return
      remaining.delete(next)
      const missing = missingResource(next)
      if (missing !== undefined) {
        next.lacking = missing
        continue
      }
      waiting.delete(next)
      next.status = "granted"
      count(next, 1)
      grants += 1
      lastGranted.set(next.repositoryId, grants)
      Deferred.doneUnsafe(next.granted, Effect.void)
    }
  }

  return {
    hasWaiting: () => waiting.size > 0,
    configure: (
      nextLimits: Record<LimitingResource, number>,
      nextMinimums: ReadonlyMap<string, number>,
    ) => {
      limits = nextLimits
      minimums = nextMinimums
    },
    pass,
    submit: (demand: CapacityDemand, stepRun: CurrentStepRunValue): Entry => {
      arrivals += 1
      const entry: Entry = {
        demand,
        repositoryId: stepRun?.repositoryId ?? NO_REPOSITORY,
        ciRepair: stepRun?.ciRepair ?? false,
        stage:
          stepRun?.step === undefined ? "build" : schedulingStage(stepRun.step),
        workItemCreatedAt: stepRun?.workItemCreatedAt ?? 0,
        arrival: arrivals,
        granted: Deferred.makeUnsafe<void>(),
        status: "waiting",
        lacking: demand.model > 0 ? "model" : "local",
      }
      waiting.add(entry)
      pass()
      return entry
    },
    release: (entry: Entry) => {
      const { status } = entry
      entry.status = "released"
      if (status === "waiting") {
        waiting.delete(entry)
      } else if (status === "granted") {
        count(entry, -1)
        pass()
      }
    },
  }
}

export type CapacityGate = {
  /** Run `effect` once its demand is free, holding it until the effect ends. */
  readonly withCapacity: <A, E, R>(
    demand: CapacityDemand,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>
}

/** The one gate all lifecycle work in this process shares. */
export class SharedCapacityGate extends Context.Service<
  SharedCapacityGate,
  CapacityGate
>()("@ready-for-agent/work-item-lifecycle/SharedCapacityGate") {}

/** Hold capacity when a shared gate is provided; otherwise just run. */
export const withCapacity = <A, E, R>(
  demand: CapacityDemand,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.serviceOption(SharedCapacityGate).pipe(
    Effect.flatMap((gate) =>
      Option.isSome(gate) ? gate.value.withCapacity(demand, effect) : effect,
    ),
  )

/**
 * Build the shared gate for model and local machine capacity. The pass runs
 * when a request arrives, when capacity is released, and on a periodic check
 * for changed limits. Lowering a limit never interrupts running work.
 *
 * A wait inside a Step Run that already had capacity marks the running Step
 * Run with the limiting resource and freezes its clocks through
 * `session_wait_started_at`. A first wait is handed to the runner instead, see
 * {@link StepRunAdmission}.
 */
export const makeCapacityGate = (
  db: Pick<DbServiceShape, "getConfig" | "notifyWorkItemsChanged">,
  sql: Pick<SqlClient, "unsafe">,
): Effect.Effect<CapacityGate, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scheduler = makeScheduler()

    const refreshLimits = Effect.gen(function* () {
      const config = yield* db.getConfig
      const rows = yield* sql
        .unsafe(
          `SELECT id, guaranteed_min_concurrent_agent_turns AS guaranteedMin
           FROM repository
           WHERE guaranteed_min_concurrent_agent_turns IS NOT NULL`,
        )
        .pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.Array(GuaranteedMinSqlRow)),
          ),
        )
      scheduler.configure(
        {
          model: Math.max(1, config.maxConcurrentAgentTurns),
          local: Math.max(1, config.maxConcurrentWorkItems),
        },
        new Map(rows.map((row) => [row.id, row.guaranteedMin])),
      )
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not refresh the concurrency limits", {
          error,
        }),
      ),
    )

    // Only blocked requests need to notice a change to the configured limits.
    // An arrival or release already runs a scheduling pass synchronously.
    const waiting = yield* Latch.make()
    yield* Effect.gen(function* () {
      for (;;) {
        if (!scheduler.hasWaiting()) {
          waiting.closeUnsafe()
          yield* waiting.await
          continue
        }
        yield* Effect.sleep(CONFIG_RECHECK_INTERVAL)
        if (scheduler.hasWaiting()) {
          yield* refreshLimits
          scheduler.pass()
        }
      }
    }).pipe(Effect.forkScoped)

    const toRequest = (entry: Entry): CapacityRequest => ({
      demand: entry.demand,
      lacking: () => entry.lacking,
      awaitGrant: (onLimit) =>
        Effect.gen(function* () {
          let reported: LimitingResource | undefined
          while (entry.status === "waiting") {
            if (entry.lacking !== reported) {
              reported = entry.lacking
              yield* onLimit(reported)
            }
            yield* Deferred.await(entry.granted).pipe(
              Effect.timeoutOption(WAIT_REASON_REFRESH_INTERVAL),
            )
          }
        }),
      release: Effect.sync(() => scheduler.release(entry)),
    })

    const markWaiting = (
      resource: LimitingResource,
    ): Effect.Effect<SavedStepRunReason | null> =>
      Effect.gen(function* () {
        const current = yield* CurrentStepRun
        if (current === null) {
          return null
        }
        const rows = (yield* sql.unsafe(
          `SELECT reason_code, reason_message, session_wait_started_at
           FROM step_run
           WHERE id = ? AND status = 'running'`,
          [current.stepRunId],
        )) as readonly {
          readonly reason_code: string | null
          readonly reason_message: string | null
          readonly session_wait_started_at: number | null
        }[]
        const row = rows[0]
        if (row === undefined) {
          return null
        }
        const alreadyWaiting = isCapacityWaitReason(row.reason_code)
        const saved: SavedStepRunReason = {
          reasonCode: alreadyWaiting ? null : row.reason_code,
          reasonMessage: alreadyWaiting ? null : row.reason_message,
        }
        const reason = capacityWaitReason(resource)
        const now = yield* Clock.currentTimeMillis
        // Keep the original wait start if already waiting (idempotent re-mark).
        const waitStartedAt = row.session_wait_started_at ?? now
        yield* sql.unsafe(
          `UPDATE step_run
           SET reason_code = ?,
               reason_message = ?,
               session_wait_started_at = ?,
               updated_at = ?
           WHERE id = ?
             AND status = 'running'`,
          [reason.code, reason.message, waitStartedAt, now, current.stepRunId],
        )
        yield* db.notifyWorkItemsChanged(current.repositoryId)
        return saved
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Failed to update capacity wait state on Step Run",
            { waiting: true, error },
          ).pipe(Effect.as(null)),
        ),
      )

    const clearWaiting = (
      saved: SavedStepRunReason | null,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const current = yield* CurrentStepRun
        if (current === null) {
          return
        }
        const now = yield* Clock.currentTimeMillis
        const rows = (yield* sql.unsafe(
          `SELECT session_wait_started_at, session_wait_ms
           FROM step_run
           WHERE id = ?
             AND status = 'running'
             AND reason_code IN (?, ?)`,
          [
            current.stepRunId,
            STEP_RUN_REASON.waitingForAgentTurn,
            STEP_RUN_REASON.waitingForLocalCapacity,
          ],
        )) as readonly {
          readonly session_wait_started_at: number | null
          readonly session_wait_ms: number | null
        }[]
        const row = rows[0]
        if (row === undefined) {
          return
        }
        const openWaitMs =
          row.session_wait_started_at === null
            ? 0
            : Math.max(0, now - row.session_wait_started_at)
        const sessionWaitMs = Math.max(0, row.session_wait_ms ?? 0) + openWaitMs
        yield* sql.unsafe(
          `UPDATE step_run
           SET reason_code = ?,
               reason_message = ?,
               session_wait_ms = ?,
               session_wait_started_at = NULL,
               updated_at = ?
           WHERE id = ?
             AND status = 'running'
             AND reason_code IN (?, ?)`,
          [
            saved?.reasonCode ?? null,
            saved?.reasonMessage ?? null,
            sessionWaitMs,
            now,
            current.stepRunId,
            STEP_RUN_REASON.waitingForAgentTurn,
            STEP_RUN_REASON.waitingForLocalCapacity,
          ],
        )
        yield* db.notifyWorkItemsChanged(current.repositoryId)
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Failed to update capacity wait state on Step Run",
            { waiting: false, error },
          ),
        ),
        Effect.asVoid,
      )

    /** Wait inside a Step Run that has already done work. */
    const waitMidStep = (request: CapacityRequest): Effect.Effect<void> =>
      Effect.gen(function* () {
        let saved: SavedStepRunReason | null = null
        yield* request
          .awaitGrant((resource) =>
            markWaiting(resource).pipe(
              Effect.tap((reason) =>
                Effect.sync(() => {
                  saved ??= reason
                }),
              ),
            ),
          )
          .pipe(
            Effect.onExit(() =>
              // A stalled database must not hold up Pause or Interrupt.
              Effect.suspend(() => clearWaiting(saved)).pipe(
                Effect.interruptible,
              ),
            ),
          )
      })

    const withCapacity: CapacityGate["withCapacity"] = (requested, effect) =>
      Effect.gen(function* () {
        const stepRun = yield* CurrentStepRun
        const demand: CapacityDemand = stepRun?.remote
          ? { ...requested, local: 0 }
          : requested
        const admission = stepRun?.admission
        if (demand.model === 0 && demand.local === 0) {
          if (admission?.started === false) {
            admission.started = true
            // Granted for an activity this attempt has not reached.
            if (admission.request !== undefined) {
              yield* admission.request.release
            }
          }
          return yield* effect
        }
        const held = yield* HeldCapacity
        if (held.model >= demand.model && held.local >= demand.local) {
          return yield* effect
        }
        yield* refreshLimits

        // Taking capacity and wiring its release must not straddle an
        // interruption, or an interrupt in between would leak it.
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            // Only a Step Run without capacity yet can hold a request over.
            const prior =
              admission?.started === false ? admission.request : undefined
            let request: CapacityRequest
            let granted = false
            if (
              prior !== undefined &&
              prior.demand.model === demand.model &&
              prior.demand.local === demand.local
            ) {
              request = prior
              granted = true
            } else {
              if (prior !== undefined) yield* prior.release
              const entry = scheduler.submit(demand, stepRun)
              if (entry.status === "waiting") waiting.openUnsafe()
              request = toRequest(entry)
              granted = entry.status === "granted"
            }
            if (admission !== undefined && !admission.started) {
              admission.request = request
              if (!granted) {
                yield* Deferred.succeed(admission.deferred, undefined)
                return yield* restore(Effect.never)
              }
              admission.started = true
            }
            return yield* restore(
              Effect.gen(function* () {
                if (!granted) yield* waitMidStep(request)
                return yield* effect.pipe(
                  Effect.provideService(HeldCapacity, demand),
                )
              }),
            ).pipe(Effect.ensuring(request.release))
          }),
        )
      })

    return { withCapacity }
  })

/** Charge each Agent Turn to the gate. `inspect` takes no capacity. */
export const limitAgentTurns = (
  backend: AgentBackendService,
  gate: CapacityGate,
): AgentBackendService => {
  const withTurn = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const demand = yield* AgentTurnDemand
      const onAdmitted = yield* OnAgentTurnAdmitted
      return yield* gate.withCapacity(
        demand,
        onAdmitted.pipe(Effect.andThen(effect)),
      )
    })
  return AgentBackend.of({
    startTurn: (input) => withTurn(backend.startTurn(input)),
    continueTurn: (input) => withTurn(backend.continueTurn(input)),
    inspect: (input) => backend.inspect(input),
  })
}

/** One gate for the process. Provide this wherever lifecycle steps run. */
export const SharedCapacityGateLive = Layer.effect(
  SharedCapacityGate,
  Effect.gen(function* () {
    const db = yield* DbService
    const sql = yield* SqlClientModule.SqlClient
    return yield* makeCapacityGate(db, sql)
  }),
)
