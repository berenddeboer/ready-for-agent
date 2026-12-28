import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const home = process.cwd()
const repo = join(home, "repo")
const credentials = dirname(home)
const tokenFile = join(credentials, ".github-token")
const githubCli = Bun.which("gh")
const env = {
  HOME: home,
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  // Agent commands and hooks need the tools `mise bootstrap` adds.
  PATH: `${credentials}/bin:${home}/.local/share/mise/shims:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
  MISE_YES: "1",
  GIT_TERMINAL_PROMPT: "0",
}

async function run(args: string[], cwd = home, captureStderr = false) {
  const child = Bun.spawn(args, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: captureStderr ? "pipe" : "ignore",
  })
  const [code, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ])
  return { code, stderr }
}

/** Replace the token at once: Git or gh may be reading it. */
function saveToken(token: string) {
  writeFileSync(`${tokenFile}.new`, token, { mode: 0o600 })
  renameSync(`${tokenFile}.new`, tokenFile)
}

async function prepare(project: string, branch: string, token: string) {
  // Git and gh read the token from its file when they need it, so it is never
  // in the environment of other commands and hooks.
  const access = await fetch(`https://api.github.com/repos/${project}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "ready-for-agent",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined)
  if (!access) return "github-connection"
  await access.body?.cancel()
  if (access.status === 401 || access.status === 403 || access.status === 404)
    return "github-authentication"
  if (!access.ok) return "github-connection"
  const path = `${project}.git`
  const helper = join(credentials, ".github-credential")
  saveToken(token)
  if (githubCli) {
    mkdirSync(join(credentials, "bin"), { mode: 0o700 })
    writeFileSync(
      join(credentials, "bin", "gh"),
      `#!/bin/sh
GH_TOKEN="$(cat '${tokenFile}')" exec '${githubCli}' "$@"
`,
      { mode: 0o700, flag: "wx" },
    )
  }
  writeFileSync(
    helper,
    `#!/bin/sh
[ "$1" = get ] || exit 0
while IFS= read -r line && [ -n "$line" ]; do
  case "$line" in
    protocol=*) protocol=\${line#*=};;
    host=*) host=\${line#*=};;
    path=*) path=\${line#*=};;
  esac
done
[ "$protocol" = https ] && [ "$host" = github.com ] && [ "$path" = '${path}' ] || exit 0
printf 'username=x-access-token\\npassword=%s\\n' "$(cat '${tokenFile}')"
`,
    { mode: 0o700, flag: "wx" },
  )
  const clone = await run(
    [
      "git",
      "clone",
      "-c",
      "credential.useHttpPath=true",
      "-c",
      "credential.helper=",
      "-c",
      `credential.helper=${helper}`,
      "--",
      `https://github.com/${path}`,
      repo,
    ],
    home,
    true,
  )
  if (clone.code !== 0) {
    return /authentication failed|could not read username|repository not found|returned error: (401|403|404)/i.test(
      clone.stderr,
    )
      ? "github-authentication"
      : "clone"
  }
  // A fresh clone's HEAD is the server's default branch (the local workflow's
  // preferred base). Require a usable HEAD rather than falling back to the host.
  // A checkout that replaces a lost one continues from what was pushed.
  const pushed = `refs/remotes/origin/${branch}`
  const isPushed =
    (await run(["git", "rev-parse", "--verify", "--quiet", pushed], repo))
      .code === 0
  const switched = await run(
    [
      "git",
      "switch",
      "--no-track",
      "-c",
      branch,
      ...(isPushed ? [pushed] : []),
    ],
    repo,
  )
  if (switched.code !== 0) return "branch"
  try {
    const config = Bun.TOML.parse(
      await Bun.file(join(repo, "mise.toml")).text(),
    )
    if (
      !config ||
      typeof config !== "object" ||
      !("tasks" in config) ||
      !config.tasks ||
      typeof config.tasks !== "object" ||
      !("bootstrap" in config.tasks)
    )
      return "mise-config"
  } catch {
    return "mise-config"
  }
  // Installs the declared system packages, then the tools (which may need those
  // packages), then runs the bootstrap task.
  const bootstrap = await run(["mise", "bootstrap"], repo)
  return bootstrap.code === 0 ? "ready" : "mise-bootstrap"
}

const validToken = /^[a-z0-9_.-]+$/i
mkdirSync(home, { recursive: true, mode: 0o700 })
let status = "unprepared"
let preparedProject: string | undefined
let harness: Bun.ServerWebSocket<undefined> | undefined
let worker: Bun.ServerWebSocket<undefined> | undefined
let child: Bun.Subprocess | undefined
/** Resolves once the worker of every earlier connection has exited. */
let stopped: Promise<unknown> = Promise.resolve()

// Stopping the worker also ends the commands it was running.
function stopWorker() {
  // Bun runs close handlers synchronously, so forget the worker first.
  const link = worker
  worker = undefined
  link?.close()
  if (!child) return
  const stopping = child
  child = undefined
  stopping.kill()
  const force = setTimeout(() => stopping.kill("SIGKILL"), 5_000)
  stopped = stopping.exited.then(() => clearTimeout(force))
}

// Bun returns -1 for a queued send and 0 for a dropped frame.
Bun.serve<undefined>({
  hostname: "127.0.0.1",
  port: 8081,
  fetch(request, server) {
    if (harness && child && !worker && server.upgrade(request)) return
    return new Response(null, { status: 404 })
  },
  websocket: {
    open(socket) {
      worker = socket
    },
    message(socket, bytes) {
      if (
        socket !== worker ||
        typeof bytes === "string" ||
        !harness ||
        harness.sendBinary(bytes) === 0
      )
        socket.close()
    },
    close(socket) {
      if (socket !== worker) return
      worker = undefined
      harness?.close()
    },
  },
})

Bun.serve<undefined>({
  hostname: "0.0.0.0",
  port: Number(process.env.RFA_MICROVM_PORT ?? 8080),
  maxRequestBodySize: 1024,
  async fetch(request, server) {
    const path = new URL(request.url).pathname
    if (path === "/checkout" && request.method === "GET")
      return new Response(status)
    if (path === "/machine" && status === "ready" && server.upgrade(request))
      return
    if (path !== "/checkout" || request.method !== "POST")
      return new Response(null, { status: 404 })
    const project = request.headers.get("x-rfa-project") ?? ""
    // The Harness sends the operator's current login on every reconnection.
    if (status === "ready" && project === preparedProject) {
      const token = await request.text().catch(() => "")
      if (!validToken.test(token)) return new Response(null, { status: 422 })
      saveToken(token)
      return new Response(null, { status: 202 })
    }
    if (status !== "unprepared") return new Response(null, { status: 409 })
    const branch = request.headers.get("x-rfa-branch") ?? ""
    if (
      !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(project) ||
      !/^rfa\/[a-z0-9/-]+$/i.test(branch)
    )
      return new Response(null, { status: 400 })
    status = "preparing"
    const token = await request.text().catch(() => "")
    if (!validToken.test(token)) {
      status = "github-authentication"
      return new Response(null, { status: 422 })
    }
    void prepare(project, branch, token).then(
      (result) => {
        status = result
        if (result === "ready") preparedProject = project
        else rmSync(tokenFile, { force: true })
      },
      () => {
        status = "worker-setup"
        rmSync(tokenFile, { force: true })
      },
    )
    return new Response(null, { status: 202 })
  },
  websocket: {
    open(socket) {
      // After a suspension or a lost network the old connection may never
      // close here, so an authenticated new one replaces it.
      const replaced = harness
      harness = socket
      replaced?.close()
      stopWorker()
    },
    async message(socket, bytes) {
      if (socket !== harness) return
      if (typeof bytes !== "string") {
        if (!worker || worker.sendBinary(bytes) === 0) socket.close()
        return
      }
      // The invitation of a new worker, or nothing to reconnect a paired one.
      if (child) return socket.close()
      await stopped
      if (socket !== harness || child) return
      const started = Bun.spawn(
        [process.execPath, join(import.meta.dir, "machine-worker.js")],
        {
          cwd: home,
          env,
          stdin: new Blob([bytes]),
          stdout: "ignore",
          stderr: "ignore",
        },
      )
      child = started
      void started.exited.then(() => {
        if (child === started) socket.close()
      })
    },
    close(socket) {
      if (socket !== harness) return
      harness = undefined
      stopWorker()
    },
  },
})
