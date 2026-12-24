import { Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import {
  DbService,
  RemoteExecution,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import {
  OWNED_OPENCODE_SERVER_MISSING_MESSAGE,
  type OwnedOpenCodeServer,
  runRemoteCommand,
} from "@ready-for-agent/opencode"
import {
  LifecycleStepFailedError,
  RemoteCheckout,
  RemoteExecutionUnavailableError,
} from "@ready-for-agent/work-item-lifecycle"
import {
  type RemoteAttempt,
  type makeRemoteCheckoutScope,
  terminateRecordedMicrovm,
} from "./remote-checkout.js"
import { sendCheckoutCredential } from "./remote-checkout-credential.js"

const Settings = Schema.fromJsonString(RemoteExecution)

const declaresBootstrap = (miseConfig: string) => {
  try {
    const config: { tasks?: unknown } = Bun.TOML.parse(miseConfig)
    return (
      typeof config.tasks === "object" &&
      config.tasks !== null &&
      "bootstrap" in config.tasks
    )
  } catch {
    return false
  }
}

const stepFailure = (error: unknown) =>
  new LifecycleStepFailedError({
    message: error instanceof Error ? error.message : "Remote checkout failed.",
  })

/** Launch and terminate the MicroVMs of remote Work Items. */
export const remoteWorkItemCheckoutLayer = (options: {
  readonly checkouts: Pick<ReturnType<typeof makeRemoteCheckoutScope>, "launch">
  readonly openCodeServer:
    | Pick<
        OwnedOpenCodeServer,
        "baseUrl" | "headers" | "assertAvailable" | "remoteSessionDirectory"
      >
    | undefined
  readonly keymaxxerEnabled: boolean
  readonly attemptsDirectory: string
  readonly cwd: string
  readonly awsBinary?: string
}) =>
  Layer.effect(
    RemoteCheckout,
    Effect.gen(function* () {
      const db = yield* DbService
      const sql = yield* SqlClient.SqlClient
      const keymaxxer = yield* KeymaxxerService
      const { attemptsDirectory, awsBinary, cwd } = options
      /** Ready checkouts this process is still connected to. */
      const connected = new Map<string, () => Promise<void>>()

      const prerequisites = (repository: RepositoryRecord) =>
        Effect.gen(function* () {
          const unavailable = (message: string) =>
            new RemoteExecutionUnavailableError({ message })
          const { remoteExecution: settings } = yield* db.getConfig.pipe(
            Effect.mapError(() =>
              unavailable("Could not read the remote execution settings."),
            ),
          )
          if (settings === undefined)
            return yield* unavailable(
              "Configure AWS MicroVM execution in Harness Settings.",
            )
          if (
            repository.forge !== "github" ||
            repository.forgeHost.toLowerCase() !== "github.com" ||
            !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repository.projectPath)
          )
            return yield* unavailable("Select a github.com repository.")
          if (!options.keymaxxerEnabled)
            return yield* unavailable(
              "Enable Keymaxxer and configure a repository GitHub token.",
            )
          if (!Bun.which("curl"))
            return yield* unavailable("Install curl on the Harness host.")
          const openCode = options.openCodeServer
          if (openCode === undefined || openCode.assertAvailable())
            return yield* unavailable(OWNED_OPENCODE_SERVER_MISSING_MESSAGE)
          const secret = yield* keymaxxer
            .findSecret({ provider: "github", account: repository.projectPath })
            .pipe(
              Effect.mapError(() =>
                unavailable(
                  "Could not look up the repository GitHub credential in Keymaxxer.",
                ),
              ),
            )
          if (!secret)
            return yield* unavailable(
              "Configure a GitHub token for this repository in Keymaxxer.",
            )
          return { settings, openCode, secret }
        })

      // The Work Item may be gone when its Repository was removed.
      const saveAttempt = (workItemId: string) => (attempt: RemoteAttempt) => {
        const now = Date.now()
        const instant = (value: string | undefined) =>
          value === undefined ? null : Date.parse(value)
        return Effect.runPromise(
          sql
            .unsafe(
              `INSERT INTO remote_checkout_attempt (
                 id, work_item_id, settings, vm_id, state, started_at,
                 terminated_at, created_at, updated_at
               )
               SELECT ?, id, ?, ?, ?, ?, ?, ?, ? FROM work_item WHERE id = ?
               ON CONFLICT (id) DO UPDATE SET
                 vm_id = COALESCE(excluded.vm_id, vm_id),
                 state = COALESCE(excluded.state, state),
                 started_at = COALESCE(excluded.started_at, started_at),
                 terminated_at = COALESCE(excluded.terminated_at, terminated_at),
                 updated_at = excluded.updated_at`,
              [
                attempt.id,
                JSON.stringify(attempt.settings),
                attempt.vmId ?? null,
                attempt.state ?? null,
                instant(attempt.startedAt),
                instant(attempt.terminatedAt),
                now,
                now,
                workItemId,
              ],
            )
            .pipe(Effect.asVoid),
        )
      }

      return {
        requireReady: (repository, miseConfig) =>
          Effect.gen(function* () {
            if (miseConfig === null || !declaresBootstrap(miseConfig))
              return yield* new RemoteExecutionUnavailableError({
                message:
                  "The GitHub default branch must contain a root mise.toml declaring a bootstrap task.",
              })
            yield* prerequisites(repository)
          }),
        launch: ({ workItemId, repository, branch }) =>
          prerequisites(repository).pipe(
            Effect.mapError(stepFailure),
            Effect.flatMap(({ settings, openCode, secret }) =>
              Effect.callback<{ directory: string }, LifecycleStepFailedError>(
                (resume) => {
                  const interrupted = new AbortController()
                  const starting = (async () =>
                    options.checkouts.launch({
                      settings,
                      project: repository.projectPath,
                      branch,
                      openCode,
                      attemptsDirectory,
                      awsBinary,
                      signal: interrupted.signal,
                      saveAttempt: saveAttempt(workItemId),
                      sendCredential: (request) =>
                        sendCheckoutCredential({
                          ...request,
                          keymaxxer,
                          secret,
                          cwd,
                        }),
                    }))()
                  starting.then(
                    ({ directory, dispose }) => {
                      connected.set(workItemId, dispose)
                      resume(Effect.succeed({ directory }))
                    },
                    (error: unknown) => resume(Effect.fail(stepFailure(error))),
                  )
                  // An unconfirmed termination stays recorded, so Retry and
                  // Reset attempt it again.
                  return Effect.tryPromise(async () => {
                    interrupted.abort(
                      new Error("The remote checkout was interrupted."),
                    )
                    const checkout = await starting.catch(() => undefined)
                    connected.delete(workItemId)
                    await checkout?.dispose()
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "Could not clean up an interrupted remote checkout",
                        { workItemId, error },
                      ),
                    ),
                  )
                },
              ),
            ),
          ),
        run: (input) => {
          const server = options.openCodeServer
          return server === undefined || server.assertAvailable()
            ? Effect.fail(
                new LifecycleStepFailedError({
                  message: OWNED_OPENCODE_SERVER_MISSING_MESSAGE,
                }),
              )
            : runRemoteCommand(server, input).pipe(Effect.mapError(stepFailure))
        },
        terminate: (workItemId) =>
          Effect.gen(function* () {
            const dispose = connected.get(workItemId)
            connected.delete(workItemId)
            // The recorded attempt below still has to be confirmed terminated.
            if (dispose)
              yield* Effect.tryPromise(dispose).pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Could not dispose a connected remote checkout",
                    { workItemId, error },
                  ),
                ),
              )
            const attempts = yield* sql.unsafe<{
              id: string
              settings: string
              vm_id: string
              created_at: number
            }>(
              `SELECT id, settings, vm_id, created_at
               FROM remote_checkout_attempt
               WHERE work_item_id = ? AND vm_id IS NOT NULL
                 AND state IS NOT 'TERMINATED'`,
              [workItemId],
            )
            for (const { id, settings: json, vm_id, created_at } of attempts) {
              const settings = yield* Schema.decodeUnknownEffect(Settings)(json)
              // AWS has already ended a MicroVM that outlived its lifetime.
              if (created_at + settings.lifetimeSeconds * 1000 <= Date.now())
                continue
              yield* Effect.tryPromise(() =>
                terminateRecordedMicrovm({
                  attempt: { id, settings, vmId: vm_id },
                  attemptsDirectory,
                  awsBinary,
                  saveAttempt: saveAttempt(workItemId),
                }),
              )
            }
          }).pipe(
            Effect.mapError((error) =>
              stepFailure("cause" in error ? error.cause : error),
            ),
          ),
      }
    }),
  )
