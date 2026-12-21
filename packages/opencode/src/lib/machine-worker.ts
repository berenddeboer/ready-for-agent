/** Foreground POSIX worker. Run in a disposable home containing the checkout. */
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve, sep } from "node:path"
import { localFiles } from "@opencode/core/environment/local"
import { Identity } from "@opencode/core/machine/identity"
import { Join } from "@opencode/core/machine/join"
import { Link } from "@opencode/core/machine/link"
import {
  type FileCall,
  type FromWorker,
  Instance,
} from "@opencode/core/machine/wire"
import { Effect, Option, Queue, Stream } from "effect"
import { commands } from "./machine-commands.js"

const home = process.cwd()
function path(input: string) {
  const target = resolve(input)
  if (target !== home && !target.startsWith(home + sep))
    throw new Error("Outside worker home")
  return target
}

function file(call: FileCall) {
  switch (call.call) {
    case "move":
      return localFiles.move(path(call.from), path(call.to))
    case "read":
      return localFiles.read(path(call.path), call.range)
    case "write":
    case "append":
      return localFiles[call.call](path(call.path), call.bytes)
    default:
      return localFiles[call.call](path(call.path))
  }
}

function files(call: FileCall, send: (reply: FromWorker) => void) {
  return Effect.gen(function* () {
    const req = call.req
    try {
      const result = yield* Effect.result(file(call))
      if (result._tag === "Success")
        return send({
          type: "fs",
          req,
          ok: true,
          result: result.success ?? null,
        })
      const error = result.failure
      const message = error.message
      send({
        type: "fs",
        req,
        ok: false,
        error:
          error._tag === "Environment.WrongKind"
            ? { kind: "wrong_kind", message, actual: error.actual }
            : {
                kind:
                  error._tag === "Environment.NotFound"
                    ? "not_found"
                    : "failed",
                message,
              },
      })
    } catch (error) {
      send({
        type: "fs",
        req,
        ok: false,
        error: { kind: "failed", message: String(error) },
      })
    }
  })
}

const run = Effect.gen(function* () {
  const input = (yield* Effect.promise(() => Bun.stdin.text())).trim()
  const state = ".machine-link"
  const invite = Join.decode(input || readFileSync(state, "utf8"))
  if (Option.isNone(invite)) throw new Error("Invalid Machine invitation")
  const { reach, home: server, secret } = invite.value
  const endpoint = reach.find((r) => r.type === "url")
  if (!endpoint) throw new Error("Expected a WebSocket invitation")
  const url = new URL(endpoint.url)
  if (
    url.protocol !== "wss:" &&
    !(url.protocol === "ws:" && url.hostname === "127.0.0.1")
  )
    throw new Error("Expected secure or loopback Machine endpoint")
  const key = ".machine-key"
  if (input && !existsSync(key))
    writeFileSync(key, randomBytes(32), { mode: 0o600, flag: "wx" })
  const identity = Identity.fromSeed(readFileSync(key))
  mkdirSync(".cache/opencode/shell", { recursive: true })
  const queue = yield* Queue.bounded<Uint8Array, Link.Closed>(256)
  const socket = new WebSocket(url)
  socket.binaryType = "arraybuffer"
  yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()))
  socket.onmessage = (event) => {
    if (
      !(event.data instanceof ArrayBuffer) ||
      !Queue.offerUnsafe(queue, new Uint8Array(event.data))
    )
      socket.close()
  }
  socket.onclose = () => Effect.runSync(Queue.fail(queue, new Link.Closed()))
  const link = yield* Effect.gen(function* () {
    yield* Effect.callback<void, Link.Closed>((resume) => {
      socket.onopen = () => resume(Effect.void)
      socket.onerror = () => resume(Effect.fail(new Link.Closed()))
    })
    return yield* Link.connect(
      {
        send: (bytes) => Effect.sync(() => socket.send(bytes)),
        receive: Queue.take(queue),
      },
      { home: server, identity, ...(input ? { secret } : {}) },
    )
  }).pipe(Effect.timeout("10 seconds"))
  // Keep the authenticated server key and endpoint, never the one-use secret.
  if (input)
    writeFileSync(
      state,
      Join.encode({ ...invite.value, secret: new Uint8Array(32) }),
      { flag: "wx", mode: 0o600 },
    )
  const jobs = commands({ home, path, send: link.send })
  yield* Effect.addFinalizer(() => Effect.sync(jobs.stop))
  process.once("SIGINT", () => socket.close())
  process.once("SIGTERM", () => socket.close())
  link.send({
    type: "hello",
    protocol: 3,
    os: process.platform,
    arch: process.arch,
    home,
    shell: "/bin/sh",
    instance: Instance.make(crypto.randomUUID()),
    processes: [],
    capabilities: ["output-file"],
  })
  yield* Stream.runForEach(link.messages, (call) =>
    call.type === "fs"
      ? files(call, link.send)
      : Effect.sync(() => jobs.handle(call)),
  )
})

await Effect.runPromise(Effect.scoped(run))
