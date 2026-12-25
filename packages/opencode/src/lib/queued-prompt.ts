import { ClientError, OpenCode } from "@opencode/client"
import { Cause, Clock, Duration, Effect, Exit, Option, Schedule } from "effect"
import {
  AgentBackendConfigError,
  AgentBackendMalformedOutputError,
  AgentBackendTimeoutError,
  type AttachedImplementStop,
  type TrackImplementStop,
} from "@ready-for-agent/agent-backend"
import {
  openCodeModelReference,
  splitOpenCodeModelReference,
} from "./build-args.js"
import { readPromptExecution } from "./parse-command-transcript.js"
import { openCodePromptExitError } from "./parse-error-classification.js"
import {
  type SessionTreeApi,
  runningInTree,
  stopSessionTree,
} from "./session-tree-stop.js"

type Client = ReturnType<typeof OpenCode.make>

export const makeQueuedPromptClient = (input: {
  readonly baseUrl: string
  readonly headers?: Readonly<Record<string, string>>
  readonly cwd: string
}): Client =>
  OpenCode.make({
    baseUrl: input.baseUrl,
    headers: {
      ...input.headers,
      "x-opencode-directory": encodeURIComponent(input.cwd),
    },
    fetch: Object.assign(
      (...[url, init]: Parameters<typeof fetch>) =>
        fetch(url, {
          ...init,
          proxy: false,
          redirect: "error",
          // The step and stop-confirmation deadlines own the wait timeout.
          ...(url instanceof URL && url.pathname.endsWith("/wait")
            ? { timeout: false }
            : {}),
        }),
      { preconnect: fetch.preconnect },
    ),
  })

type Transcript = Awaited<ReturnType<Client["session"]["export"]>>

// Raw errors may include credentials, prompt text or response data.
const apiError = (operation: string) =>
  new AgentBackendConfigError({
    message: `OpenCode could not ${operation} for Implement Resume.`,
  })

const api = <A>(
  operation: string,
  request: (signal: AbortSignal) => Promise<A>,
) =>
  Effect.tryPromise({
    try: request,
    catch: () => apiError(operation),
  })

export const clientSessionTree = (client: Client): SessionTreeApi => ({
  active: api("read running sessions", (signal) =>
    client.session.active({ signal }),
  ).pipe(Effect.map((active) => Object.keys(active))),
  parentOf: (sessionID) =>
    api("read a running session", (signal) =>
      client.session.get({ sessionID }, { signal }),
    ).pipe(Effect.map((session) => session.parentID ?? undefined)),
  interrupt: (sessionID) =>
    api("interrupt a running session", (signal) =>
      client.session.interrupt({ sessionID }, { signal }),
    ),
})

/**
 * Subagents still running below an idle session. An active session itself may
 * be on a later operator turn, which a queued prompt waits behind.
 */
const leftoverSubagents = (tree: SessionTreeApi, sessionID: string) =>
  runningInTree(tree, sessionID).pipe(
    Effect.map((running) => (running.includes(sessionID) ? [] : running)),
  )

export const verifyQueuedPromptStopped = (
  client: Client,
  sessionID: string,
  promptId: string,
) =>
  api("verify the queued prompt stopped", async (signal) => {
    const inbox = await client.session.inbox.list({ sessionID }, { signal })
    if (inbox.some((item) => item.id === promptId)) {
      throw new Error("Queued prompt is still pending")
    }
  }).pipe(
    Effect.andThen(runningInTree(clientSessionTree(client), sessionID)),
    Effect.filterOrFail(
      (running) => running.length === 0,
      () => apiError("verify the queued prompt stopped"),
    ),
    Effect.asVoid,
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () =>
        new AgentBackendConfigError({
          message:
            "OpenCode timed out checking the queued Implement Resume prompt.",
        }),
    }),
  )

export const reconcileQueuedPrompt = (
  client: Client,
  sessionID: string,
  promptId: string,
) => {
  const blocked = (reason: string) =>
    new AgentBackendConfigError({
      message: `OpenCode Implement Resume prompt ${promptId} in session ${sessionID}: ${reason}`,
    })
  return Effect.gen(function* () {
    const inbox = yield* api("read the session inbox", (signal) =>
      client.session.inbox.list({ sessionID }, { signal }),
    )
    if (inbox.some((item) => item.id === promptId)) {
      return yield* blocked("the prompt is still queued.")
    }

    const history = yield* api("read session history", (signal) =>
      client.session.export({ sessionID }, { signal }),
    )
    if (history.info.id !== sessionID) {
      return yield* blocked(
        "the original session history could not be verified.",
      )
    }
    const execution = yield* readPromptExecution({
      transcript: history,
      sessionId: sessionID,
      submittedMessageId: promptId,
    }).pipe(Effect.mapError((error) => blocked(error.message)))
    if (execution.kind === "found" && execution.settlement !== "open") {
      const { outcome } = execution
      if (outcome?.kind === "reply") {
        return {
          sessionId: sessionID,
          completedAt: outcome.completedAt,
          ...outcome.reply,
        }
      }
      if (execution.settlement === "idle") {
        const leftover = yield* leftoverSubagents(
          clientSessionTree(client),
          sessionID,
        )
        return leftover.length === 0
          ? undefined
          : yield* blocked("subagents of this session are still running.")
      }
    }

    if (execution.kind === "missing") {
      // An absent inbox item could be an unacknowledged POST or a delivery in
      // progress. Require the durable cancellation of this exact item.
      const cancelled = yield* api(
        "read the prompt cancellation history",
        async (signal) => {
          let cancelled = false
          for await (const event of client.session.log(
            { sessionID, follow: false },
            { signal },
          )) {
            if (event.type === "log.synced") {
              return event.aggregateID === sessionID && cancelled
            }
            if (
              (event.type === "session.inbox.enqueued" ||
                event.type === "session.inbox.delivered" ||
                event.type === "session.inbox.cancelled") &&
              event.data.sessionID === sessionID &&
              event.data.inboxID === promptId
            ) {
              cancelled = event.type === "session.inbox.cancelled"
            }
          }
          return false
        },
      )
      if (cancelled) return "cancelled_before_delivery" as const
    }

    const active = yield* api("read running sessions", (signal) =>
      client.session.active({ signal }),
    )
    if (
      execution.kind === "found" &&
      execution.settlement === "open" &&
      Object.hasOwn(active, sessionID)
    ) {
      return yield* blocked("the turn is still running.")
    }
    return yield* blocked("its delivery or stop could not be verified.")
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => blocked("verification timed out."),
    }),
  )
}

export const runQueuedPrompt = (input: {
  readonly client: Client
  readonly target: AttachedImplementStop
  readonly track?: TrackImplementStop
  readonly prompt: string
  readonly cwd: string
  readonly model: string
  readonly thinkingLevel: string | null
  readonly timeout: Duration.Input
}) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { client, target, track } = input
      const sessionID = target.sessionId
      const id = `msg_${crypto.randomUUID()}`
      const pending = { ...target, queuedPromptId: id }
      const model = splitOpenCodeModelReference(
        openCodeModelReference(input.model, input.thinkingLevel),
      )
      if (model === undefined) {
        return yield* new AgentBackendConfigError({
          message: `OpenCode model reference is invalid: ${input.model}`,
        })
      }
      const stopError = () =>
        new AgentBackendConfigError({
          message: `Could not confirm queued Implement Resume prompt ${id} stopped in OpenCode session ${sessionID}. Retry can check the original prompt again.`,
        })
      const control = (signal: AbortSignal) => ({
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })
      const transcript = api("read session history", (signal) =>
        client.session.export({ sessionID }, { signal }),
      )
      const inspectExecution = (history: Transcript) =>
        readPromptExecution({
          transcript: history,
          sessionId: sessionID,
          submittedMessageId: id,
        })
      const wait = Effect.tryPromise({
        try: (signal) => client.session.wait({ sessionID }, { signal }),
        catch: (error) => error,
      }).pipe(
        // Re-attach to the same session. Wait returns immediately if it
        // finished during the disconnect; the prompt is never replayed.
        Effect.retry({
          schedule: Schedule.spaced("250 millis"),
          while: (error) =>
            error instanceof ClientError && error.reason === "Transport",
        }),
        Effect.mapError(() => apiError("wait for the session")),
      )
      yield* restore(
        api("select the model", (signal) =>
          client.session.switchModel({ sessionID, model }, control(signal)),
        ),
      )
      yield* track?.started(pending).pipe(Effect.mapError(stopError)) ??
        Effect.void

      let submission: "not_started" | "sent" | "acknowledged" = "not_started"
      const stopTranscript = transcript.pipe(Effect.mapError(stopError))
      const stop = (allowInterrupt: boolean) =>
        Effect.gen(function* () {
          if (submission === "not_started") return
          // Cancel by ID before inspecting history. A queued prompt outlives a
          // session interrupt, and the active execution may still be the operator's.
          yield* api("cancel the queued prompt", (signal) =>
            client.session.inbox.cancel(
              { sessionID, inboxID: id },
              control(signal),
            ),
          ).pipe(Effect.mapError(stopError))
          const history = yield* stopTranscript
          if (history.info.id !== sessionID) return yield* stopError()
          const execution = yield* inspectExecution(history)
          if (execution.kind === "missing") {
            if (submission !== "acknowledged") return yield* stopError()
            return
          }
          const tree = clientSessionTree(client)
          if (execution.settlement === "idle") {
            if (allowInterrupt) {
              const leftover = yield* leftoverSubagents(tree, sessionID).pipe(
                Effect.mapError(stopError),
              )
              if (leftover.length > 0) yield* stopSessionTree(tree, sessionID)
            }
            return execution
          }
          if (
            execution.settlement === "open" &&
            execution.outcome?.kind !== "reply"
          ) {
            if (!allowInterrupt) return yield* stopError()
            yield* stopSessionTree(tree, sessionID)
          }
          yield* wait.pipe(Effect.mapError(stopError))
          if (track?.replyReady === undefined) return
          const settled = yield* stopTranscript
          return yield* inspectExecution(settled)
        }).pipe(
          Effect.interruptible,
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: stopError }),
        )

      const approvePermissions = Effect.gen(function* () {
        const requests = yield* api("read pending permissions", (signal) =>
          client.permission.list({ sessionID }, control(signal)),
        )
        if (requests.length === 0) return
        // Export omits steps blocked on permission. Read the live projection
        // in order; the prompt and its assistant can share a timestamp.
        const messages: Transcript["messages"] = []
        let cursor: string | undefined
        let promptIsCurrent = false
        while (!promptIsCurrent) {
          const page = yield* api("read the current turn", (signal) =>
            client.message.list(
              { sessionID, order: "desc", limit: 20, cursor },
              control(signal),
            ),
          )
          for (const message of page.data) {
            if (message.type === "idle") return
            // Newest first: steering sent while a tool is blocked cannot
            // change which step requested permission. Keep all earlier
            // messages so the parser can still reject unrelated steps.
            if (
              messages.length === 0 &&
              message.type === "user" &&
              message.id !== id
            )
              continue
            messages.push(message)
            if (message.type === "user" && message.id === id) {
              promptIsCurrent = true
              break
            }
          }
          const next = page.cursor.next
          if (!promptIsCurrent && (next == null || next === cursor)) return
          cursor = next ?? undefined
        }
        const { outcome } = yield* readPromptExecution({
          transcript: { info: { id: sessionID }, messages: messages.reverse() },
          sessionId: sessionID,
          submittedMessageId: id,
        })
        if (outcome?.kind !== "pending-assistant") return
        for (const request of requests) {
          if (request.source?.messageID !== outcome.id) continue
          yield* api("approve the tool request", (signal) =>
            client.permission.reply(
              { sessionID, requestID: request.id, decision: "once" },
              control(signal),
            ),
          )
        }
      }).pipe(Effect.ignore)

      const run = Effect.gen(function* () {
        // Let acknowledgement settle before attempting to cancel, even if
        // the harness is interrupted while the POST is in flight.
        yield* api("submit the queued prompt", async (signal) => {
          submission = "sent"
          const submitted = await client.session.prompt(
            { sessionID, id, text: input.prompt, delivery: "queue" },
            control(signal),
          )
          if (submitted.id !== id || submitted.delivery !== "queue") {
            throw new Error("OpenCode did not acknowledge the queued prompt")
          }
          submission = "acknowledged"
        }).pipe(Effect.uninterruptible)
        return yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forever(
              approvePermissions.pipe(
                Effect.andThen(Effect.sleep("250 millis")),
              ),
            ).pipe(Effect.forkScoped)
            yield* wait
            return yield* transcript
          }),
        )
      }).pipe(
        Effect.timeoutOrElse({
          duration: input.timeout,
          orElse: () =>
            new AgentBackendTimeoutError({
              cwd: input.cwd,
              sessionId: sessionID,
              timeoutMs: Duration.toMillis(input.timeout),
            }),
        }),
      )
      const clear =
        track?.stopped(pending).pipe(Effect.mapError(stopError)) ?? Effect.void
      const retainReply = Effect.suspend(
        () => track?.replyReady?.(pending) ?? Effect.void,
      ).pipe(Effect.mapError(stopError))
      const finished = yield* Effect.exit(restore(run))
      if (Exit.isFailure(finished)) {
        const original = Cause.findErrorOption(finished.cause)
        const allowInterrupt =
          Cause.hasInterrupts(finished.cause) ||
          (Option.isSome(original) &&
            original.value instanceof AgentBackendTimeoutError)
        yield* stop(allowInterrupt).pipe(
          Effect.flatMap((execution) => {
            const outcome = execution?.outcome
            return track?.replyReady !== undefined && outcome?.kind === "reply"
              ? retainReply
              : clear
          }),
          Effect.mapError((cleanupError) => {
            if (Option.isNone(original)) return cleanupError
            const message =
              original.value.message ?? "OpenCode Implement Resume timed out."
            return new AgentBackendConfigError({
              message: `${message} ${cleanupError.message}`,
              cause: original.value,
            })
          }),
        )
        return yield* Effect.failCause(finished.cause)
      }
      const history = finished.value
      const execution = yield* inspectExecution(history)
      if (execution.kind === "missing") yield* stop(false)
      const { outcome } = execution
      if (outcome?.kind === "reply" && track?.replyReady !== undefined) {
        yield* retainReply
      } else {
        yield* clear
      }
      if (outcome?.kind === "reply") {
        return { sessionId: sessionID, ...outcome.reply }
      }
      if (outcome?.kind === "error") {
        return yield* openCodePromptExitError({
          error: outcome.error,
          cwd: input.cwd,
          sessionId: sessionID,
          model: input.model,
          now: yield* Clock.currentTimeMillis,
        })
      }
      return yield* new AgentBackendMalformedOutputError({
        cwd: input.cwd,
        byteLength: Buffer.byteLength(JSON.stringify(history), "utf8"),
      })
    }),
  )
