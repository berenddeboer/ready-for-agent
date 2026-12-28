import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { KeymaxxerError, SecretName } from "@ready-for-agent/keymaxxer-service"
import { startOwnedOpenCodeServer } from "@ready-for-agent/opencode"
import {
  type MachineConnection,
  connectRecordedCheckout,
  type launchRemoteCheckout,
  makeRemoteCheckoutScope,
  reconnectRemoteCheckout,
  suspendRecordedMicrovm,
} from "../src/server/remote-checkout.js"
import { sendCheckoutCredential } from "../src/server/remote-checkout-credential.js"
import { expect, spyOn, test } from "bun:test"

const token = "synthetic_github_token"
const id = "mvm-test"
/** AWS gives a MicroVM's hostname an ID unrelated to its own. */
const endpointHost =
  "fad157ee-0000-4000-8000-62b6bab58dbe.lambda-microvm.ap-southeast-2.on.aws"
const arn =
  "arn:aws:lambda:ap-southeast-2:123456789012:microvm-image:ready-for-agent-arm-64-4096"
const branch = "rfa/owner-repo/12/wi-test"
const project = "owner/repo"
const settings = {
  profile: "runtime",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 1234,
} as const

async function scenario(mode: string) {
  const root = await mkdtemp(join(tmpdir(), "rfa-microvm-test-"))
  const originalPath = process.env.PATH ?? ""
  const scope = makeRemoteCheckoutScope()
  const timestamp = (value: string) =>
    mode === "wire-timestamps" ? Date.parse(value) / 1000 : value
  let shutdown: Promise<void> | undefined
  const terminationFails = mode === "cleanup" || mode === "shutdown-cleanup"
  const launchUnconfirmed = mode === "shutdown-unconfirmed-launch"
  const host = join(root, "host")
  const guest = join(root, "guest")
  const source = join(root, "source")
  await Promise.all([host, guest, source].map((dir) => mkdir(dir)))
  const git = Bun.which("git") ?? "git"
  const runGit = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync([git, ...args], { cwd })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  const script = (file: string, text: string) =>
    writeFile(file, text, { mode: 0o700 })
  const startShutdown = () => {
    shutdown = scope.dispose()
    void shutdown.catch(() => undefined)
  }
  let machine = ""
  let paired = false
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      if (launchUnconfirmed && new URL(request.url).pathname === "/shutdown") {
        startShutdown()
        return new Response(null, { status: 204 })
      }
      if (request.headers.has("upgrade") && server.upgrade(request)) return
      if (request.method === "POST") {
        const body = await request.json()
        machine = body.name
        return Response.json({ data: { join: "fixture-invitation" } })
      }
      return Response.json({
        data: [
          { id: machine, status: { type: paired ? "online" : "unpaired" } },
        ],
      })
    },
    websocket: {
      message(socket, data) {
        const message = Buffer.from(data).toString()
        if (message === "worker") socket.sendBinary(Buffer.from("harness"))
        if (message === "paired") paired = true
      },
      close() {
        paired = false
      },
    },
  })
  let worker: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
  let owned: Awaited<ReturnType<typeof startOwnedOpenCodeServer>> | undefined
  let startOwned:
    | (() => ReturnType<typeof startOwnedOpenCodeServer>)
    | undefined
  let checkout: Awaited<ReturnType<typeof launchRemoteCheckout>> | undefined
  try {
    runGit(source, "init", "-b", "integration")
    await writeFile(join(source, "README"), "fresh remote base\n")
    if (mode !== "missing-task")
      await writeFile(
        join(source, "mise.toml"),
        // Only `mise bootstrap` runs this hook, as it does system packages.
        '[bootstrap.hooks]\npost-packages = "touch packages-ready"\n[tasks.bootstrap]\nrun = "sh bootstrap.sh"\n',
      )
    await Bun.write(
      join(source, "install-git-hooks.sh"),
      Bun.file(join(import.meta.dir, "../../../scripts/install-git-hooks.sh")),
    )
    await script(
      join(guest, "hk"),
      `#!/bin/sh
case "$1" in
  --version) exit 0 ;;
  install) printf 'hook\\n' > .git/hooks/pre-commit ;;
  *) exit 1 ;;
esac
`,
    )
    await writeFile(
      join(source, "bootstrap.sh"),
      `#!/bin/sh
set -eu
rm packages-ready
test "$MISE_YES/$GIT_TERMINAL_PROMPT" = 1/0
test -z "\${AWS_SECRET_ACCESS_KEY:-}\${OPENAI_API_KEY:-}\${GITHUB_TOKEN:-}"
bash install-git-hooks.sh
${mode === "failed-bootstrap" ? `cat "$HOME/../.github-token" >&2; exit 27` : "touch bootstrapped"}
`,
    )
    runGit(source, "add", ".")
    runGit(
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Base",
    )
    if (mode === "pushed-branch") {
      runGit(source, "switch", "-qc", branch)
      await writeFile(join(source, "pushed"), "earlier work\n")
      runGit(source, "add", ".")
      runGit(
        source,
        ...["-c", "user.name=Test", "-c", "user.email=test@example.com"],
        ...["commit", "-qm", "Pushed"],
      )
      runGit(source, "switch", "-q", "integration")
    }
    await script(
      join(host, "aws"),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${join(host, "calls")}'
case "$*" in
  # AWS looks images up by ARN and refuses their names.
  *"--image-identifier "[!a]*) echo '{"Code":"ValidationException"}' >&2; exit 254 ;;
esac
case "$2" in
  get-caller-identity) echo '{"Account":"123456789012"}' ;;
  get-microvm-image) ${mode === "missing-image" ? "echo '{}' ;; #" : ""} echo '{"imageArn":"${arn}","latestActiveImageVersion":"1.0"}' ;;
  get-microvm-image-version) echo '{"cpuConfigurations":[{"architecture":"ARM_64"}],"resources":[{"minimumMemoryInMiB":4096}]}' ;;
  run-microvm)
    if [ '${mode}' = recover-launch ] || [ '${mode}' = shutdown-unconfirmed-launch ]; then
      previous='${join(host, "launch-request")}'
      if [ ! -f "$previous" ]; then
        printf '%s' "$*" > "$previous"
        exit 1
      fi
      [ "$(cat "$previous")" = "$*" ] || exit 9
      if [ '${mode}' = shutdown-unconfirmed-launch ]; then
        '${process.execPath}' -e 'await fetch("${api.url.origin}/shutdown")'
        exit 1
      fi
    fi
    echo '{"microvmId":"${id}","state":"PENDING"}' ;;
  get-microvm)
    if test -f '${join(host, "terminated")}'; then
      echo '{"state":"TERMINATED","terminatedAt":${JSON.stringify(timestamp("2026-12-23T00:01:00Z"))}}'
    else
      state=$(cat '${join(host, "vm-state")}' 2>/dev/null || echo RUNNING)
      echo '{"state":"'$state'","startedAt":${JSON.stringify(timestamp("2026-12-23T00:00:00Z"))},"endpoint":"${endpointHost}${mode === "untrusted-endpoint" ? ".example.com" : ""}"}'
    fi ;;
  create-microvm-auth-token) echo '{"authToken":{"X-aws-proxy-auth":"synthetic.aws.token"}}' ;;
  suspend-microvm) echo SUSPENDED > '${join(host, "vm-state")}' ;;
  resume-microvm) echo RUNNING > '${join(host, "vm-state")}' ;;
  terminate-microvm) ${terminationFails ? "echo '\"synthetic_github_token\"' >&2; exit 1 ;; #" : ""} touch '${join(host, "terminated")}' ;;
  *) exit 8 ;;
esac
`,
    )
    await script(
      join(guest, "git"),
      `#!/bin/sh
set -eu
if [ "$1" = clone ]; then
  test "$9" = https://github.com/${project}.git
  got=$(printf 'protocol=https\\nhost=github.com\\npath=${project}.git\\n\\n' | '${git}' -c "$3" -c "$7" credential fill 2>/dev/null)
  case "$got" in *"password=${token}") ;; *) exit 9 ;; esac
  ${mode === "github-auth" ? `echo 'fatal: Authentication failed for synthetic fixture' >&2; echo '${token}' >&2; exit 128` : ""}
  '${git}' clone -q -c "$3" -c "$7" '${source}' "\${10}"
  '${git}' -C "\${10}" remote set-url origin "$9"
else
  exec '${git}' "$@"
fi
`,
    )
    // The ordinary suite simulates OpenCode's peer; the optional baseline
    // run below exercises the very same tunnel against native protocol 3.
    if (process.env.RFA_REMOTE_TEST_OPENCODE && mode === "success") {
      const build = await Bun.build({
        entrypoints: [
          join(
            import.meta.dir,
            "../../../packages/opencode/src/lib/machine-worker.ts",
          ),
        ],
        target: "bun",
        outdir: guest,
        define: { __dirname: "import.meta.dir" },
        naming: { asset: "[name].[ext]" },
      })
      expect(build.success).toBe(true)
      const environment = {
        HOME: host,
        PATH: originalPath,
        XDG_CONFIG_HOME: join(host, "config"),
        XDG_DATA_HOME: join(host, "data"),
        XDG_STATE_HOME: join(host, "state"),
        XDG_CACHE_HOME: join(host, "cache"),
        OPENCODE_FLAGS: "machines",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      }
      startOwned = () =>
        startOwnedOpenCodeServer({
          binary: process.env.RFA_REMOTE_TEST_OPENCODE,
          keymaxxerMcpUrl: `${api.url.origin}/unused`,
          environment,
          cwd: host,
        })
      owned = await startOwned()
    } else {
      await writeFile(
        join(guest, "machine-worker.js"),
        `
// Like the real worker, it is invited once and reconnects without invitation.
const invitation = await Bun.stdin.text()
const paired = await Bun.file("paired").exists()
if (invitation !== (paired ? "" : "fixture-invitation")) process.exit(1)
await Bun.write("paired", "")
const socket = new WebSocket("ws://127.0.0.1:8081")
socket.binaryType = "arraybuffer"
socket.onopen = () => socket.send(Buffer.from("worker"))
socket.onmessage = ({ data }) => {
  if (Buffer.from(data).toString() !== "harness") process.exit(2)
  socket.send(Buffer.from("paired"))
}
`,
      )
    }
    // The worker image bundles this entry and its sibling Machine executable.
    await Bun.write(
      join(guest, "checkout-server.ts"),
      Bun.file(
        join(import.meta.dir, "../../../scripts/microvm/checkout-server.ts"),
      ),
    )
    const reserve = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(),
    })
    const port = reserve.port
    reserve.stop(true)
    const vmUrl = `http://127.0.0.1:${port}`
    await writeFile(
      join(guest, "github.js"),
      `
const realFetch = globalThis.fetch
globalThis.fetch = (url, options) => {
  if (url !== "https://api.github.com/repos/${project}") return realFetch(url, options)
  const status = options.headers.authorization === "Bearer ${token}" ? 200 : 401
  return Promise.resolve(new Response(null, { status }))
}
if (${mode === "relay-backpressure"}) {
  const serve = Bun.serve
  Bun.serve = (options) => {
    const open = options.websocket.open
    options.websocket.open = (socket) => {
      const sendBinary = socket.sendBinary.bind(socket)
      // Deliver the frame but report the status Bun returns for queued sends.
      Object.defineProperty(socket, "sendBinary", {
        value: (bytes) => {
          const result = sendBinary(bytes)
          return result > 0 ? -1 : result
        },
      })
      open(socket)
    }
    return serve(options)
  }
}
`,
    )
    worker = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(guest, "github.js"),
        join(guest, "checkout-server.ts"),
      ],
      {
        cwd: guest,
        env: {
          PATH: `${guest}:${originalPath}`,
          RFA_MICROVM_PORT: String(port),
          AWS_SECRET_ACCESS_KEY: "synthetic_aws_credential",
          OPENAI_API_KEY: "synthetic_model_credential",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const workerOutput = Promise.all([
      new Response(worker.stdout).text(),
      new Response(worker.stderr).text(),
    ])
    let sends = 0
    const network = {
      async fetch(url: string, init: RequestInit) {
        if (mode === "aws-auth") return new Response(null, { status: 403 })
        if (
          (mode === "shutdown" || mode === "shutdown-cleanup") &&
          sends === 1
        ) {
          startShutdown()
          return new Response("preparing")
        }
        expect(new Headers(init.headers).get("X-aws-proxy-auth")).toBe(
          "synthetic.aws.token",
        )
        return fetch(vmUrl + new URL(url).pathname, init).catch(
          () => new Response(null, { status: 503 }),
        )
      },
      connect(_url: string, protocols?: string[]) {
        expect(protocols).toEqual([
          "lambda-microvms",
          "lambda-microvms.authentication.synthetic.aws.token",
          "lambda-microvms.port.8080",
        ])
        if (mode === "connection" || mode === "cleanup")
          throw new Error("Machine connection failed.")
        const ws = new WebSocket(`${vmUrl.replace("http:", "ws:")}/machine`)
        ws.binaryType = "arraybuffer"
        return new Promise<WebSocket>((resolve, reject) => {
          ws.onopen = () => resolve(ws)
          ws.onerror = () =>
            reject(new Error("Fixture Machine connection failed"))
        })
      },
    }
    await script(
      join(host, "curl"),
      `#!${process.execPath}
const config = await Bun.file(process.argv[process.argv.indexOf("--config") + 1]).text()
if (config.includes("${token}")) process.exit(9)
const lines = config.trim().split("\\n")
const url = new URL(JSON.parse(lines[0].slice("url = ".length)))
if (url.origin !== "https://${endpointHost}") process.exit(8)
const headers = lines.slice(1).map(line => JSON.parse(line.slice("header = ".length)).split(": "))
const body = await Bun.stdin.text()
const response = await fetch("${vmUrl}" + url.pathname, { method: "POST", headers, body })
process.stdout.write(String(response.status))
`,
    )
    const attempt = scope.launch({
      settings,
      project,
      branch,
      openCode: owned ?? { baseUrl: api.url.origin, headers: {} },
      attemptsDirectory: join(host, "attempts"),
      network,
      awsBinary: join(host, "aws"),
      async sendCredential(request) {
        sends += 1
        await sendCheckoutCredential({
          ...request,
          secret: Schema.decodeUnknownSync(SecretName)("REPOSITORY_TOKEN"),
          cwd: host,
          keymaxxer: {
            runWithSecrets: (input) =>
              Effect.promise(async () => {
                expect(input.command).not.toContain(token)
                const proc = Bun.spawn(["sh", "-ec", input.command], {
                  cwd: host,
                  stdin: "ignore",
                  stdout: "pipe",
                  stderr: "pipe",
                  env: {
                    PATH: `${host}:${originalPath}`,
                    REPOSITORY_TOKEN: token,
                  },
                })
                const [exitCode, stdout, stderr] = await Promise.all([
                  proc.exited,
                  new Response(proc.stdout).text(),
                  new Response(proc.stderr).text(),
                ])
                return { exitCode, stdout, stderr }
              }),
          },
        })
      },
    })
    const failure = new Map([
      ["missing-task", "declaring a bootstrap task"],
      ["failed-bootstrap", "mise bootstrap failed"],
      ["github-auth", "GitHub rejected the repository token"],
      ["untrusted-endpoint", "did not return a trusted HTTPS"],
      ["aws-auth", "AWS rejected MicroVM ingress authentication"],
      ["connection", "Machine connection failed"],
      ["cleanup", "Could not confirm termination"],
      ["shutdown", "The Harness stopped during MicroVM startup."],
      ["shutdown-cleanup", "Could not confirm termination"],
      ["shutdown-unconfirmed-launch", "AWS did not confirm a VM identity"],
      ["missing-image", "Provision the configured"],
    ]).get(mode)
    let report = ""
    if (failure) {
      report = await attempt.then(
        () => "Unexpected success",
        (error: unknown) => String(error),
      )
      expect(report).toContain(failure)
      if (mode === "shutdown") {
        expect(shutdown).toBeDefined()
        await shutdown
      }
      if (mode === "shutdown-cleanup")
        await expect(shutdown).rejects.toThrow("Could not confirm termination")
      if (launchUnconfirmed)
        await expect(shutdown).rejects.toThrow(
          "AWS did not confirm a VM identity",
        )
      if (mode !== "missing-image" && !terminationFails && !launchUnconfirmed)
        expect(report).toContain("was terminated")
    } else {
      checkout = await attempt
      expect(checkout.directory).toMatch(/^rfa-.*:~\/repo$/)
      const repo = join(guest, "repo")
      expect(runGit(repo, "branch", "--show-current")).toBe(branch)
      expect(runGit(repo, "rev-parse", "HEAD")).toBe(
        runGit(source, "rev-parse", mode === "pushed-branch" ? branch : "HEAD"),
      )
      expect(runGit(repo, "remote", "get-url", "origin")).toBe(
        `https://github.com/${project}.git`,
      )
      expect(await Bun.file(join(repo, "bootstrapped")).exists()).toBe(true)
      expect(await Bun.file(join(repo, ".git/hooks/pre-commit")).text()).toBe(
        "hook\n",
      )
      expect(await Bun.file(join(host, "repo/bootstrapped")).exists()).toBe(
        false,
      )
      await writeFile(join(repo, "unpushed"), "kept\n")
      const microvm = {
        attempt: { id: checkout.directory.split(":")[0], settings, vmId: id },
        attemptsDirectory: join(host, "attempts"),
        saveAttempt: async () => undefined,
        awsBinary: join(host, "aws"),
      }
      const reconnect = () =>
        reconnectRemoteCheckout({
          ...microvm,
          openCode: owned ?? { baseUrl: api.url.origin, headers: {} },
          connectCheckout: (input) =>
            connectRecordedCheckout({ ...input, network }),
        })
      expect(await checkout.connection.isAlive()).toBe(true)
      checkout.connection.close()
      await suspendRecordedMicrovm(microvm)
      expect(await checkout.connection.isAlive()).toBe(false)
      if (owned) {
        // The pairing also outlives the Harness's OpenCode server.
        await owned.dispose()
        owned = await startOwned?.()
      }
      const resumed: MachineConnection = await reconnect()
      expect(await resumed.isAlive()).toBe(true)
      // The MicroVM has not noticed that this connection is gone.
      const replacement = await reconnect()
      expect(await replacement.isAlive()).toBe(true)
      expect(await resumed.isAlive()).toBe(false)
      expect(await Bun.file(join(repo, "unpushed")).text()).toBe("kept\n")
      replacement.close()
      await checkout.dispose()
    }
    const calls = await Bun.file(join(host, "calls")).text()
    if (mode === "missing-image") {
      expect(calls).not.toContain(" run-microvm ")
      expect(sends).toBe(0)
      return
    }
    expect(calls.match(/ run-microvm /g)).toHaveLength(
      mode === "recover-launch" || launchUnconfirmed ? 2 : 1,
    )
    expect(calls.match(/ terminate-microvm /g) ?? []).toHaveLength(
      launchUnconfirmed ? 0 : 1,
    )
    expect(calls).toContain("--maximum-duration-in-seconds 1234")
    expect(calls).toContain(`--image-identifier ${arn} --image-version 1.0`)
    expect(calls).toContain("--profile=runtime --region ap-southeast-2")
    if (mode === "untrusted-endpoint")
      expect(calls).not.toContain("create-microvm-auth-token")
    else if (!launchUnconfirmed)
      expect(calls).toContain("--expiration-in-minutes 20 --allowed-ports")
    expect(sends).toBe(
      mode === "aws-auth" || mode === "untrusted-endpoint" || launchUnconfirmed
        ? 0
        : 1,
    )
    expect(await Bun.file(join(host, "terminated")).exists()).toBe(
      !terminationFails && !launchUnconfirmed,
    )
    const journals = await readdir(join(host, "attempts"))
    const journal = await Bun.file(join(host, "attempts", journals[0])).text()
    if (launchUnconfirmed) {
      expect(journal).toContain('"event":"launch-unconfirmed"')
    } else {
      expect(journal).toContain('"state":"RUNNING"')
      expect(journal).toContain('"startedAt":"2026-12-23T00:00:00.000Z"')
      expect(journal).toContain(
        terminationFails
          ? "termination-unconfirmed"
          : '"terminatedAt":"2026-12-23T00:01:00.000Z"',
      )
    }
    worker.kill()
    await worker.exited
    expect(
      [journal, calls, report, ...(await workerOutput)].join(""),
    ).not.toContain(token)
  } finally {
    await scope.dispose()
    await owned?.dispose()
    api.stop(true)
    worker?.kill()
    await worker?.exited
    await rm(root, { recursive: true, force: true })
  }
}

for (const mode of [
  "success",
  "pushed-branch",
  "relay-backpressure",
  "wire-timestamps",
  "recover-launch",
  "shutdown",
  "shutdown-cleanup",
  "shutdown-unconfirmed-launch",
  "missing-task",
  "failed-bootstrap",
  "github-auth",
  "untrusted-endpoint",
  "aws-auth",
  "connection",
  "cleanup",
  "missing-image",
])
  test(`remote checkout: ${mode}`, () => scenario(mode), 30_000)

test.each([
  ["Keymaxxer sidecar request failed: timed out", /Keymaxxer was busy.*Retry/],
  [
    "Keymaxxer sidecar request failed",
    /^Could not send the configured GitHub credential through Keymaxxer\.$/,
  ],
])("credential send failure: %s", async (message, expected) => {
  await expect(
    sendCheckoutCredential({
      secret: "REPOSITORY_TOKEN",
      cwd: tmpdir(),
      url: `https://${endpointHost}/checkout`,
      headers: {},
      keymaxxer: {
        runWithSecrets: () =>
          Effect.fail(
            new KeymaxxerError({ operation: "runWithSecrets", message }),
          ),
      },
    }),
  ).rejects.toThrow(expected)
})

test.each([
  {
    name: "Keymaxxer failure",
    run: Effect.fail(
      new KeymaxxerError({
        operation: "runWithSecrets",
        message: "Keymaxxer sidecar request failed",
        reason: "HTTP 500",
      }),
    ),
    logged: ["Keymaxxer sidecar request failed", "HTTP 500"],
  },
  {
    name: "curl failure",
    run: Effect.succeed({ exitCode: 28, stdout: "000", stderr: token }),
    logged: ["28", "000"],
  },
  {
    name: "unexpected output",
    run: Effect.succeed({ exitCode: 1, stdout: token, stderr: token }),
    logged: ["exitCode"],
  },
])("logs why the credential was not sent: $name", async ({ run, logged }) => {
  const log = spyOn(console, "log").mockImplementation(() => undefined)
  let output = ""
  try {
    await expect(
      sendCheckoutCredential({
        secret: "REPOSITORY_TOKEN",
        cwd: tmpdir(),
        url: `https://${endpointHost}/checkout`,
        headers: { authorization: "synthetic-header" },
        keymaxxer: { runWithSecrets: () => run },
      }),
    ).rejects.toThrow()
    output = Bun.inspect(log.mock.calls)
  } finally {
    log.mockRestore()
  }
  for (const text of logged) expect(output).toContain(text)
  for (const text of [token, "curl", endpointHost, "synthetic-header"])
    expect(output).not.toContain(text)
})
