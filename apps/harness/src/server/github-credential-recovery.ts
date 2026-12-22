import { Context, Effect, Layer, Result, Schedule } from "effect"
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
    readonly reportFailure: (input: {
      /** Null is the shared ambient credential; strings are Keymaxxer accounts. */
      readonly account: string | null
      readonly probe: RecoveryProbe
    }) => Effect.Effect<void>
  }
>()("@ready-for-agent/harness/GitHubCredentialRecovery") {}

/**
 * Save whether this credential authenticated. Other failures, including HTTP
 * 403, prove neither outcome. Saving never changes the operation's own result.
 */
export const recordGitHubAuthentication =
  (db: DbServiceShape, credential: string) =>
  <A>(
    operation: Effect.Effect<A, GitHubServiceError>,
  ): Effect.Effect<A, GitHubServiceError> => {
    const record = (outcome: "succeeded" | "failed") =>
      db.recordGitHubAuthentication(credential, outcome).pipe(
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

/** One recovery loop per runtime, created only when a GitHub credential fails. */
export const githubCredentialRecoveryLayer = <R>(
  onRecovered: Effect.Effect<void, never, R>,
) =>
  Layer.effect(
    GitHubCredentialRecovery,
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const context = yield* Effect.context<R>()
      const pending = new Map<string | null, RecoveryProbe>()
      let running = false
      const markIdle = () => {
        running = false
      }

      const recover = Effect.gen(function* () {
        for (;;) {
          const next = pending.entries().next()
          if (next.done) {
            markIdle()
            return
          }

          const [account, probe] = next.value
          yield* Effect.sleep(probeInterval)
          const result = yield* Effect.result(probe)
          pending.delete(account)
          if (Result.isFailure(result)) {
            // Give every failed credential a turn without adding another timer.
            pending.set(account, probe)
          } else {
            yield* Effect.provideContext(onRecovered, context)
          }
        }
      }).pipe(Effect.onError(() => Effect.sync(markIdle)))

      const reportFailure = Effect.fn("GitHubCredentialRecovery.reportFailure")(
        function* ({
          account,
          probe,
        }: Parameters<
          GitHubCredentialRecovery["Service"]["reportFailure"]
        >[0]) {
          if (!pending.has(account)) pending.set(account, probe)
          if (running) return
          running = true
          yield* Effect.forkIn(recover, scope)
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
)(function* (source: "ambient" | "keymaxxer") {
  const db = yield* DbService
  const github = yield* GitHubService
  const failing = yield* db.listGitHubAuthenticationFailures(source)
  // The ambient credential is shared, so one Repository can check it.
  const targets = source === "ambient" ? failing.slice(0, 1) : failing
  yield* Effect.forEach(
    targets,
    (repository) =>
      github.getAuthenticatedUserLogin({ forge: "github", ...repository }).pipe(
        // A repeated authentication failure starts the recovery loop.
        Effect.retry({
          while: (error) => !isGitHubAuthenticationError(error),
          schedule: Schedule.spaced(probeInterval),
        }),
        Effect.ignore,
      ),
    { concurrency: "unbounded", discard: true },
  )
})
