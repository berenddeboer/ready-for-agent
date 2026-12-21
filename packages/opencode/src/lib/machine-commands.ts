import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, openSync, statSync, unlinkSync } from "node:fs"
import type { FromWorker, ToWorker } from "@opencode/core/machine/wire"

export function commands({
  home,
  resolveInHome,
  send,
}: {
  home: string
  resolveInHome: (input: string) => string
  send: (reply: FromWorker) => void
}) {
  const running = new Map<string, ChildProcess>()
  function kill(child: ChildProcess, signal: NodeJS.Signals) {
    if (!child.pid) return
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        throw error
    }
  }
  function start(call: Extract<ToWorker, { type: "start" }>) {
    const { id, argv } = call
    let pendingOutput: string | undefined
    const fail = (error: unknown) => {
      let message = String(error)
      if (pendingOutput) {
        try {
          unlinkSync(pendingOutput)
        } catch (cleanupError) {
          message += `; output cleanup failed: ${String(cleanupError)}`
        }
        pendingOutput = undefined
      }
      send({ type: "failed", request: "start", id, message })
    }
    let fd: number | undefined
    try {
      const cwd = resolveInHome(call.cwd)
      const outputFile = call.outputFile && resolveInHome(call.outputFile)
      if (outputFile) {
        fd = openSync(outputFile, "wx", 0o600)
        pendingOutput = outputFile
      }
      const child = spawn(argv[0], argv.slice(1), {
        cwd,
        detached: true,
        // Protocol 3 overlays the command environment on the worker defaults.
        env: { HOME: home, PATH: process.env.PATH, ...call.env },
        stdio: [call.stdin ? "pipe" : "ignore", fd ?? "pipe", fd ?? "pipe"],
      })
      child.on("error", (error) => {
        if (!child.pid) fail(error)
      })
      if (!child.pid) return
      pendingOutput = undefined
      running.set(id, child)
      send({ type: "started", id, pid: child.pid })
      let bytes = 0
      for (const stream of ["stdout", "stderr"] as const) {
        child[stream]?.on("data", (data: Buffer) => {
          send({ type: "output", id, offset: bytes, stream, data })
          bytes += data.length
        })
      }
      child.on("close", (code, signal) => {
        running.delete(id)
        if (outputFile) {
          try {
            bytes = statSync(outputFile).size
          } catch (error) {
            send({
              type: "exit",
              id,
              code: 1,
              bytes,
              outputError: String(error),
            })
            return
          }
        }
        if (code === null)
          send({ type: "exit", id, code, signal: signal ?? "unknown", bytes })
        else send({ type: "exit", id, code, bytes })
      })
    } catch (error) {
      fail(error)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  return {
    stop: () => {
      for (const child of running.values()) kill(child, "SIGKILL")
    },
    handle(call: ToWorker) {
      switch (call.type) {
        case "start":
          return start(call)
        case "kill": {
          const child = running.get(call.id)
          if (child) kill(child, call.signal)
          return
        }
        case "stdin": {
          const { id, req, data } = call
          const input = running.get(id)?.stdin
          const ack = (error?: Error | null) =>
            send(
              error
                ? { type: "stdin", id, req, ok: false, message: error.message }
                : { type: "stdin", id, req, ok: true },
            )
          if (!input?.writable) return ack(new Error("stdin closed"))
          if (data === null) input.end(ack)
          else input.write(data, ack)
          return
        }
        case "attach":
          return send({
            type: "failed",
            request: "attach",
            id: call.id,
            message: "Worker restarted; command unavailable",
          })
        case "release":
          return
        case "hello-refused":
          throw new Error(call.reason)
        case "update":
          return send({
            type: "update",
            req: call.req,
            ok: false,
            reason: "unsupported",
          })
        default:
          return send({
            type: "peer",
            req: call.req,
            ok: false,
            message: "Peer links unsupported",
          })
      }
    },
  }
}
