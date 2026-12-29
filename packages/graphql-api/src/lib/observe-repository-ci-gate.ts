import { Clock, Effect, Result } from "effect"
import { ulid } from "ulidx"
import {
  type CiFailureIncidentDefinitionRecord,
  type CiFailureIncidentRecord,
  type CiGateDefinitionObservationRecord,
  type CiGateDefinitionRecord,
  type CiGateRecoveryReason,
  type CiGateSnapshotRecord,
  type CommitCiGateSnapshotInput,
  DbService,
  type RepositoryRecord,
  StaleCiGateSelectionError,
} from "@ready-for-agent/db-service"
import {
  type CiGateDefinitionObservation,
  type CiGateFailedJobEvidence,
  type CiGateObservation,
  type CiGateObservedRun,
  type ForgeOperationOrigin,
  ciGateOrderKeyOf,
  classifyCiGateObservedRun,
  compareCiGateRunOrder,
  formatUserFacingError,
  sortCiGateRunsNewestFirst,
} from "@ready-for-agent/forge-contract"
import {
  WorkItemLifecycle,
  forgeObservation,
} from "@ready-for-agent/work-item-lifecycle"

export type RepositoryCiGateStatus = "disabled" | "open" | "closed" | "degraded"

export const ciGateObservationErrorMessage = (error: unknown): string => {
  const formatted = formatUserFacingError(error, "CI Gate observation failed")
  return formatted.trim() === "" ? "CI Gate observation failed" : formatted
}

const isPermissionError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false
  }
  const record = error as {
    readonly statusCode?: unknown
    readonly message?: unknown
  }
  if (record.statusCode === 403) {
    return true
  }
  return (
    typeof record.message === "string" &&
    (record.message.includes("Actions read required") ||
      record.message.includes("API/pipeline read required") ||
      record.message.includes("Build read required"))
  )
}

const runIdFromIdentity = (runIdentity: string): string => {
  const separator = runIdentity.indexOf(":")
  return separator === -1 ? runIdentity : runIdentity.slice(0, separator)
}

const isSameObservedRun = (
  runIdentity: string,
  lastRunIdentity: string,
): boolean =>
  runIdentity === lastRunIdentity ||
  runIdFromIdentity(runIdentity) === runIdFromIdentity(lastRunIdentity)

const newlyObservedRuns = (
  runs: readonly CiGateObservedRun[],
  lastRunIdentity: string | null,
  lastOrderKey: string | null,
): readonly CiGateObservedRun[] => {
  if (lastRunIdentity === null) {
    return runs
  }
  if (lastOrderKey !== null && lastOrderKey !== "") {
    return runs.filter((run) => {
      const orderKey = ciGateOrderKeyOf(run)
      if (orderKey === null) {
        return !isSameObservedRun(run.runIdentity, lastRunIdentity)
      }
      return compareCiGateRunOrder(orderKey, lastOrderKey) > 0
    })
  }
  const next: CiGateObservedRun[] = []
  for (const run of runs) {
    next.push(run)
    if (isSameObservedRun(run.runIdentity, lastRunIdentity)) {
      break
    }
  }
  return next
}
type CiGateDecisiveObservation = {
  readonly kind: "failure" | "success"
  readonly run: CiGateObservedRun
}

const isThrottle = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  (error as { readonly _tag?: unknown })._tag === "GitHubThrottledError"

const reduceObservedRuns = (
  runs: readonly CiGateObservedRun[],
  previousLatchIdentity: string | null,
) => {
  let latestDecisive: {
    readonly kind: "failure" | "success"
    readonly run: CiGateObservedRun
  } | null = null
  let olderFailure: CiGateObservedRun | null = null
  let latchedRunStillNewerThanSuccess = false
  for (const run of runs) {
    const kind = classifyCiGateObservedRun(run)
    const isPreviousLatch =
      previousLatchIdentity !== null &&
      isSameObservedRun(run.runIdentity, previousLatchIdentity)
    if (latestDecisive === null) {
      if (isPreviousLatch && kind !== "success") {
        latchedRunStillNewerThanSuccess = true
      }
      if (kind === "failure" || kind === "success") {
        latestDecisive = { kind, run }
      }
      continue
    }
    if (
      latestDecisive.kind === "success" &&
      kind === "failure" &&
      olderFailure === null
    ) {
      olderFailure = run
    }
  }
  return { latestDecisive, olderFailure, latchedRunStillNewerThanSuccess }
}

const labelsFor = (
  identities: readonly string[],
  definitions: readonly CiGateDefinitionRecord[],
): string =>
  identities
    .map(
      (identity) =>
        definitions.find((definition) => definition.identity === identity)
          ?.displayLabel ?? identity,
    )
    .join(", ")

const incidentId = (): string => `cfi-${ulid()}`

const copyIncident = (
  incident: CiFailureIncidentRecord,
  patch: Partial<CiFailureIncidentRecord>,
): CiFailureIncidentRecord => ({
  ...incident,
  ...patch,
  definitions: patch.definitions ?? incident.definitions,
})

type OriginalFailedJob = CiGateFailedJobEvidence & {
  readonly definitionIdentity: string
}

const wakeMergeHoldsIfGateNotClosed = (
  repositoryId: string,
  status: RepositoryCiGateStatus,
) =>
  status === "closed"
    ? Effect.void
    : Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        yield* lifecycle
          .releaseWaitingForCiRepair(repositoryId)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "Failed releasing Waiting for CI Repair Work Items",
                { repositoryId, error: String(error) },
              ),
            ),
          )
      })

export const deriveRepositoryCiGateStatus = (input: {
  readonly selectedCount: number
  readonly observations: readonly CiGateDefinitionObservationRecord[]
}): RepositoryCiGateStatus => {
  if (input.selectedCount === 0) {
    return "disabled"
  }
  if (input.observations.some((observation) => observation.failureLatched)) {
    return "closed"
  }
  if (
    input.observations.some(
      (observation) => observation.observationError !== null,
    )
  ) {
    return "degraded"
  }
  return "open"
}

const unavailableObservation = (input: {
  readonly previous: CiGateDefinitionObservationRecord | undefined
  readonly identity: string
  readonly observedAt: Date
  readonly reason: "permission" | "not_found" | "error"
  readonly message: string
}): CiGateDefinitionObservationRecord => ({
  identity: input.identity,
  lastObservedAt: input.observedAt,
  lastRunIdentity: input.previous?.lastRunIdentity ?? null,
  lastRunHtmlUrl: input.previous?.lastRunHtmlUrl ?? null,
  lastHeadSha: input.previous?.lastHeadSha ?? null,
  lastHeadRef: input.previous?.lastHeadRef ?? null,
  lastEvent: input.previous?.lastEvent ?? null,
  lastRawStatus: input.previous?.lastRawStatus ?? null,
  lastRawConclusion: input.previous?.lastRawConclusion ?? null,
  lastRunCreatedAt: input.previous?.lastRunCreatedAt ?? null,
  lastRunUpdatedAt: input.previous?.lastRunUpdatedAt ?? null,
  failureLatched: input.previous?.failureLatched ?? false,
  latchedRunIdentity: input.previous?.latchedRunIdentity ?? null,
  latchedRunHtmlUrl: input.previous?.latchedRunHtmlUrl ?? null,
  lastRunOrderKey: input.previous?.lastRunOrderKey ?? null,
  latchedRunOrderKey: input.previous?.latchedRunOrderKey ?? null,
  lastEarlyJobFailure: input.previous?.lastEarlyJobFailure === true,
  observationError: input.message,
  observationErrorKind: input.reason,
})

const applyObservedRuns = (input: {
  readonly previous: CiGateDefinitionObservationRecord | undefined
  readonly identity: string
  readonly observedAt: Date
  readonly runs: readonly CiGateObservedRun[]
  readonly ignorePreviousLatch: boolean
}): {
  readonly observation: CiGateDefinitionObservationRecord
  readonly sameObservationResolvedFailure: CiGateObservedRun | null
  readonly latestDecisive: CiGateDecisiveObservation | null
} => {
  const lastSeen = input.ignorePreviousLatch
    ? null
    : (input.previous?.lastRunIdentity ?? null)
  const lastOrderKey = input.ignorePreviousLatch
    ? null
    : (input.previous?.lastRunOrderKey ?? null)
  const previousLatchIdentity = input.ignorePreviousLatch
    ? null
    : input.previous?.failureLatched === true
      ? input.previous.latchedRunIdentity
      : null
  const sorted = sortCiGateRunsNewestFirst(input.runs)
  const fresh = newlyObservedRuns(sorted, lastSeen, lastOrderKey)
  const reducedFresh = reduceObservedRuns(fresh, previousLatchIdentity)
  const reduced = reduceObservedRuns(sorted, previousLatchIdentity)
  const latest = sorted[0]
  let failureLatched = input.ignorePreviousLatch
    ? false
    : (input.previous?.failureLatched ?? false)
  let latchedRunIdentity = input.ignorePreviousLatch
    ? null
    : (input.previous?.latchedRunIdentity ?? null)
  let latchedRunHtmlUrl = input.ignorePreviousLatch
    ? null
    : (input.previous?.latchedRunHtmlUrl ?? null)
  let latchedRunOrderKey = input.ignorePreviousLatch
    ? null
    : (input.previous?.latchedRunOrderKey ?? null)
  if (reduced.latestDecisive?.kind === "failure") {
    failureLatched = true
    latchedRunIdentity = reduced.latestDecisive.run.runIdentity
    latchedRunHtmlUrl = reduced.latestDecisive.run.htmlUrl
    latchedRunOrderKey = reduced.latestDecisive.run.orderKey ?? null
  } else if (reduced.latestDecisive?.kind === "success") {
    const successClearsLatch =
      previousLatchIdentity === null ||
      isSameObservedRun(
        reduced.latestDecisive.run.runIdentity,
        previousLatchIdentity,
      ) ||
      !reduced.latchedRunStillNewerThanSuccess
    if (successClearsLatch) {
      failureLatched = false
      latchedRunIdentity = null
      latchedRunHtmlUrl = null
      latchedRunOrderKey = null
    }
  }
  const sameObservationResolvedFailure =
    !input.ignorePreviousLatch &&
    !(input.previous?.failureLatched ?? false) &&
    reducedFresh.latestDecisive?.kind === "success"
      ? reducedFresh.olderFailure
      : null
  const previousRun = input.ignorePreviousLatch ? undefined : input.previous
  return {
    observation: {
      identity: input.identity,
      lastObservedAt: input.observedAt,
      lastRunIdentity: latest?.runIdentity ?? lastSeen,
      lastRunHtmlUrl: latest?.htmlUrl ?? previousRun?.lastRunHtmlUrl ?? null,
      lastHeadSha: latest?.headSha ?? previousRun?.lastHeadSha ?? null,
      lastHeadRef: latest?.headRef ?? previousRun?.lastHeadRef ?? null,
      lastEvent: latest?.event ?? previousRun?.lastEvent ?? null,
      lastRawStatus: latest?.rawStatus ?? previousRun?.lastRawStatus ?? null,
      // A new run with no conclusion must not keep the previous run's conclusion.
      // Otherwise a still-pending newest run is later read as a success.
      lastRawConclusion:
        latest === undefined
          ? (previousRun?.lastRawConclusion ?? null)
          : (latest.rawConclusion ?? null),
      lastRunCreatedAt:
        latest?.createdAt ?? previousRun?.lastRunCreatedAt ?? null,
      lastRunUpdatedAt:
        latest?.updatedAt ?? previousRun?.lastRunUpdatedAt ?? null,
      failureLatched,
      latchedRunIdentity,
      latchedRunHtmlUrl,
      // A new run with no order key must not keep the previous run's key.
      // An empty poll keeps the previous run, including its key and flag.
      lastRunOrderKey:
        latest === undefined
          ? (previousRun?.lastRunOrderKey ?? null)
          : (latest.orderKey ?? null),
      latchedRunOrderKey,
      lastEarlyJobFailure:
        latest === undefined
          ? previousRun?.lastEarlyJobFailure === true
          : latest.earlyJobFailure === true,
      observationError: null,
      observationErrorKind: null,
    },
    sameObservationResolvedFailure,
    latestDecisive: reduced.latestDecisive,
  }
}

const observationFromAdapter = (input: {
  readonly previous: CiGateDefinitionObservationRecord | undefined
  readonly observedAt: Date
  readonly result: CiGateDefinitionObservation
  readonly ignorePreviousLatch: boolean
}): {
  readonly observation: CiGateDefinitionObservationRecord
  readonly sameObservationResolvedFailure: CiGateObservedRun | null
  readonly latestDecisive: CiGateDecisiveObservation | null
} => {
  if (input.result.kind === "unavailable") {
    return {
      observation: unavailableObservation({
        previous: input.ignorePreviousLatch ? undefined : input.previous,
        identity: input.result.identity,
        observedAt: input.observedAt,
        reason: input.result.reason,
        message: input.result.message,
      }),
      sameObservationResolvedFailure: null,
      latestDecisive: null,
    }
  }
  return applyObservedRuns({
    previous: input.previous,
    identity: input.result.identity,
    observedAt: input.observedAt,
    runs: input.result.runs,
    ignorePreviousLatch: input.ignorePreviousLatch,
  })
}

type ObservationInput = {
  readonly repository: RepositoryRecord
  readonly origin: ForgeOperationOrigin
  /** Settings refreshes belong to the selection persisted by that save. */
  readonly expectedRevision?: string | null
}

const observeRepositoryCiGateBody = Effect.fn("observeRepositoryCiGate.body")(
  function* (input: ObservationInput) {
    const db = yield* DbService
    const { definitions, revision } = yield* db.loadCiGateSelection(
      input.repository.id,
    )
    if (
      input.expectedRevision !== undefined &&
      revision !== input.expectedRevision
    ) {
      return yield* new StaleCiGateSelectionError({
        repositoryId: input.repository.id,
      })
    }
    const expectedSelection = {
      forge: input.repository.forge,
      forgeHost: input.repository.forgeHost,
      projectPath: input.repository.projectPath,
      revision,
    }
    const previous = yield* db.loadCiGateSnapshot(input.repository.id)
    const nowMs = yield* Clock.currentTimeMillis
    const observedAt = new Date(nowMs)
    const previousStatus = deriveRepositoryCiGateStatus({
      selectedCount: previous.observations.length,
      observations: previous.observations,
    })

    if (definitions.length === 0) {
      const incidentsToUpsert: CiFailureIncidentRecord[] = []
      if (previous.activeIncident !== null) {
        incidentsToUpsert.push(
          copyIncident(previous.activeIncident, {
            status: "resolved",
            resolvedAt: observedAt,
            recoveryReason: "empty_selection",
            summary: "CI Gate recovered: CI Gate selection cleared.",
          }),
        )
      }
      yield* db.commitCiGateSnapshot({
        repositoryId: input.repository.id,
        expectedSelection,
        defaultBranch: previous.state?.defaultBranch ?? null,
        lastObservedAt: observedAt,
        observations: [],
        incidentsToUpsert,
      })
      if (previousStatus !== "disabled") {
        yield* Effect.logInfo("Repository CI Gate disabled", {
          repositoryId: input.repository.id,
          status: "disabled",
          recoveryReason: "empty_selection",
        })
      }
      yield* wakeMergeHoldsIfGateNotClosed(input.repository.id, "disabled")
      return
    }

    const previousByIdentity = new Map(
      previous.observations.map((observation) => [
        observation.identity,
        observation,
      ]),
    )
    const removedIdentities = previous.observations
      .map((observation) => observation.identity)
      .filter(
        (identity) =>
          !definitions.some((definition) => definition.identity === identity),
      )

    const forgeRepository = {
      forge: input.repository.forge,
      forgeHost: input.repository.forgeHost,
      projectPath: input.repository.projectPath,
    }
    const observationsAdapter = yield* forgeObservation(input.repository)
    let snapshot = previous
    let defaultBranch = previous.state?.defaultBranch ?? null
    let branchChanged = false
    let stopForThrottle = false

    const selectedObservations = () =>
      snapshot.observations.filter((observation) =>
        definitions.some(
          (definition) => definition.identity === observation.identity,
        ),
      )

    const commitProgress = Effect.fn("commitCiGateDefinitionProgress")(
      function* (progress: {
        readonly observation: CiGateDefinitionObservationRecord
        readonly originalFailedJob?: OriginalFailedJob
        readonly failedRun?: {
          readonly identity: string
          readonly run: CiGateObservedRun
        }
        readonly sameObservationFailures: readonly {
          readonly identity: string
          readonly run: CiGateObservedRun
        }[]
      }) {
        const { observation } = progress
        if (observation.observationError !== null) {
          yield* Effect.logWarning("CI Gate live observation failed", {
            repositoryId: input.repository.id,
            definitionIdentity: observation.identity,
            error: observation.observationError,
          })
        }
        const observations = replaceObservation(observation)
        let recoveryIfCleared: CiGateRecoveryReason = "newer_success"
        if (branchChanged) {
          recoveryIfCleared = "default_branch_changed"
        } else if (removedIdentities.length > 0) {
          const successClearedLatch = observations.some((current) => {
            const prior = previousByIdentity.get(current.identity)
            return (
              prior?.failureLatched === true &&
              current.failureLatched === false &&
              current.observationError === null
            )
          })
          recoveryIfCleared = successClearedLatch
            ? "newer_success"
            : "definition_removed"
        }
        yield* commitWithIncidents({
          repository: input.repository,
          expectedSelection,
          defaultBranch,
          observedAt,
          definitions,
          previous: snapshot,
          observations,
          removedIdentities,
          ...(progress.originalFailedJob === undefined
            ? {}
            : { originalFailedJob: progress.originalFailedJob }),
          ...(progress.failedRun === undefined
            ? {}
            : { failedRun: progress.failedRun }),
          sameObservationFailures: progress.sameObservationFailures,
          recoveryIfCleared,
          previousStatus: deriveRepositoryCiGateStatus({
            selectedCount: snapshot.observations.length,
            observations: snapshot.observations,
          }),
        })
        snapshot = yield* db.loadCiGateSnapshot(input.repository.id)
        yield* Effect.logDebug("CI Gate observation committed", {
          repositoryId: input.repository.id,
          definitionIdentity: observation.identity,
          latestRunIdentity: observation.lastRunIdentity,
          liveObservationFailed: observation.observationError !== null,
        })
      },
    )

    const replaceObservation = (
      updated: CiGateDefinitionObservationRecord,
    ): CiGateDefinitionObservationRecord[] => {
      const without = selectedObservations().filter(
        (observation) => observation.identity !== updated.identity,
      )
      // The incident summary lists failures in this order. Keep it the same
      // whichever definition was observed last.
      return [...without, updated].sort((left, right) =>
        left.identity < right.identity ? -1 : 1,
      )
    }

    for (const definition of definitions) {
      if (stopForThrottle) {
        break
      }
      const prior = snapshot.observations.find(
        (observation) => observation.identity === definition.identity,
      )
      const original =
        input.repository.forge === "github"
          ? snapshot.activeIncident?.definitions.find(
              (entry) =>
                entry.identity === definition.identity &&
                (entry.firstFailedJobName == null ||
                  entry.firstFailedJobHtmlUrl == null),
            )
          : undefined
      const lastRunIdentities: { [definitionIdentity: string]: string } = {}
      if (
        prior?.lastRunIdentity !== null &&
        prior?.lastRunIdentity !== undefined &&
        prior.lastRunIdentity !== ""
      ) {
        lastRunIdentities[definition.identity] = prior.lastRunIdentity
      }
      const adapterResult: Result.Result<CiGateObservation, unknown> =
        yield* observationsAdapter
          .observeCiGate(
            forgeRepository,
            {
              definitionIdentities: [definition.identity],
              lastRunIdentities,
              ...(original?.firstFailedRunIdentity == null
                ? {}
                : {
                    originalFailedRunIdentities: {
                      [definition.identity]: original.firstFailedRunIdentity,
                    },
                  }),
            },
            { origin: input.origin },
          )
          .pipe(Effect.result)
      if (Result.isFailure(adapterResult)) {
        const message = ciGateObservationErrorMessage(adapterResult.failure)
        const reason = isPermissionError(adapterResult.failure)
          ? ("permission" as const)
          : ("error" as const)
        const failed = unavailableObservation({
          previous: branchChanged ? undefined : prior,
          identity: definition.identity,
          observedAt,
          reason,
          message,
        })
        yield* commitProgress({
          observation: failed,
          sameObservationFailures: [],
        })
        if (isThrottle(adapterResult.failure)) {
          stopForThrottle = true
        }
        continue
      }
      const observation = adapterResult.success
      if (
        defaultBranch !== null &&
        defaultBranch !== observation.defaultBranch
      ) {
        branchChanged = true
      }
      defaultBranch = observation.defaultBranch
      const result =
        observation.observations.find(
          (entry) => entry.identity === definition.identity,
        ) ??
        ({
          identity: definition.identity,
          kind: "unavailable",
          reason: "error",
          message: `CI Gate Definition ${definition.identity} could not be observed`,
        } satisfies CiGateDefinitionObservation)
      const applied = observationFromAdapter({
        previous: prior,
        observedAt,
        result,
        ignorePreviousLatch: branchChanged,
      })
      yield* commitProgress({
        observation: applied.observation,
        ...(result.kind === "observed" && result.originalFailedJob !== undefined
          ? {
              originalFailedJob: {
                ...result.originalFailedJob,
                definitionIdentity: definition.identity,
              },
            }
          : {}),
        ...(applied.latestDecisive?.kind === "failure"
          ? {
              failedRun: {
                identity: definition.identity,
                run: applied.latestDecisive.run,
              },
            }
          : {}),
        sameObservationFailures:
          applied.sameObservationResolvedFailure === null
            ? []
            : [
                {
                  identity: definition.identity,
                  run: applied.sameObservationResolvedFailure,
                },
              ],
      })
    }
  },
)

export const observeRepositoryCiGate = Effect.fn("observeRepositoryCiGate")(
  function* (input: ObservationInput) {
    yield* observeRepositoryCiGateBody(input)
    const lifecycle = yield* WorkItemLifecycle
    // Every successful observation, including the first after startup.
    // The method cannot fail the caller.
    yield* lifecycle.considerAutomaticCiRepair(input.repository.id)
  },
  Effect.catchTag("StaleCiGateSelectionError", () => Effect.void),
)

const commitWithIncidents = Effect.fn("commitCiGateIncidents")(
  function* (input: {
    readonly repository: RepositoryRecord
    readonly expectedSelection: NonNullable<
      CommitCiGateSnapshotInput["expectedSelection"]
    >
    readonly defaultBranch: string | null
    readonly observedAt: Date
    readonly definitions: readonly CiGateDefinitionRecord[]
    readonly previous: CiGateSnapshotRecord
    readonly observations: readonly CiGateDefinitionObservationRecord[]
    readonly removedIdentities: readonly string[]
    readonly originalFailedJob?: OriginalFailedJob
    readonly failedRun?: {
      readonly identity: string
      readonly run: CiGateObservedRun
    }
    readonly sameObservationFailures: readonly {
      readonly identity: string
      readonly run: CiGateObservedRun
    }[]
    readonly recoveryIfCleared: CiGateRecoveryReason
    readonly previousStatus: RepositoryCiGateStatus
  }) {
    const db = yield* DbService
    const latched = input.observations.filter(
      (observation) => observation.failureLatched,
    )
    const nowClosed = latched.length > 0
    const wasClosed = input.previous.observations.some(
      (observation) => observation.failureLatched,
    )
    const incidentsToUpsert: CiFailureIncidentRecord[] = []
    const repositoryId = input.repository.id

    const enrichOriginalJob = (entry: CiFailureIncidentDefinitionRecord) => {
      const evidence = input.originalFailedJob
      const failedRun = input.failedRun
      const job =
        evidence?.definitionIdentity === entry.identity &&
        evidence.runIdentity === entry.firstFailedRunIdentity
          ? evidence.job
          : failedRun?.identity === entry.identity &&
              failedRun.run.runIdentity === entry.firstFailedRunIdentity
            ? failedRun.run.failedJob
            : undefined
      if (
        job === undefined ||
        (entry.firstFailedJobName != null &&
          job.name != null &&
          entry.firstFailedJobName !== job.name) ||
        (entry.firstFailedJobHtmlUrl != null &&
          job.htmlUrl != null &&
          entry.firstFailedJobHtmlUrl !== job.htmlUrl)
      ) {
        return entry
      }
      return {
        ...entry,
        firstFailedJobName: entry.firstFailedJobName ?? job.name,
        firstFailedJobHtmlUrl: entry.firstFailedJobHtmlUrl ?? job.htmlUrl,
      }
    }

    const definitionEntries = (identities: readonly string[]) =>
      identities.map((identity) => {
        const selected = input.definitions.find(
          (definition) => definition.identity === identity,
        )
        const observation = input.observations.find(
          (entry) => entry.identity === identity,
        )
        const failure = input.sameObservationFailures.find(
          (entry) => entry.identity === identity,
        )
        const failedJob =
          failure?.run.failedJob ??
          (input.failedRun?.identity === identity &&
          input.failedRun.run.runIdentity === observation?.latchedRunIdentity
            ? input.failedRun.run.failedJob
            : undefined)
        return {
          identity,
          displayLabel: selected?.displayLabel ?? identity,
          firstFailedRunIdentity:
            failure?.run.runIdentity ??
            observation?.latchedRunIdentity ??
            observation?.lastRunIdentity ??
            null,
          firstFailedRunHtmlUrl:
            failure?.run.htmlUrl ??
            observation?.latchedRunHtmlUrl ??
            observation?.lastRunHtmlUrl ??
            null,
          firstFailedJobName: failedJob?.name ?? null,
          firstFailedJobHtmlUrl: failedJob?.htmlUrl ?? null,
          joinedAt: input.observedAt,
        }
      })

    if (
      input.recoveryIfCleared === "default_branch_changed" &&
      input.previous.activeIncident !== null
    ) {
      incidentsToUpsert.push(
        copyIncident(input.previous.activeIncident, {
          status: "resolved",
          resolvedAt: input.observedAt,
          recoveryReason: "default_branch_changed",
          summary: "CI Gate recovered: default branch changed.",
        }),
      )
    }

    if (nowClosed) {
      const latchedIdentities = latched.map(
        (observation) => observation.identity,
      )
      const openOnNewBranch =
        input.recoveryIfCleared === "default_branch_changed"
      if (
        input.previous.activeIncident === null ||
        !wasClosed ||
        openOnNewBranch
      ) {
        incidentsToUpsert.push({
          id: incidentId(),
          repositoryId,
          status: "open",
          openedAt: input.observedAt,
          resolvedAt: null,
          recoveryReason: null,
          summary: `CI Gate closed: ${labelsFor(latchedIdentities, input.definitions)} failed.`,
          definitions: definitionEntries(latchedIdentities),
        })
      } else {
        const existing = new Set(
          input.previous.activeIncident.definitions.map(
            (definition) => definition.identity,
          ),
        )
        const joined = latchedIdentities.filter(
          (identity) => !existing.has(identity),
        )
        incidentsToUpsert.push(
          copyIncident(input.previous.activeIncident, {
            summary: `CI Gate closed: ${labelsFor(latchedIdentities, input.definitions)} failed.`,
            definitions: [
              ...input.previous.activeIncident.definitions.map(
                enrichOriginalJob,
              ),
              ...definitionEntries(joined),
            ],
          }),
        )
      }
    } else if (
      wasClosed &&
      input.previous.activeIncident !== null &&
      input.recoveryIfCleared !== "default_branch_changed"
    ) {
      const reasonSummary: Record<CiGateRecoveryReason, string> = {
        newer_success: `CI Gate recovered: newer success on ${labelsFor(
          input.previous.activeIncident.definitions.map(
            (definition) => definition.identity,
          ),
          input.definitions,
        )}.`,
        definition_removed: "CI Gate recovered: CI Gate Definition removed.",
        empty_selection: "CI Gate recovered: CI Gate selection cleared.",
        default_branch_changed: "CI Gate recovered: default branch changed.",
      }
      incidentsToUpsert.push(
        copyIncident(input.previous.activeIncident, {
          status: "resolved",
          resolvedAt: input.observedAt,
          recoveryReason: input.recoveryIfCleared,
          summary: reasonSummary[input.recoveryIfCleared],
          definitions:
            input.previous.activeIncident.definitions.map(enrichOriginalJob),
        }),
      )
    } else if (
      input.sameObservationFailures.length > 0 &&
      input.previous.activeIncident === null
    ) {
      const identities = input.sameObservationFailures.map(
        (entry) => entry.identity,
      )
      incidentsToUpsert.push({
        id: incidentId(),
        repositoryId,
        status: "resolved",
        openedAt:
          input.sameObservationFailures[0]?.run.createdAt ?? input.observedAt,
        resolvedAt: input.observedAt,
        recoveryReason: "newer_success",
        summary: `CI Gate recovered: newer success on ${labelsFor(identities, input.definitions)}.`,
        definitions: definitionEntries(identities),
      })
    }

    yield* db.commitCiGateSnapshot({
      repositoryId: input.repository.id,
      expectedSelection: input.expectedSelection,
      defaultBranch: input.defaultBranch,
      lastObservedAt: input.observedAt,
      observations: input.observations,
      incidentsToUpsert,
    })

    const nextStatus = deriveRepositoryCiGateStatus({
      selectedCount: input.definitions.length,
      observations: input.observations,
    })
    if (nextStatus !== input.previousStatus) {
      yield* Effect.logInfo("Repository CI Gate status changed", {
        repositoryId: input.repository.id,
        from: input.previousStatus,
        status: nextStatus,
      })
    }
    yield* wakeMergeHoldsIfGateNotClosed(input.repository.id, nextStatus)
  },
)
