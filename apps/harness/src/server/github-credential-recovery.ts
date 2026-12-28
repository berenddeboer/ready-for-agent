import { Context, Effect, Layer, Schedule } from "effect"
import { DbService, type DbServiceShape } from "@ready-for-agent/db-service"
import {
  GitHubService,
  type GitHubServiceError,
  isGitHubAuthenticationError,
} from "@ready-for-agent/github-service"

type RecoveryProbe = Effect.Effect<void, GitHubServiceError>

export class GitHubCredentialRecovery extends Context.Service<
  GitHubCredentialRecovery,
  {
    /** Recheck the GitHub CLI login with `probe` until it works again. */
    readonly reportFailure: (probe: RecoveryProbe) => Effect.Effect<void>
  }
>()("@ready-for-agent/harness/GitHubCredentialRecovery") {}

/**
 * Save whether the GitHub CLI login authenticated. Other failures, including HTTP
 * 403, prove neither outcome. Saving never changes the operation's own result.
 */
export const recordGitHubAuthentication =
  (db: DbServiceShape) =>
  <A>(
    operation: Effect.Effect<A, GitHubServiceError>,
  ): Effect.Effect<A, GitHubServiceError> => {
    const record = (outcome: "succeeded" | "failed") =>
      db.recordGitHubAuthentication(outcome).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not save GitHub authentication status", {
            error,
          }),
        ),
      )
    return operation.pipe(
      Effect.tap(() => record("succeeded")),
      Effect.tapError((error) =>
        isGitHubAuthenticationError(error) ? record("failed") : Effect.void,
      ),
    )
  }

const probeInterval = "2 minutes"

/** One recovery loop per runtime, created only when the GitHub login fails. */
export const githubCredentialRecoveryLayer = <R>(
  onRecovered: Effect.Effect<void, never, R>,
) =>
  Layer.effect(
    GitHubCredentialRecovery,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const context = yield* Effect.context<R>()
      let running = false
      const markIdle = () => {
        running = false
      }

      const recover = (probe: RecoveryProbe) =>
        Effect.sleep(probeInterval).pipe(
          Effect.andThen(probe),
          Effect.eventually,
          Effect.tap(() => Effect.sync(markIdle)),
          Effect.andThen(Effect.provideContext(onRecovered, context)),
          Effect.onError(() => Effect.sync(markIdle)),
        )

      const reportFailure = Effect.fn("GitHubCredentialRecovery.reportFailure")(
        function* (probe: RecoveryProbe) {
          if (running) return
          running = true
          yield* Effect.forkIn(recover(probe), scope)
        },
        Effect.uninterruptible,
      )

      return { reportFailure }
    }),
  )

/**
 * Recheck failures saved by an earlier run. The recovery loop above lives in
 * memory, and a Repository refresh need not call GitHub (for example with
 * Issues in Linear and no CI Gate), so a restart could strand the warning.
 */
export const resumeGitHubCredentialRecovery = Effect.fn(
  "resumeGitHubCredentialRecovery",
)(function* () {
  const db = yield* DbService
  const github = yield* GitHubService
  // Every Repository shares the login, so any one of them can check it.
  const [repository] = yield* db.listGitHubAuthenticationFailures
  if (repository === undefined) return
  yield* github
    .getAuthenticatedUserLogin({ forge: "github", ...repository })
    .pipe(
      // A repeated authentication failure starts the recovery loop.
      Effect.retry({
        while: (error) => !isGitHubAuthenticationError(error),
        schedule: Schedule.spaced(probeInterval),
      }),
      Effect.ignore,
    )
})
