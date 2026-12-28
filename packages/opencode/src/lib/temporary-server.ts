/**
 * Short-lived private OpenCode server for one model catalog inspection. All
 * other work uses the operator's shared or explicitly configured server.
 */

import { randomBytes } from "node:crypto"
import { createServer } from "node:net"
import { directCommand } from "@ready-for-agent/agent-backend"

const LOOPBACK_HOST = "127.0.0.1"
const DEFAULT_READY_TIMEOUT_MS = 15_000
const STOP_GRACE_MS = 3_000
const OPENCODE_BASIC_USERNAME = "opencode"

export const openCodeBasicAuthHeaders = (
  password: string,
): Readonly<Record<string, string>> => ({
  authorization: `Basic ${Buffer.from(`${OPENCODE_BASIC_USERNAME}:${password}`).toString("base64")}`,
})

/**
 * `opencode serve` arguments. Never includes `--service`, which would
 * register or replace the user's shared background service.
 */
export const temporaryOpenCodeServeArgs = (
  port: number,
): ReadonlyArray<string> => [
  "serve",
  "--hostname",
  LOOPBACK_HOST,
  "--port",
  String(port),
]

const reserveLoopbackPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, LOOPBACK_HOST, () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        server.close()
        reject(
          new Error(
            "Could not reserve a loopback port for the temporary OpenCode server.",
          ),
        )
        return
      }
      const { port } = address
      server.close((error) => {
        if (error !== undefined) reject(error)
        else resolve(port)
      })
    })
  })

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const stopProcess = async (proc: Bun.Subprocess): Promise<void> => {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  proc.kill("SIGTERM")
  const exited = await Promise.race([
    proc.exited.then(() => true),
    sleep(STOP_GRACE_MS).then(() => false),
  ])
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    proc.kill("SIGKILL")
    await proc.exited
  }
}

// Both supported CLIs prefer OPENCODE_PASSWORD over OPENCODE_SERVER_PASSWORD
// when serving. Never let a client credential override the private password.
const privateServerEnvironment = (
  env: Readonly<Record<string, string>>,
  password: string,
): Record<string, string> => {
  const { OPENCODE_PASSWORD: _clientPassword, ...rest } = env
  return { ...rest, OPENCODE_SERVER_PASSWORD: password }
}

export type TemporaryOpenCodeServer = {
  readonly baseUrl: string
  readonly password: string
  readonly headers: Readonly<Record<string, string>>
  readonly pid: number
  readonly dispose: () => Promise<void>
}

export type StartTemporaryOpenCodeServerOptions = {
  readonly binary?: string
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly readyTimeoutMs?: number
}

/**
 * Start a short-lived private `opencode serve` process without `--service`.
 * Keeps provider readiness and model discovery on the same location.
 */
export const startTemporaryOpenCodeServer = async (
  options: StartTemporaryOpenCodeServerOptions,
): Promise<TemporaryOpenCodeServer> => {
  const password = randomBytes(32).toString("base64url")
  const serverEnv = privateServerEnvironment(options.env, password)
  const binary = options.binary ?? "opencode"
  const port = await reserveLoopbackPort()
  const baseUrl = `http://${LOOPBACK_HOST}:${String(port)}`
  const args = temporaryOpenCodeServeArgs(port)
  const launch = directCommand(binary, args, serverEnv)
  const proc = Bun.spawn({
    cmd: [launch.command, ...launch.args],
    env: serverEnv,
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  })

  let exitCode: number | null = null
  let disposePromise: Promise<void> | undefined
  proc.exited.then((code) => {
    exitCode = code
  })

  const dispose = (): Promise<void> => {
    if (disposePromise !== undefined) return disposePromise
    disposePromise = stopProcess(proc)
    return disposePromise
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  const headers = openCodeBasicAuthHeaders(password)
  const deadline = Date.now() + readyTimeoutMs
  try {
    for (;;) {
      if (exitCode !== null) {
        throw new Error(
          `Temporary OpenCode server exited ${String(exitCode)} before it was ready.`,
        )
      }
      try {
        const response = await fetch(`${baseUrl}/api/config`, {
          headers,
          signal: AbortSignal.timeout(1_000),
        })
        if (response.ok) {
          break
        }
      } catch {
        // Not listening yet, or the request timed out.
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Temporary OpenCode server did not accept connections on ${baseUrl} within ${String(readyTimeoutMs)}ms.`,
        )
      }
      await sleep(100)
    }
  } catch (error) {
    await dispose()
    throw error
  }

  return {
    baseUrl,
    password,
    headers,
    pid: proc.pid,
    dispose,
  }
}
