import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { Clock, Deferred, Duration, Effect, Exit, Fiber } from "effect"
import { ChildProcess } from "effect/process"
import {
  type AgentBackendError,
  AgentBackendExitError,
  AgentBackendTimeoutError,
  type AgentTurnResult,
  acquireInvocation,
  attachInvocation,
  invocationCommand,
  resolveInvocationExecutable,
} from "@ready-for-agent/agent-backend"
import { buildPromptBody, claudeSessionArgs } from "./build-args.js"
import { ClaudeHooks, type HookListener } from "./remote-hooks.js"
import { type ClaudeStatus, readClaudeStatus } from "./remote-status.js"
import { findSubmittedPrompts } from "./submitted-prompt.js"
import type { ClaudeTurn } from "./types.js"

const STARTUP_MS = 30_000
const BROWSER_STALL_MS = 30 * 60_000

const failure = (turn: ClaudeTurn, message: string) =>
  AgentBackendExitError.new({
    sessionId: turn.sessionId,
    cwd: turn.cwd,
    model: turn.model,
    exitCode: 1,
    message,
  })

const refusals = {
  shutdown:
    "The harness is shutting down. Wait until it is running again, then retry.",
  automatedTurn:
    "The harness is already running a turn in this Claude Code session. Wait for that turn to finish, then retry.",
  // Known only from Claude's own activity: do not claim where it came from.
  sessionBusy:
    "Claude Code is responding in this session. Wait for the current turn to finish, then retry.",
  worktreeBusy:
    "Another Claude Code session is using this worktree. Wait for it to finish, then retry.",
} as const

/** The turn never started, and the operator can act on the reason. */
const refuse = (turn: ClaudeTurn, reason: keyof typeof refusals) =>
  AgentBackendExitError.new({
    sessionId: turn.sessionId,
    cwd: turn.cwd,
    model: turn.model,
    exitCode: 1,
    operatorActionable: true,
    message: refusals[reason],
  })

const canonicalPath = (cwd: string) => {
  try {
    return realpathSync(cwd)
  } catch {
    // Reset can also clean an already-removed checkout.
    return resolve(cwd)
  }
}

type LiveSession = {
  readonly cwd: string
  readonly close: () => Effect.Effect<void, AgentBackendExitError>
  status: () => ClaudeStatus | null
  busy: boolean
  retryStop: (() => Promise<void>) | undefined
}

/**
 * The application owns the terminal across short-lived backend layers. A
 * continuation reopens the same transcript with fresh options; never type an
 * automated prompt into an operator's input buffer.
 */
export class ClaudeRemoteControl {
  private readonly hooks = new ClaudeHooks()
  private readonly sessions = new Map<string, LiveSession>()
  private readonly turns = new Map<string, string>()
  private disposed = false

  hookUrl() {
    return this.hooks.endpoint()
  }

  sessionUrl(sessionId: string) {
    return this.sessions.get(sessionId)?.status()?.url ?? null
  }

  /** Reset cancels and awaits automated turns before removal. Refuse any
   * remaining writer and revoke every retained terminal, including browser prompts. */
  releaseWorktree(path: string) {
    return Effect.suspend(() => {
      const cwd = canonicalPath(path)
      if (Array.from(this.turns.values()).includes(cwd))
        return Effect.fail(
          new Error(
            "Claude is still running an automated turn in this worktree.",
          ),
        )
      const retained = Array.from(this.sessions.values()).filter(
        (session) => session.cwd === cwd,
      )
      return Effect.forEach(retained, (session) => session.close(), {
        discard: true,
      })
    })
  }

  /** Serialize by both transcript and checkout, even for a switch to print
   * mode or a new Session after an unpersisted Install Dependencies turn. */
  withSession(
    turn: ClaudeTurn,
    run: Effect.Effect<AgentTurnResult, AgentBackendError>,
  ) {
    return Effect.suspend(() => {
      const id = turn.sessionId
      const cwd = canonicalPath(turn.cwd)
      const current = Array.from(this.sessions.entries()).filter(
        ([key, session]) => key === id || session.cwd === cwd,
      )
      const busy = current.filter(
        ([, session]) => session.busy || session.status()?.busy,
      )
      if (this.disposed) return Effect.fail(refuse(turn, "shutdown"))
      if (this.turns.has(id)) return Effect.fail(refuse(turn, "automatedTurn"))
      if (busy.some(([key]) => key === id))
        return Effect.fail(refuse(turn, "sessionBusy"))
      if (busy.length > 0 || Array.from(this.turns.values()).includes(cwd))
        return Effect.fail(refuse(turn, "worktreeBusy"))
      this.turns.set(id, cwd)
      return Effect.forEach(current, ([, session]) => session.close(), {
        discard: true,
      }).pipe(
        Effect.andThen(run),
        // The CLI probes and the turn share the caller's time budget.
        Effect.timeoutOrElse({
          duration: turn.timeout,
          orElse: () =>
            new AgentBackendTimeoutError({
              sessionId: id,
              cwd: turn.cwd,
              timeoutMs: Duration.toMillis(turn.timeout),
            }),
        }),
        Effect.ensuring(
          Effect.sync(() => {
            this.turns.delete(id)
          }),
        ),
      )
    })
  }

  runTurn(turn: ClaudeTurn) {
    return Clock.clockWith((clock) => {
      const { sessionId } = turn
      const cwd = this.turns.get(sessionId)
      if (this.disposed) return Effect.fail(refuse(turn, "shutdown"))
      if (!cwd || this.sessions.has(sessionId))
        return Effect.fail(failure(turn, "Claude session is in use."))

      const reply = Deferred.makeUnsafe<AgentTurnResult, AgentBackendError>()
      const sessions = this.sessions
      const live: LiveSession = {
        cwd,
        status: () => null,
        busy: true,
        retryStop: undefined,
        close: () =>
          Effect.gen(function* () {
            yield* Fiber.interrupt(owner)
            // A failed invocation finalizer retains the exact launch boundary.
            // Retry that boundary before allowing Reset or a new writer.
            if (live.retryStop) {
              yield* Effect.tryPromise({
                try: live.retryStop,
                catch: () =>
                  failure(
                    turn,
                    "Could not stop Claude. Worktree reuse is blocked.",
                  ),
              })
              if (sessions.get(sessionId) === live) sessions.delete(sessionId)
            }
          }),
      }
      this.sessions.set(sessionId, live)
      const owner = Effect.runFork(
        runTerminal(turn, this.hooks, live, reply, clock).pipe(
          Effect.scoped,
          Effect.onExit((exit) => {
            live.status = () => null
            live.busy = false
            if (!live.retryStop) this.sessions.delete(sessionId)
            return Exit.isFailure(exit)
              ? Deferred.failCause(reply, exit.cause)
              : Deferred.fail(
                  reply,
                  failure(
                    turn,
                    "Claude ended the session before returning its reply.",
                  ),
                )
          }),
        ),
      )

      return Deferred.await(reply).pipe(
        // Cancellation still waits for the bounded invocation cleanup.
        Effect.onError(() => Fiber.interrupt(owner)),
        Effect.tap((result) =>
          turn.onTerminalReply
            ? Effect.uninterruptible(turn.onTerminalReply(result))
            : Effect.void,
        ),
      )
    })
  }

  async dispose() {
    this.disposed = true
    try {
      await Promise.all(
        Array.from(this.sessions.values(), (session) =>
          Effect.runPromise(session.close()),
        ),
      )
    } finally {
      await this.hooks.dispose()
    }
  }
}

const runTerminal = (
  turn: ClaudeTurn,
  hooks: ClaudeHooks,
  live: LiveSession,
  reply: Deferred.Deferred<AgentTurnResult, AgentBackendError>,
  clock: Clock.Clock,
) =>
  Effect.gen(function* () {
    const { cwd, sessionId, environment } = turn
    const prompt = buildPromptBody(turn)
    const binary = yield* resolveInvocationExecutable(
      ChildProcess.make(turn.binary, [], {
        cwd,
        env: environment,
        extendEnv: false,
      }),
    )
    // Register this first: the invocation must stop the process tree before we
    // wait for the PTY child. This also covers a dead CLI with surviving tools.
    let child: Bun.Subprocess | undefined
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (!child) return
        // If containment failed, the process may still be alive. The shared
        // invocation gate retains the cleanup failure and blocks reuse.
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            child.exited,
            new Promise<void>((resolve) => {
              timeout = setTimeout(resolve, 1000)
            }),
          ])
        } finally {
          clearTimeout(timeout)
          // A surviving process must not keep Bun alive during shutdown.
          child.unref()
          child.terminal?.close()
        }
      }),
    )
    const end = Deferred.makeUnsafe<void, AgentBackendExitError>()
    const fail = (message: string) =>
      Deferred.doneUnsafe(end, Effect.fail(failure(turn, message)))
    let promptId: string | undefined
    let accepted = false
    let candidate: string | undefined
    // Hook callbacks start and cancel these deadlines, so each is a fiber on
    // the caller's Clock. Idle polling below stays in machine time: it compares
    // timestamps written by the Claude process.
    const after = (ms: number, run: () => void) => {
      const fiber = Effect.runFork(
        Effect.sleep(ms).pipe(
          Effect.andThen(Effect.sync(run)),
          Effect.provideService(Clock.Clock, clock),
        ),
      )
      return () => fiber.interruptUnsafe()
    }
    let idleAfter = 0
    let cancelBrowserStall = () => {}
    let cancelStartup = () => {}
    let check: ReturnType<typeof setTimeout> | undefined
    const finish = () => Deferred.doneUnsafe(end, Effect.void)
    let launchedAt = 0
    // Event names only, for diagnostics: never prompt or reply contents.
    const unmatched: unknown[] = []

    // Stop hooks run concurrently and can require another model response.
    // Keep the latest matching candidate until the *process* reports an idle
    // transition at or after that hook. A pre-prompt idle snapshot is stale.
    const checkIdle = () => {
      if (Deferred.isDoneUnsafe(end)) return
      const status = live.status()
      const elapsed = Date.now() - idleAfter
      if (!status && elapsed >= STARTUP_MS && !Deferred.isDoneUnsafe(reply)) {
        fail(
          "Cannot verify Claude's local session status. Check the CLI version and configuration directory. The prompt was not retried.",
        )
        return
      }
      if (!status || status.busy || status.updatedAt < idleAfter) {
        check = setTimeout(checkIdle, elapsed < 1000 ? 100 : 1000)
        return
      }
      if (!Deferred.isDoneUnsafe(reply) && candidate === undefined) {
        fail(
          "Claude returned to idle without a confirmed assistant reply. Check prompt and HTTP hooks. The prompt was not retried.",
        )
        return
      }
      // An idle session has no time limit; only the browser safeguard expires.
      cancelBrowserStall()
      // Completing the deferred can synchronously start the next turn.
      live.busy = false
      if (!Deferred.isDoneUnsafe(reply) && candidate !== undefined)
        Deferred.doneUnsafe(
          reply,
          Effect.succeed({ sessionId, assistantText: candidate }),
        )
    }
    const awaitIdle = () => {
      live.busy = true
      idleAfter = Date.now()
      clearTimeout(check)
      check = setTimeout(checkIdle, 100)
      if (Deferred.isDoneUnsafe(reply)) {
        // A rejected browser submission may never send a completion hook.
        // Recover on idle; bound the lease even if the status record vanishes.
        cancelBrowserStall()
        cancelBrowserStall = after(BROWSER_STALL_MS, finish)
      }
    }
    // Without an ID, adopt whatever this launch delivered.
    const confirmFromTranscript = (id?: string) => {
      const delivered = findSubmittedPrompts(turn, prompt, launchedAt)
      const match = id ?? Array.from(delivered.keys()).at(-1)
      const at = match === undefined ? undefined : delivered.get(match)
      if (at === undefined) return
      promptId = match
      cancelStartup()
      awaitIdle()
      // Claude may have gone idle before the Harness could attribute the prompt.
      idleAfter = at
      Effect.runFork(
        Effect.logWarning("Claude prompt confirmed from its transcript", {
          sessionId,
          unmatchedHooks: unmatched,
        }),
      )
    }
    const receive: HookListener = (body) => {
      if (Deferred.isDoneUnsafe(end)) return
      const event = body.hook_event_name
      if (event === "SessionEnd") {
        finish()
        return
      }
      const id = body.prompt_id
      if (typeof id !== "string" || !id) return
      if (event === "UserPromptSubmit") {
        if (
          !promptId &&
          typeof body.prompt === "string" &&
          body.prompt.trim() === prompt.trim()
        ) {
          promptId = id
          cancelStartup()
        }
        if (promptId) awaitIdle()
        else confirmFromTranscript(id)
        if (!promptId) unmatched.push(event)
        return
      }
      if (Deferred.isDoneUnsafe(reply)) {
        if (event === "PreToolUse" || event === "Stop") awaitIdle()
        return
      }
      if (!promptId) confirmFromTranscript(id)
      if (!promptId) unmatched.push(event)
      if (id !== promptId) return
      // Submission can still be rejected by another hook. A tool request
      // or an assistant response proves Claude actually processed the input.
      if (
        !accepted &&
        (event === "PreToolUse" ||
          (event === "Stop" && typeof body.last_assistant_message === "string"))
      ) {
        accepted = true
        turn.onPromptAccepted?.()
      }
      if (event === "PreToolUse") {
        // Another Stop hook continued this turn. Never reuse its old answer
        // if the new response's callback is lost.
        candidate = undefined
      } else if (event === "Interrupt") {
        fail("Claude's turn was interrupted.")
      } else if (event === "StopFailure") {
        const code =
          typeof body.error === "string" && /^[a-z_]{1,64}$/.test(body.error)
            ? body.error
            : "unknown"
        fail(`Claude could not finish the turn (${code}).`)
      } else if (event === "Stop") {
        candidate =
          typeof body.last_assistant_message === "string"
            ? body.last_assistant_message
            : undefined
        awaitIdle()
      }
    }
    const registration = yield* Effect.acquireRelease(
      Effect.try({
        try: () => hooks.register(sessionId, receive),
        catch: () =>
          failure(turn, "Could not listen for Claude Code hooks on localhost."),
      }),
      (registration) =>
        Effect.sync(() => {
          registration.unregister()
        }),
    )
    const boundary = yield* acquireInvocation({
      cwd,
      track: {
        started: () => Effect.void,
        stopped: () =>
          Effect.sync(() => {
            live.retryStop = undefined
          }),
      },
    })
    // A direct launch has nothing to stop until its process exists.
    if (boundary.membership !== undefined) live.retryStop = boundary.stop
    // Keep accepting SessionEnd during graceful shutdown, but ignore late replies.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Deferred.doneUnsafe(end, Effect.void)
        cancelStartup()
        cancelBrowserStall()
        clearTimeout(check)
        live.status = () => null
      }),
    )
    const launch = invocationCommand(boundary, binary, [
      ...claudeSessionArgs(turn),
      "--settings",
      registration.settings,
      "--",
      prompt,
    ])
    launchedAt = Date.now()
    child = yield* Effect.try({
      try: () =>
        Bun.spawn([launch.command, ...launch.args], {
          cwd,
          env: {
            ...environment,
            ...registration.environment,
            TERM: "xterm-256color",
          },
          // No keystrokes, including for workspace trust or consent. Assistant
          // replies come only from the authenticated hooks.
          terminal: {
            cols: 150,
            rows: 42,
            data: () => {},
          },
        }),
      catch: () =>
        failure(
          turn,
          "Could not start interactive Claude Code. Check the CLI and terminal support.",
        ),
    })
    const pid = child.pid
    live.retryStop = boundary.stop
    yield* attachInvocation(boundary, pid)
    live.status = () => readClaudeStatus(turn, pid)
    void child.exited.then(() => {
      fail(
        "Claude exited before the turn completed. Check login, workspace trust and hook permissions.",
      )
    })
    // Missing callbacks are ambiguous. Never replay a potentially delivered prompt.
    const expireStartup = () => {
      confirmFromTranscript()
      if (promptId) return
      Effect.runFork(
        Effect.logWarning("Claude prompt was not confirmed", {
          sessionId,
          unmatchedHooks: unmatched,
        }),
      )
      fail(
        unmatched.length === 0
          ? "Claude did not confirm the prompt. Open Claude in this repository to check workspace trust, login and HTTP hooks. The prompt was not retried."
          : "Claude reported activity that could not be attributed to this prompt. Claude may have started work: inspect the worktree and the Claude session before retrying. The prompt was not retried.",
      )
    }
    // A hook can confirm the prompt while the launch is still being attached.
    if (!promptId) cancelStartup = after(STARTUP_MS, expireStartup)
    yield* Deferred.await(end)
  })
