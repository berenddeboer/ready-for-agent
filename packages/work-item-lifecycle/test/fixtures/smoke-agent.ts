import { spawn } from "node:child_process"

/** Fixture agent: a worker takes a lock, then the turn hangs or completes. */
const [mode, holdLock = "", port = "", ready = "", prompt] =
  process.argv.slice(2)
console.log(JSON.stringify({ sessionId: "smoke-session" }))
const worker = spawn(
  process.execPath,
  mode === "hang" ? [holdLock, port, ready] : [holdLock, port],
  { stdio: "inherit" },
)
worker.once("exit", (code) => {
  console.log(JSON.stringify({ text: prompt }))
  process.exit(code ?? 1)
})
