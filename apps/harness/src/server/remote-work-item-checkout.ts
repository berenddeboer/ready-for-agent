import { createHash } from "node:crypto"
import { Clock, Effect, Layer, Schedule, Schema, Semaphore } from "effect"
import { SqlClient } from "effect/sql"
import { ulid } from "ulidx"
import {
  DbService,
  RemoteExecution,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import {
  GITHUB_HOST,
  type GitHubRequestError,
} from "@ready-for-agent/github-service"
import {
  type RemoteCheckoutServer,
  machineOfDirectory,
  runRemoteCommand,
} from "@ready-for-agent/opencode"
import {
  LifecycleStepFailedError,
  RemoteCheckout,
  RemoteExecutionUnavailableError,
  microvmRates,
} from "@ready-for-agent/work-item-lifecycle"
import type { ConnectAws } from "./microvm-aws.js"
import {
  type MachineConnection,
  MicrovmEnded,
  type RemoteAttempt,
  type makeRemoteCheckoutScope,
  reconnectRemoteCheckout,
  suspendRecordedMicrovm,
  terminateRecordedMicrovm,
} from "./remote-checkout.js"
import {
  DEPLOY_WORKER_IMAGE,
  WorkerImageOutdated,
  sendCheckoutCredential,
} from "./remote-checkout-credential.js"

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
  error instanceof LifecycleStepFailedError
    ? error
    : new LifecycleStepFailedError({
        message:
          error instanceof Error ? error.message : "Remote checkout failed.",
        // Launching again cannot help until the operator deploys an image.
        ...(error instanceof WorkerImageOutdated
          ? { remoteCheckoutLost: true as const }
          : {}),
      })

/**
 * How long an unused checkout keeps running. It spans the gaps between steps,
 * so only a real wait suspends the MicroVM.
 */
const IDLE_BEFORE_SUSPENSION = "1 minute"
const SUSPENSION_RETRY = Schedule.spaced("1 minute")

/** Run a promise that must have settled before interruption completes. */
const settled = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, unknown>((resume) => {
    const interrupted = new AbortController()
    const running = run(interrupted.signal)
    running.then(
      (value) => resume(Effect.succeed(value)),
      (error: unknown) => resume(Effect.fail(error)),
    )
    return Effect.promise(() => {
      interrupted.abort(new Error("The remote checkout was interrupted."))
      return running.then(
        () => undefined,
        () => undefined,
      )
    })
  })

type AttemptRow = {
  readonly id: string
  readonly settings: string
  readonly vm_id: string
  readonly state: string | null
  readonly started_at: number | null
  readonly created_at: number
}

/** What this process does with one MicroVM. */
type Checkout = {
  /** Serializes connecting, suspending and terminating. */
  readonly lock: Semaphore.Semaphore
  connection: MachineConnection | undefined
  /** Uses in progress, and all uses so far. */
  holds: number
  uses: number
  /** Digest of the GitHub token that the MicroVM last received. */
  login: string | undefined
  /** The current uses found the checkout connected. */
  ready: boolean
  /** It may be running, so stopping the Harness suspends it. */
  awake: boolean
}

const digest = (token: string) =>
  createHash("sha256").update(token).digest("base64")

/** Launch, suspend, resume and terminate the MicroVMs of remote Work Items. */
export const remoteWorkItemCheckoutLayer = (options: {
  readonly checkouts: Pick<ReturnType<typeof makeRemoteCheckoutScope>, "launch">
  /** Resolved for each use: the shared OpenCode service may have restarted. */
  readonly openCodeServer: Effect.Effect<
    RemoteCheckoutServer,
    { readonly message: string }
  >
  /** The operator's current GitHub CLI token for github.com. */
  readonly githubToken: Effect.Effect<string, GitHubRequestError>
  readonly attemptsDirectory: string
  readonly aws?: ConnectAws
  readonly reconnect?: typeof reconnectRemoteCheckout
  /** False when another Harness may be using the recorded MicroVMs. */
  readonly reconcile?: boolean
}) =>
  Layer.effect(
    RemoteCheckout,
    Effect.gen(function* () {
      const db = yield* DbService
      const sql = yield* SqlClient.SqlClient
      const { attemptsDirectory, aws } = options
      const reconnect = options.reconnect ?? reconnectRemoteCheckout
      const scope = yield* Effect.scope
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
      const checkouts = new Map<string, Checkout>()
      const checkoutOf = (attemptId: string) => {
        const known = checkouts.get(attemptId)
        if (known) return known
        const checkout: Checkout = {
          lock: Semaphore.makeUnsafe(1),
          connection: undefined,
          holds: 0,
          uses: 0,
          login: undefined,
          ready: false,
          awake: false,
        }
        checkouts.set(attemptId, checkout)
        return checkout
      }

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
              "Start the Harness with --experimental and configure AWS MicroVM execution in Harness Settings.",
            )
          if (
            repository.forge !== "github" ||
            repository.forgeHost.toLowerCase() !== GITHUB_HOST ||
            !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repository.projectPath)
          )
            return yield* unavailable("Select a github.com repository.")
          const describe = ({ message }: { readonly message: string }) =>
            unavailable(message)
          const token = yield* options.githubToken.pipe(
            Effect.mapError(describe),
          )
          const openCode = yield* options.openCodeServer.pipe(
            Effect.mapError(describe),
          )
          return { settings, openCode, token }
        })

      /**
       * Close the open interval and start the next when the MicroVM changed
       * between running and suspended. Seeing the same state again adds none.
       */
      const saveInterval = (attempt: RemoteAttempt, now: number) =>
        Effect.gen(function* () {
          const state =
            attempt.state === "RUNNING"
              ? "running"
              : attempt.state === "SUSPENDED"
                ? "suspended"
                : null
          // A transition still counts as the state it leaves.
          if (state === null && attempt.state !== "TERMINATED") return
          const [last] = yield* sql.unsafe<{
            id: string
            state: string
            ended_at: number | null
          }>(
            `SELECT id, state, ended_at FROM remote_checkout_interval
             WHERE attempt_id = ? ORDER BY started_at DESC, ended_at IS NULL DESC
             LIMIT 1`,
            [attempt.id],
          )
          const open = last?.ended_at === null ? last : undefined
          if (state !== null && open?.state === state) return
          const reported =
            state === null
              ? attempt.terminatedAt
              : last === undefined && state === "running"
                ? attempt.startedAt
                : undefined
          const at = reported === undefined ? now : Date.parse(reported)
          if (open)
            yield* sql.unsafe(
              `UPDATE remote_checkout_interval
               SET ended_at = MAX(started_at, ?) WHERE id = ?`,
              [at, open.id],
            )
          if (state !== null)
            yield* sql.unsafe(
              `INSERT INTO remote_checkout_interval (id, attempt_id, state, started_at)
               SELECT ?, id, ?, ? FROM remote_checkout_attempt WHERE id = ?`,
              [`rci-${ulid()}`, state, at, attempt.id],
            )
        })

      // The Work Item may be gone when its Repository was removed.
      const recordAttempt = (attempt: RemoteAttempt, workItemId?: string) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const instant = (value: string | undefined) =>
              value === undefined ? null : Date.parse(value)
            const [known] = yield* sql.unsafe<{ state: string | null }>(
              "SELECT state FROM remote_checkout_attempt WHERE id = ?",
              [attempt.id],
            )
            // AWS state is eventually consistent, but nothing leaves this one.
            if (known?.state === "TERMINATED") return
            if (known === undefined) {
              const rates = microvmRates(attempt.settings)
              yield* sql.unsafe(
                `INSERT INTO remote_checkout_attempt
                   (id, work_item_id, settings, vcpu_second_usd, gb_second_usd,
                    created_at, updated_at)
                 SELECT ?, id, ?, ?, ?, ?, ? FROM work_item WHERE id = ?`,
                [
                  attempt.id,
                  JSON.stringify(attempt.settings),
                  rates.vcpuSecondUsd,
                  rates.gbSecondUsd,
                  now,
                  now,
                  workItemId ?? null,
                ],
              )
            }
            yield* sql.unsafe(
              `UPDATE remote_checkout_attempt SET
                 vm_id = COALESCE(?, vm_id),
                 state = COALESCE(?, state),
                 started_at = COALESCE(?, started_at),
                 terminated_at = COALESCE(?, terminated_at),
                 updated_at = ?
               WHERE id = ?`,
              [
                attempt.vmId ?? null,
                attempt.state ?? null,
                instant(attempt.startedAt),
                instant(attempt.terminatedAt),
                now,
                attempt.id,
              ],
            )
            yield* saveInterval(attempt, now)
          }),
        )
      const saveAttempt = (workItemId?: string) => (attempt: RemoteAttempt) =>
        runPromise(recordAttempt(attempt, workItemId))

      const ATTEMPT = `SELECT id, settings, vm_id, state, started_at, created_at
                       FROM remote_checkout_attempt WHERE vm_id IS NOT NULL`
      const surviving = `${ATTEMPT} AND state IS NOT 'TERMINATED'`

      const microvmOf = (row: AttemptRow) =>
        Effect.gen(function* () {
          const settings = yield* Schema.decodeUnknownEffect(Settings)(
            row.settings,
          )
          return {
            // Suspension does not extend it.
            endsAt:
              (row.started_at ?? row.created_at) +
              settings.lifetimeSeconds * 1000,
            microvm: {
              attempt: { id: row.id, settings, vmId: row.vm_id },
              attemptsDirectory,
              aws,
              saveAttempt: saveAttempt(),
            },
          }
        })

      /** AWS ends a MicroVM at its maximum lifetime; no need to ask. */
      const recordExpiry = (row: AttemptRow) =>
        Effect.gen(function* () {
          if (row.state === "TERMINATED") return true
          const { endsAt, microvm } = yield* microvmOf(row)
          if ((yield* Clock.currentTimeMillis) < endsAt) return false
          yield* recordAttempt({
            ...microvm.attempt,
            state: "TERMINATED",
            terminatedAt: new Date(endsAt).toISOString(),
          })
          return true
        })

      /** The MicroVM of a checkout to replace, unless it has ended. */
      const replaceable = (directory: string | undefined) =>
        Effect.gen(function* () {
          const [row] = yield* sql.unsafe<AttemptRow>(
            `${surviving} AND id = ?`,
            [machineOfDirectory(directory ?? "") ?? null],
          )
          if (row === undefined || (yield* recordExpiry(row))) return undefined
          return (yield* microvmOf(row)).microvm.attempt
        })

      const disconnect = (checkout: Checkout) => {
        checkout.connection?.close()
        checkout.connection = undefined
        checkout.ready = false
      }

      /** Returns when the MicroVM will end, or undefined when it has. */
      const suspend = (attemptId: string, checkout: Checkout) =>
        Effect.gen(function* () {
          disconnect(checkout)
          const [row] = yield* sql.unsafe<AttemptRow>(
            `${surviving} AND id = ?`,
            [attemptId],
          )
          if (row === undefined || (yield* recordExpiry(row))) {
            checkout.awake = false
            return undefined
          }
          const { endsAt, microvm } = yield* microvmOf(row)
          yield* settled(() => suspendRecordedMicrovm(microvm))
          checkout.awake = false
          return endsAt
        })

      /** Suspend a checkout once nothing has used it for a while. */
      const suspendWhenIdle = (attemptId: string) =>
        Effect.gen(function* () {
          const checkout = checkoutOf(attemptId)
          const { uses } = checkout
          const whileIdle = <A, E>(effect: Effect.Effect<A, E>) =>
            checkout.lock.withPermit(
              Effect.suspend(() =>
                checkout.uses === uses
                  ? effect
                  : Effect.succeed<A | undefined>(undefined),
              ),
            )
          yield* Effect.gen(function* () {
            yield* Effect.sleep(IDLE_BEFORE_SUSPENSION)
            const endsAt = yield* whileIdle(suspend(attemptId, checkout)).pipe(
              // Without a network it keeps running, and costing money.
              Effect.tapError((error) =>
                Effect.logWarning("Could not suspend an idle MicroVM", {
                  attemptId,
                  error,
                }),
              ),
              Effect.retry(SUSPENSION_RETRY),
            )
            if (endsAt === undefined) return
            yield* Effect.sleep(endsAt - (yield* Clock.currentTimeMillis))
            yield* whileIdle(suspend(attemptId, checkout))
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not record the end of a MicroVM", {
                attemptId,
                error,
              }),
            ),
            Effect.forkIn(scope),
          )
        })

      const connect = (attemptId: string, checkout: Checkout) =>
        Effect.gen(function* () {
          const token = yield* options.githubToken
          const login = digest(token)
          const { connection } = checkout
          if (
            connection &&
            checkout.login === login &&
            (yield* settled(() => connection.isAlive()))
          )
            return
          disconnect(checkout)
          const [row] = yield* sql.unsafe<
            AttemptRow & { readonly project_path: string | null }
          >(
            `SELECT attempt.id, settings, vm_id, attempt.state, started_at,
               attempt.created_at, repository.project_path
             FROM remote_checkout_attempt AS attempt
             LEFT JOIN work_item ON work_item.id = attempt.work_item_id
             LEFT JOIN repository ON repository.id = work_item.repository_id
             WHERE vm_id IS NOT NULL AND attempt.id = ?`,
            [attemptId],
          )
          if (row === undefined)
            return yield* Effect.fail(
              new Error("This remote checkout has no recorded MicroVM."),
            )
          const ended = new LifecycleStepFailedError({
            message: `MicroVM ${row.vm_id} has ended, so files and commits that were not pushed are lost. The Session history and pushed commits are kept.`,
            remoteCheckoutLost: true,
          })
          if (yield* recordExpiry(row)) return yield* Effect.fail(ended)
          const project = row.project_path
          if (project === null)
            return yield* Effect.fail(
              new Error("The Repository of this remote checkout was removed."),
            )
          const server = yield* options.openCodeServer
          const { microvm } = yield* microvmOf(row)
          checkout.awake = true
          checkout.connection = yield* settled((signal) =>
            reconnect({
              ...microvm,
              openCode: server,
              project,
              sendCredential: (request) =>
                sendCheckoutCredential({ ...request, token }),
              signal,
            }),
          ).pipe(
            Effect.mapError((error) => {
              if (error instanceof MicrovmEnded) return ended
              if (error instanceof WorkerImageOutdated)
                return new LifecycleStepFailedError({
                  message: `MicroVM ${row.vm_id} runs an earlier worker image that cannot receive your current GitHub login. ${DEPLOY_WORKER_IMAGE} When this work needs a checkout, Retry replaces the MicroVM, and files and commits on it that were not pushed are lost. It is kept until the replacement works. The Session history and pushed commits are kept.`,
                  remoteCheckoutLost: true,
                })
              return new Error(
                `The remote checkout is not connected: ${error instanceof Error ? error.message : "unknown failure."} Retry connects to it again.`,
              )
            }),
          )
          checkout.login = login
        }).pipe(Effect.mapError(stepFailure))

      const hold = <A, E, R>(
        directory: string,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | LifecycleStepFailedError, R> => {
        const attemptId = machineOfDirectory(directory)
        if (attemptId === undefined)
          return Effect.fail(
            new LifecycleStepFailedError({
              message: "This Work Item has no remote checkout.",
            }),
          )
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            const checkout = checkoutOf(attemptId)
            checkout.holds += 1
            checkout.uses += 1
            return checkout
          }),
          (checkout) =>
            checkout.lock
              .withPermit(
                Effect.suspend(() =>
                  checkout.ready
                    ? Effect.void
                    : connect(attemptId, checkout).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            checkout.ready = true
                          }),
                        ),
                      ),
                ),
              )
              .pipe(Effect.andThen(effect)),
          (checkout) =>
            Effect.suspend(() => {
              checkout.holds -= 1
              if (checkout.holds > 0) return Effect.void
              checkout.ready = false
              return suspendWhenIdle(attemptId)
            }),
        )
      }

      // Steps have stopped by now, so nothing uses these checkouts any more.
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          [...checkouts].filter(([, { awake }]) => awake),
          ([attemptId, checkout]) =>
            checkout.lock
              .withPermit(suspend(attemptId, checkout))
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Could not suspend a MicroVM; it keeps running until the Harness starts again or its lifetime ends",
                    { attemptId, error },
                  ),
                ),
              ),
          { concurrency: "unbounded", discard: true },
        ),
      )

      // A Harness that stopped abruptly may have left MicroVMs running. Work
      // that needs one connects to it; the others are suspended.
      if (options.reconcile !== false)
        yield* Effect.forEach(
          yield* sql.unsafe<AttemptRow>(surviving),
          ({ id }) => {
            // The recorded state may be out of date.
            checkoutOf(id).awake = true
            return suspendWhenIdle(id)
          },
          { discard: true },
        )

      return {
        requireBootstrap: (miseConfig) =>
          miseConfig !== null && declaresBootstrap(miseConfig)
            ? Effect.void
            : Effect.fail(
                new RemoteExecutionUnavailableError({
                  message:
                    "The GitHub default branch must contain a root mise.toml declaring a bootstrap task.",
                }),
              ),
        requireReady: (repository) => Effect.asVoid(prerequisites(repository)),
        launch: ({ workItemId, repository, branch, replaces }) =>
          Effect.all([prerequisites(repository), replaceable(replaces)]).pipe(
            Effect.mapError(stepFailure),
            Effect.flatMap(([{ settings, openCode, token }, replaced]) =>
              Effect.callback<{ directory: string }, LifecycleStepFailedError>(
                (resume) => {
                  const interrupted = new AbortController()
                  const starting = (async () =>
                    options.checkouts.launch({
                      settings,
                      project: repository.projectPath,
                      branch,
                      replaces: replaced,
                      openCode,
                      attemptsDirectory,
                      aws,
                      signal: interrupted.signal,
                      saveAttempt: saveAttempt(workItemId),
                      sendCredential: (request) =>
                        sendCheckoutCredential({ ...request, token }),
                    }))()
                  starting.then(
                    ({ directory, connection }) => {
                      const attemptId = machineOfDirectory(directory) ?? ""
                      const checkout = checkoutOf(attemptId)
                      checkout.connection = connection
                      checkout.login = digest(token)
                      checkout.awake = true
                      resume(
                        suspendWhenIdle(attemptId).pipe(
                          Effect.as({ directory }),
                        ),
                      )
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
        hold,
        run: (input) =>
          hold(
            input.directory,
            options.openCodeServer.pipe(
              Effect.flatMap((server) => runRemoteCommand(server, input)),
              Effect.mapError(stepFailure),
            ),
          ),
        terminate: (workItemId, options) =>
          Effect.gen(function* () {
            const attempts = yield* sql.unsafe<AttemptRow>(
              `${surviving} AND work_item_id = ? AND id IS NOT ?`,
              [workItemId, machineOfDirectory(options?.except ?? "") ?? null],
            )
            // One that cannot be terminated must not keep the others running.
            const [, failures] = yield* Effect.partition(attempts, (row) => {
              const checkout = checkoutOf(row.id)
              return checkout.lock.withPermit(
                Effect.gen(function* () {
                  disconnect(checkout)
                  if (!(yield* recordExpiry(row))) {
                    const { microvm } = yield* microvmOf(row)
                    yield* settled(() => terminateRecordedMicrovm(microvm))
                  }
                  checkout.awake = false
                }),
              )
            })
            if (failures.length > 0)
              return yield* new LifecycleStepFailedError({
                message: failures
                  .map((failure) => stepFailure(failure).message)
                  .join(" "),
              })
          }).pipe(Effect.mapError(stepFailure)),
      }
    }),
  )
