import { createHash } from "node:crypto"
import type { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import {
  AgentBackendConfigError,
  type AgentBackendError,
  type AttachedImplementStop,
} from "@ready-for-agent/agent-backend"

export type StopCapture = (
  args: ReadonlyArray<string>,
) => Effect.Effect<{ readonly stdout: string }, AgentBackendError>

export const jsonRecord = (
  stdout: string,
): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(stdout)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const identifyTarget = (input: {
  readonly sessionId: string
  readonly serverUrl: string
  readonly local: boolean
  readonly serverInfo: Effect.Effect<unknown, AgentBackendError>
}): Effect.Effect<AttachedImplementStop, AgentBackendError> =>
  Effect.gen(function* () {
    const info = yield* input.serverInfo
    const pid = isRecord(info) ? info.pid : undefined
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
      return yield* new AgentBackendConfigError({
        message: "OpenCode did not identify the server process for Implement.",
      })
    }
    return {
      sessionId: input.sessionId,
      serverKey: createHash("sha256")
        .update(JSON.stringify([input.serverUrl, pid]))
        .digest("hex"),
      ...(input.local ? { localPid: pid } : {}),
    }
  })

/**
 * Identifies a configured server by address alone. Its process ID can't be
 * checked from here, so after a restart nothing could prove the old one exited.
 */
export const serverAddressKey = (serverUrl: string): string =>
  createHash("sha256").update(serverUrl).digest("hex")

export const identifyImplementTarget = (input: {
  readonly sessionId: string
  readonly serverUrl: string
  readonly local: boolean
  readonly capture: StopCapture
}) =>
  identifyTarget({
    ...input,
    serverInfo: input
      .capture(["api", "get", "/api/info"])
      .pipe(Effect.map(({ stdout }) => jsonRecord(stdout))),
  })

export const identifyQueuedImplementTarget = (input: {
  readonly sessionId: string
  readonly serverUrl: string
  readonly local: boolean
  readonly client: Pick<ReturnType<typeof OpenCode.make>, "server">
}) =>
  identifyTarget({
    ...input,
    serverInfo: Effect.tryPromise({
      try: (signal) =>
        input.client.server.info({
          signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
        }),
      catch: () =>
        new AgentBackendConfigError({
          message:
            "OpenCode did not identify the server process for Implement.",
        }),
    }),
  })

export const localImplementServerExited = (
  pid: number | undefined,
): boolean => {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return isRecord(error) && error.code === "ESRCH"
  }
}
