import { Clock, Effect } from "effect"
import type {
  RepositoryId,
  RepositoryRecord,
} from "@ready-for-agent/db-service"
import type { PowerSource } from "./power-source.js"

/** Longest deliberate wait between Issue discoveries (ADR 0090). */
const ISSUE_DISCOVERY_MAX_DELAY_SECONDS = 10 * 60

/** Unchanged results an unpaused Repository returns at the normal cadence. */
const UNPAUSED_GRACE_RESULTS = 2

/** 2, 4, 8, then 10 minutes. A Paused Repository starts at its first result. */
const issueDiscoveryDelaySeconds = (
  unchangedResults: number,
  paused: boolean,
): number => {
  const level = unchangedResults - (paused ? 0 : UNPAUSED_GRACE_RESULTS)
  return level <= 0
    ? 0
    : Math.min(60 * 2 ** level, ISSUE_DISCOVERY_MAX_DELAY_SECONDS)
}

/**
 * What a scheduled poll does. `normal` and `reduced` both discover Issues; only
 * unchanged results of a `reduced` poll lengthen the wait. `skip` leaves out
 * Issue discovery and the open pull request count.
 */
type IssueDiscoveryPlan = "normal" | "reduced" | "skip"

interface QuietRepository {
  readonly settings: string
  readonly unchangedResults: number
  readonly discoveredAt: number
  readonly delaySeconds: number
}

/** Settings that decide which Issues are found or how soon they matter. */
const discoverySettings = (repository: RepositoryRecord): string =>
  JSON.stringify([
    repository.paused,
    repository.forge,
    repository.forgeHost,
    repository.projectPath,
    repository.issueTracker,
    repository.linearProjectId,
    repository.includeAllIssueAuthors,
  ])

/**
 * Battery policy for Issue discovery. Polls keep their schedule, so each one
 * can notice external power, an unpause or new work and discover at once.
 * State is process-local: a restarted Harness begins at the normal cadence.
 */
export const makeIssueDiscoveryCadence = (
  readPower: Effect.Effect<PowerSource>,
) => {
  const quiet = new Map<string, QuietRepository>()
  const restore = (repositoryId: RepositoryId) =>
    Effect.sync(() => {
      quiet.delete(repositoryId)
    })
  return {
    plan: Effect.fn("IssueDiscoveryCadence.plan")(function* <R>(
      repository: RepositoryRecord,
      needsCurrentIssues: Effect.Effect<boolean, never, R>,
    ) {
      const normal: IssueDiscoveryPlan = "normal"
      const reduced: IssueDiscoveryPlan = "reduced"
      const skip: IssueDiscoveryPlan = "skip"
      if ((yield* readPower) !== "battery" || (yield* needsCurrentIssues)) {
        yield* restore(repository.id)
        return normal
      }
      const state = quiet.get(repository.id)
      if (state === undefined) return reduced
      if (state.settings !== discoverySettings(repository)) {
        yield* restore(repository.id)
        return reduced
      }
      // Wall-clock time, so time spent asleep counts. A clock set back must
      // not extend the wait.
      const elapsed = (yield* Clock.currentTimeMillis) - state.discoveredAt
      return elapsed >= 0 && elapsed < state.delaySeconds * 1000
        ? skip
        : reduced
    }),
    recordUnchanged: Effect.fn("IssueDiscoveryCadence.recordUnchanged")(
      function* (repository: RepositoryRecord) {
        const unchangedResults =
          (quiet.get(repository.id)?.unchangedResults ?? 0) + 1
        quiet.set(repository.id, {
          settings: discoverySettings(repository),
          unchangedResults,
          discoveredAt: yield* Clock.currentTimeMillis,
          delaySeconds: issueDiscoveryDelaySeconds(
            unchangedResults,
            repository.paused,
          ),
        })
      },
    ),
    /** Discover Issues at the next poll and start again from the beginning. */
    restore,
    delaySeconds: (repositoryId: string): number =>
      quiet.get(repositoryId)?.delaySeconds ?? 0,
  }
}

export type IssueDiscoveryCadence = ReturnType<typeof makeIssueDiscoveryCadence>
