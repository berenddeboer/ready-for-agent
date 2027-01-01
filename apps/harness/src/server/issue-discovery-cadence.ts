import { Clock, Duration, Effect } from "effect"
import type {
  RepositoryId,
  RepositoryRecord,
} from "@ready-for-agent/db-service"
import type { PowerSource } from "./power-source.js"

const MINUTE_MS = 60_000

/** Time between Issue discoveries after this much inactivity (ADR 0090). */
const issueDiscoveryDelaySeconds = (inactiveMs: number): number => {
  if (inactiveMs < 30 * MINUTE_MS) return 0
  if (inactiveMs < 60 * MINUTE_MS) return 60
  if (inactiveMs < 120 * MINUTE_MS) return 120
  return 180
}

/**
 * What a scheduled poll does. `normal` and `reduced` both discover Issues; only
 * unchanged results of a `reduced` poll can lengthen the wait. `skip` leaves out
 * Issue discovery and the open pull request count.
 */
type IssueDiscoveryPlan = "normal" | "reduced" | "skip"

interface QuietRepository {
  readonly settings: string
  /** Last observed Issue change, or the first quiet discovery. */
  readonly inactiveSince: number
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
        const now = yield* Clock.currentTimeMillis
        // A clock set back starts the observation again.
        const inactiveSince = Math.min(
          quiet.get(repository.id)?.inactiveSince ?? now,
          now,
        )
        quiet.set(repository.id, {
          settings: discoverySettings(repository),
          inactiveSince,
          discoveredAt: now,
          delaySeconds: issueDiscoveryDelaySeconds(now - inactiveSince),
        })
      },
    ),
    /** Return to the normal cadence and measure inactivity from now. */
    recordChanged: Effect.fn("IssueDiscoveryCadence.recordChanged")(function* (
      repository: RepositoryRecord,
    ) {
      const now = yield* Clock.currentTimeMillis
      quiet.set(repository.id, {
        settings: discoverySettings(repository),
        inactiveSince: now,
        discoveredAt: now,
        delaySeconds: 0,
      })
    }),
    /** Discover Issues at the next poll. A failure is not Issue activity. */
    recordFailure: (repositoryId: RepositoryId) =>
      Effect.sync(() => {
        const state = quiet.get(repositoryId)
        if (state !== undefined) {
          quiet.set(repositoryId, { ...state, delaySeconds: 0 })
        }
      }),
    /** Poll sooner when discovery is due first, so its interval is exact. */
    nextPollDelay: Effect.fn("IssueDiscoveryCadence.nextPollDelay")(function* (
      repositoryId: RepositoryId,
      sampled: Duration.Duration,
    ) {
      const state = quiet.get(repositoryId)
      if (state === undefined || state.delaySeconds === 0) return sampled
      const now = yield* Clock.currentTimeMillis
      const remaining = state.discoveredAt + state.delaySeconds * 1000 - now
      return remaining > 0
        ? Duration.min(sampled, Duration.millis(remaining))
        : sampled
    }),
    delaySeconds: (repositoryId: string): number =>
      quiet.get(repositoryId)?.delaySeconds ?? 0,
  }
}

export type IssueDiscoveryCadence = ReturnType<typeof makeIssueDiscoveryCadence>
