import { type ChildProcess, spawn } from "node:child_process"
import { Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"
import { Context, Effect, Layer, Schema, type Scope } from "effect"
import {
  type AcpClientError,
  AcpProcessExitError,
  AcpProtocolError,
  AcpSpawnError,
} from "./errors.js"
import {
  type ChildStderrCapture,
  captureChildStderr,
  formatAcpProcessExitMessage,
} from "./stderr-tail.js"
import type {
  AcpAuthenticateInput,
  AcpCancelInput,
  AcpConnectInput,
  AcpConnection,
  AcpInitializeInput,
  AcpInitializeResult,
  AcpLoadSessionInput,
  AcpMeta,
  AcpNewSessionInput,
  AcpPromptInput,
  AcpPromptResult,
  AcpResumeSessionInput,
  AcpSessionResult,
} from "./types.js"
import { AcpSessionId, AcpStopReason } from "./types.js"
import { readableToWebBytes } from "./web-streams.js"

export type AcpClientShape = {
  readonly connect: (
    input: AcpConnectInput,
  ) => Effect.Effect<AcpConnection, AcpClientError, Scope.Scope>
}

const requestMeta = (
  meta: AcpMeta | undefined,
): { readonly _meta?: AcpMeta } => (meta === undefined ? {} : { _meta: meta })

const responseMeta = (
  meta: { readonly [key: string]: unknown } | null | undefined,
): { readonly _meta?: AcpMeta } => (meta == null ? {} : { _meta: meta })

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException =>
  typeof error === "object" && error !== null && "code" in error

const toSpawnError = (command: string, cause: unknown): AcpSpawnError =>
  new AcpSpawnError({
    command,
    message:
      isErrnoException(cause) && cause.code === "ENOENT"
        ? `Agent command not found: ${command}`
        : "Failed to spawn ACP agent",
    cause,
  })

const waitForSpawn = (
  child: ChildProcess,
  command: string,
): Effect.Effect<void, AcpSpawnError> =>
  Effect.callback<void, AcpSpawnError>((resume) => {
    const onError = (error: Error) => {
      child.off("spawn", onSpawn)
      resume(Effect.fail(toSpawnError(command, error)))
    }
    const onSpawn = () => {
      child.off("error", onError)
      resume(Effect.void)
    }
    child.once("error", onError)
    child.once("spawn", onSpawn)
    return Effect.sync(() => {
      child.off("error", onError)
      child.off("spawn", onSpawn)
    })
  })

type SessionBuffers = {
  readonly collecting: Set<string>
  readonly acceptance: Map<string, () => void>
  readonly chunks: Map<string, string[]>
  readonly reported: Map<string, string>
}

const attachConnection = (
  sdk: acp.ClientConnection,
  child: ChildProcess,
  pid: number,
  command: string,
  exit: { code?: number | null },
  stderrCapture: ChildStderrCapture,
  buffers: SessionBuffers,
): AcpConnection => {
  const takeText = (sessionId: string): string => {
    const text = (buffers.chunks.get(sessionId) ?? []).join("")
    buffers.chunks.delete(sessionId)
    return text
  }

  const resolvedExitCode = (): number | null | undefined =>
    exit.code ?? child.exitCode

  const toProcessExitError = (method: string, exitCode: number | null) =>
    Effect.gen(function* () {
      // Read the tail only after stderr closes so the bytes written
      // immediately before exit are still included. `drained` is bounded.
      yield* stderrCapture.drained
      return yield* new AcpProcessExitError({
        command,
        exitCode,
        message: formatAcpProcessExitMessage({
          method,
          command,
          exitCode,
          stderr: stderrCapture.text(),
        }),
      })
    })

  const toProtocolError = (method: string, cause: unknown) =>
    new AcpProtocolError({
      method,
      message: cause instanceof Error ? cause.message : "ACP request failed",
      cause,
    })

  const request = <A>(
    method: string,
    run: () => Promise<A>,
  ): Effect.Effect<A, AcpClientError> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => ({ cause }),
    }).pipe(
      Effect.catch(({ cause }) =>
        Effect.gen(function* () {
          let exitCode = resolvedExitCode()
          if (exitCode === undefined || exitCode === null) {
            yield* Effect.sleep("25 millis")
            exitCode = resolvedExitCode()
          }
          if (exitCode !== undefined && exitCode !== null) {
            return yield* toProcessExitError(method, exitCode)
          }
          return yield* toProtocolError(method, cause)
        }),
      ),
    )

  const initialize = Effect.fn("AcpConnection.initialize")(function* (
    input: AcpInitializeInput = {},
  ) {
    const result = yield* request("initialize", () =>
      sdk.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: {
          name: "ready-for-agent",
          version: "0.0.1",
        },
        ...requestMeta(input._meta),
      }),
    )
    const initialized: AcpInitializeResult = {
      protocolVersion: result.protocolVersion,
      loadSession: result.agentCapabilities?.loadSession === true,
      resume: result.agentCapabilities?.sessionCapabilities?.resume != null,
      authMethods: (result.authMethods ?? []).map((method) => ({
        id: method.id,
        name: method.name,
      })),
      ...responseMeta(result._meta),
    }
    return initialized
  })

  const authenticate = Effect.fn("AcpConnection.authenticate")(function* (
    input: AcpAuthenticateInput,
  ) {
    yield* request("authenticate", () =>
      sdk.agent.request(acp.methods.agent.authenticate, {
        methodId: input.methodId,
        ...requestMeta(input._meta),
      }),
    )
  })

  const toSessionResult = (
    sessionId: string,
    meta: { readonly [key: string]: unknown } | null | undefined,
  ): AcpSessionResult => ({
    sessionId: AcpSessionId.make(sessionId),
    ...responseMeta(meta),
  })

  const newSession = Effect.fn("AcpConnection.newSession")(function* (
    input: AcpNewSessionInput,
  ) {
    const result = yield* request("session/new", () =>
      sdk.agent.request(acp.methods.agent.session.new, {
        cwd: input.cwd,
        mcpServers: [],
        ...requestMeta(input._meta),
      }),
    )
    return toSessionResult(result.sessionId, result._meta)
  })

  const loadSession = Effect.fn("AcpConnection.loadSession")(function* (
    input: AcpLoadSessionInput,
  ) {
    const result = yield* request("session/load", () =>
      sdk.agent.request(acp.methods.agent.session.load, {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: [],
        ...requestMeta(input._meta),
      }),
    )
    return toSessionResult(input.sessionId, result._meta)
  })

  const resumeSession = Effect.fn("AcpConnection.resumeSession")(function* (
    input: AcpResumeSessionInput,
  ) {
    const result = yield* request("session/resume", () =>
      sdk.agent.request(acp.methods.agent.session.resume, {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: [],
        ...requestMeta(input._meta),
      }),
    )
    return toSessionResult(input.sessionId, result._meta)
  })

  const prompt = Effect.fn("AcpConnection.prompt")(function* (
    input: AcpPromptInput,
  ) {
    buffers.collecting.add(input.sessionId)
    if (input.onPromptAccepted)
      buffers.acceptance.set(input.sessionId, input.onPromptAccepted)
    buffers.chunks.delete(input.sessionId)
    buffers.reported.delete(input.sessionId)
    const result = yield* request("session/prompt", () =>
      sdk.agent.request(acp.methods.agent.session.prompt, {
        sessionId: input.sessionId,
        prompt: [{ type: "text", text: input.prompt }],
        ...requestMeta(input._meta),
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          buffers.collecting.delete(input.sessionId)
          buffers.acceptance.delete(input.sessionId)
        }),
      ),
    )
    const stopReason = yield* Schema.decodeUnknownEffect(AcpStopReason)(
      result.stopReason,
    ).pipe(
      Effect.mapError(
        () =>
          new AcpProtocolError({
            method: "session/prompt",
            message: "Unknown stop reason",
          }),
      ),
    )
    const completed: AcpPromptResult = {
      sessionId: AcpSessionId.make(
        buffers.reported.get(input.sessionId) ?? input.sessionId,
      ),
      assistantText: takeText(input.sessionId),
      stopReason,
      ...responseMeta(result._meta),
    }
    return completed
  })

  const cancel = Effect.fn("AcpConnection.cancel")(function* (
    input: AcpCancelInput,
  ) {
    yield* request("session/cancel", () =>
      sdk.agent.notify(acp.methods.agent.session.cancel, {
        sessionId: input.sessionId,
        ...requestMeta(input._meta),
      }),
    )
  })

  return {
    pid,
    initialize,
    authenticate,
    newSession,
    loadSession,
    resumeSession,
    prompt,
    cancel,
  }
}

const connect = Effect.fn("AcpClient.connect")(function* (
  input: AcpConnectInput,
) {
  const args = input.args === undefined ? [] : [...input.args]
  const held = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const child = spawn(input.command, args, {
          cwd: input.cwd,
          env: input.env === undefined ? process.env : { ...input.env },
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
        })
        // Attach before yielding so stderr is drained while the child runs.
        return { child, stderr: captureChildStderr(child) }
      },
      catch: (cause) => toSpawnError(input.command, cause),
    }),
    ({ child }) =>
      Effect.sync(() => {
        if (!child.killed) {
          child.kill("SIGTERM")
        }
      }),
  )
  const child = held.child
  const stderrCapture = held.stderr

  yield* waitForSpawn(child, input.command)

  const pid = child.pid
  if (pid === undefined) {
    return yield* new AcpSpawnError({
      command: input.command,
      message: "ACP agent pid is unavailable",
    })
  }

  const stdin = child.stdin
  const stdout = child.stdout
  if (stdin === null || stdout === null) {
    return yield* new AcpSpawnError({
      command: input.command,
      message: "ACP agent stdio pipes are unavailable",
    })
  }

  const exit: { code?: number | null } = {}
  child.once("exit", (code) => {
    exit.code = code
  })

  const buffers: SessionBuffers = {
    collecting: new Set<string>(),
    acceptance: new Map(),
    chunks: new Map<string, string[]>(),
    reported: new Map<string, string>(),
  }
  const collectSessionUpdate = (notification: acp.SessionNotification) => {
    const update = notification.update
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "tool_call"
    ) {
      buffers.acceptance.get(notification.sessionId)?.()
      buffers.acceptance.delete(notification.sessionId)
    }
    if (
      update.sessionUpdate !== "agent_message_chunk" ||
      update.content.type !== "text"
    ) {
      return
    }
    for (const requested of buffers.collecting) {
      if (buffers.reported.get(requested) === requested) {
        continue
      }
      buffers.reported.set(requested, notification.sessionId)
    }
    if (!buffers.collecting.has(notification.sessionId)) {
      return
    }
    const existing = buffers.chunks.get(notification.sessionId) ?? []
    existing.push(update.content.text)
    buffers.chunks.set(notification.sessionId, existing)
  }

  const sdk = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const stream = acp.ndJsonStream(
          Writable.toWeb(stdin),
          readableToWebBytes(stdout),
        )
        return acp
          .client({ name: "ready-for-agent" })
          .onNotification(acp.methods.client.session.update, (ctx) => {
            collectSessionUpdate(ctx.params)
          })
          .connect(stream)
      },
      catch: (cause) =>
        new AcpProtocolError({
          method: "connect",
          message: "Failed to open ACP connection",
          cause,
        }),
    }),
    (connection) => Effect.sync(() => connection.close()),
  )

  return attachConnection(
    sdk,
    child,
    pid,
    input.command,
    exit,
    stderrCapture,
    buffers,
  )
})

export class AcpClient extends Context.Service<AcpClient, AcpClientShape>()(
  "@ready-for-agent/acp-client/AcpClient",
) {
  static readonly layer = Layer.succeed(AcpClient, { connect })
}
