import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Clock, Effect } from "effect"
import type { RemoteExecution } from "@ready-for-agent/db-service"
import {
  DEPLOY_WORKER_IMAGE,
  WorkerImageOutdated,
} from "./remote-checkout-credential.js"

type Fields = Record<string, unknown>
const object = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value)
    ? { ...value }
    : {}

const port = "8080"
const machineApi = "/api/experimental/machine"
const workerAddress = "ws://127.0.0.1:8081"
const states = new Set([
  "PENDING",
  "RUNNING",
  "SUSPENDING",
  "SUSPENDED",
  "TERMINATING",
  "TERMINATED",
])

class AwsRequestRejected extends Error {}
class MicrovmTerminationUnconfirmed extends Error {}
/** AWS has ended the MicroVM, so its checkout is gone. */
export class MicrovmEnded extends Error {}

async function aws(
  binary: string,
  settings: RemoteExecution,
  service: "lambda-microvms" | "sts",
  action: string,
  ...args: string[]
) {
  try {
    const cli = Bun.spawn(
      [
        binary,
        service,
        action,
        ...args,
        `--profile=${settings.profile}`,
        "--region",
        settings.region,
        "--no-cli-pager",
        "--no-cli-auto-prompt",
        "--output",
        "json",
        "--cli-error-format",
        "json",
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(60_000),
      },
    )
    const [exit, stdout, stderr] = await Promise.all([
      cli.exited,
      new Response(cli.stdout).text(),
      new Response(cli.stderr).text(),
    ])
    if (exit === 0) return stdout.trim() ? object(JSON.parse(stdout)) : {}
    const { Code } = object(JSON.parse(stderr))
    if (
      Code === "AccessDeniedException" ||
      Code === "UnauthorizedException" ||
      Code === "ExpiredTokenException" ||
      Code === "UnrecognizedClientException"
    )
      throw new AwsRequestRejected(
        `AWS rejected ${action}. Check profile sign-in and permissions.`,
      )
  } catch (error) {
    if (error instanceof AwsRequestRejected) throw error
  }
  throw new Error(
    `AWS ${action} failed. Check AWS CLI v2, profile, region and image.`,
  )
}

function awsTimestamp(value: unknown) {
  const milliseconds =
    typeof value === "number"
      ? value * 1000
      : typeof value === "string"
        ? Date.parse(value)
        : Number.NaN
  const date = new Date(milliseconds)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

/**
 * Read at once and then every 250 ms until there is a result or the budget is
 * spent. A failed read ends the wait.
 */
export const pollUntil = Effect.fn("RemoteCheckout.pollUntil")(function* <T, E>(
  label: string,
  budgetMs: number,
  read: Effect.Effect<T | undefined, E>,
) {
  const deadline = (yield* Clock.currentTimeMillis) + budgetMs
  do {
    const result = yield* read
    if (result !== undefined) return result
    yield* Effect.sleep(250)
  } while ((yield* Clock.currentTimeMillis) < deadline)
  return yield* Effect.fail(new Error(`${label} timed out.`))
})

/**
 * Poll AWS, a MicroVM or OpenCode. They change in real time, so this always
 * uses the live clock, whatever clock the caller runs on.
 */
const waitFor = <T>(
  label: string,
  budgetMs: number,
  read: () => Promise<T | undefined>,
) =>
  Effect.runPromise(
    pollUntil(
      label,
      budgetMs,
      Effect.tryPromise({ try: read, catch: (error) => error }),
    ),
  )

async function connect(url: string, protocols?: string[]) {
  const socket = new WebSocket(url, protocols)
  socket.binaryType = "arraybuffer"
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Machine connection timed out.")),
        10_000,
      )
      const done = (connected: boolean) => {
        clearTimeout(timer)
        if (connected) resolve()
        else
          reject(
            new Error(
              "Machine connection failed. Check the AWS endpoint and authentication.",
            ),
          )
      }
      socket.addEventListener("open", () => done(true), { once: true })
      socket.addEventListener("error", () => done(false), { once: true })
      socket.addEventListener("close", () => done(false), { once: true })
    })
    return socket
  } catch (error) {
    socket.close()
    throw error
  }
}

const setupFailures = new Map([
  [
    "github-connection",
    "Could not verify repository access with GitHub from the MicroVM.",
  ],
  [
    "github-authentication",
    "GitHub rejected your GitHub CLI login for this repository. Check with `gh auth status` that the active account can access it. Sign in again if the login expired, and run `gh auth refresh` if the organization requires single sign-on.",
  ],
  [
    "clone",
    "Git clone failed. Check repository access and MicroVM internet egress.",
  ],
  ["branch", "Could not check out the implementation branch from GitHub."],
  [
    "mise-config",
    "The GitHub default branch must contain a root mise.toml declaring a bootstrap task.",
  ],
  ["mise-bootstrap", "mise bootstrap failed on the MicroVM."],
  ["worker-setup", "The MicroVM could not initialize the checkout."],
])

/** One MicroVM launch as last observed. `id` is the attempt, not the VM. */
export type RemoteAttempt = {
  id: string
  settings: RemoteExecution
  vmId?: string
  state?: string
  startedAt?: string
  terminatedAt?: string
}
type SaveAttempt = (attempt: RemoteAttempt) => Promise<void>

/** Journal every event on disk and save what AWS last reported. */
async function attemptRecorder(
  attemptsDirectory: string,
  attempt: Pick<RemoteAttempt, "id" | "settings">,
  save: SaveAttempt = async () => {},
) {
  await mkdir(attemptsDirectory, { recursive: true, mode: 0o700 })
  const record = (data: Fields) =>
    appendFile(
      join(attemptsDirectory, `${attempt.id}.jsonl`),
      `${JSON.stringify({ observedAt: new Date().toISOString(), ...data })}\n`,
      { mode: 0o600 },
    )
  const observe = async (id: string, vm: Fields) => {
    const state =
      typeof vm.state === "string" && states.has(vm.state)
        ? vm.state
        : undefined
    const observed = {
      state,
      startedAt: awsTimestamp(vm.startedAt),
      terminatedAt: awsTimestamp(vm.terminatedAt),
    }
    await record({ id, ...observed })
    await save({ ...attempt, vmId: id, ...observed })
    if (!state) throw new Error("AWS did not return a known MicroVM state.")
    return state
  }
  return { record, observe }
}

/** Terminate a MicroVM and wait until AWS confirms it. */
async function terminateMicrovm(
  id: string,
  call: (action: string, ...args: string[]) => Promise<Fields>,
  { record, observe }: Awaited<ReturnType<typeof attemptRecorder>>,
) {
  const terminated = async () =>
    (await observe(
      id,
      await call("get-microvm", "--microvm-identifier", id),
    )) === "TERMINATED"
      ? true
      : undefined
  try {
    await call("terminate-microvm", "--microvm-identifier", id).catch(
      async (error: unknown) => {
        // It may have expired or been terminated in AWS already.
        if (!(await terminated().catch(() => undefined))) throw error
      },
    )
    await record({ id, event: "termination-requested" })
    await waitFor("MicroVM termination", 30_000, terminated)
  } catch {
    await record({ id, event: "termination-unconfirmed" }).catch(
      () => undefined,
    )
    throw new MicrovmTerminationUnconfirmed(
      `Could not confirm termination of MicroVM ${id}. Check it in AWS.`,
    )
  }
}

type RecordedMicrovm = {
  attempt: RemoteAttempt & { vmId: string }
  attemptsDirectory: string
  saveAttempt: SaveAttempt
  awsBinary?: string
}

async function openRecorded({
  attempt,
  attemptsDirectory,
  saveAttempt,
  awsBinary = "aws",
}: RecordedMicrovm) {
  const recorder = await attemptRecorder(
    attemptsDirectory,
    { id: attempt.id, settings: attempt.settings },
    saveAttempt,
  )
  const call = (action: string, ...args: string[]) =>
    aws(awsBinary, attempt.settings, "lambda-microvms", action, ...args)
  const get = async () => {
    const vm = await call("get-microvm", "--microvm-identifier", attempt.vmId)
    return { vm, state: await recorder.observe(attempt.vmId, vm) }
  }
  return { call, get, recorder }
}

const hasEnded = (state: string) =>
  state === "TERMINATING" || state === "TERMINATED"

/** Terminate a recorded MicroVM and wait until AWS confirms it. */
export async function terminateRecordedMicrovm(microvm: RecordedMicrovm) {
  const { call, recorder } = await openRecorded(microvm)
  await terminateMicrovm(microvm.attempt.vmId, call, recorder)
}

/** Suspend a recorded MicroVM, unless AWS has suspended or ended it already. */
export async function suspendRecordedMicrovm(microvm: RecordedMicrovm) {
  const id = microvm.attempt.vmId
  const { call, get, recorder } = await openRecorded(microvm)
  let requested = false
  await waitFor("MicroVM suspension", 60_000, async () => {
    const { state } = await get()
    // Not at TERMINATING: only TERMINATED tells when it ended.
    if (state === "SUSPENDED" || state === "TERMINATED") return true
    if (state === "RUNNING" && !requested) {
      await call("suspend-microvm", "--microvm-identifier", id)
      requested = true
      await recorder.record({ id, event: "suspension-requested" })
    }
    return undefined
  })
}

type Network = {
  fetch: (url: string, init: RequestInit) => Promise<Response>
  connect: typeof connect
}
/** Delivers the operator's GitHub login to one MicroVM's checkout service. */
type SendCredential = (request: {
  url: string
  headers: Record<string, string>
  signal?: AbortSignal
}) => Promise<void>
type OpenCodeApi = {
  baseUrl: string
  headers: Readonly<Record<string, string>>
}

const machineClient = (openCode: OpenCodeApi) => {
  const api = `${openCode.baseUrl}${machineApi}`
  const fetchLocal = (init: RequestInit = {}) =>
    fetch(api, {
      ...init,
      headers: { ...openCode.headers, ...init.headers },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {
      throw new Error("Could not contact the OpenCode Machine API.")
    })
  const listMachines = async () => {
    const response = await fetchLocal()
    if (!response.ok)
      throw new Error(
        'OpenCode has no Machine support. Add "experimental": { "machines": true } to your OpenCode configuration.',
      )
    const { data } = object(await response.json().catch(() => null))
    if (!Array.isArray(data))
      throw new Error("Unexpected OpenCode Machine API response.")
    return data.map(object)
  }
  return { api, fetchLocal, listMachines }
}

/** Authenticated access to a running MicroVM's checkout service. */
async function openIngress(
  id: string,
  vm: Fields,
  region: string,
  call: (action: string, ...args: string[]) => Promise<Fields>,
  network: Network,
) {
  if (typeof vm.endpoint !== "string")
    throw new Error("AWS did not return a MicroVM endpoint.")
  const endpoint = new URL(
    vm.endpoint.startsWith("https://") ? vm.endpoint : `https://${vm.endpoint}`,
  )
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.port ||
    // AWS names the host with an ID of its own, not the MicroVM's.
    !new RegExp(`^[a-z0-9-]+\\.lambda-microvm\\.${region}\\.on\\.aws$`).test(
      endpoint.hostname,
    )
  )
    throw new Error("AWS did not return a trusted HTTPS MicroVM endpoint.")
  const auth = await call(
    "create-microvm-auth-token",
    "--microvm-identifier",
    id,
    "--expiration-in-minutes",
    // Covers checkout readiness, bootstrap and pairing.
    "20",
    "--allowed-ports",
    `[{"port":${port}}]`,
  )
  const token = object(auth.authToken)["X-aws-proxy-auth"]
  if (typeof token !== "string" || !/^[a-z0-9_.-]+$/i.test(token))
    throw new Error("AWS did not return a valid MicroVM ingress token.")
  const headers = { "X-aws-proxy-auth": token, "X-aws-proxy-port": port }
  const checkoutUrl = new URL("/checkout", endpoint).href
  /** The checkout service's status, or undefined while it is not up. */
  const status = async () => {
    const response = await network
      .fetch(checkoutUrl, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      })
      .catch(() => {
        throw new Error("Could not reach the MicroVM checkout service.")
      })
    if (response.status === 403)
      throw new Error("AWS rejected MicroVM ingress authentication.")
    if (response.status === 502 || response.status === 503) return
    if (!response.ok)
      throw new Error(
        "MicroVM checkout service is unavailable. Deploy the current worker image.",
      )
    return await response.text()
  }
  const openMachine = () =>
    network.connect(
      new URL("/machine", endpoint).href.replace(/^https:/, "wss:"),
      [
        "lambda-microvms",
        `lambda-microvms.authentication.${token}`,
        `lambda-microvms.port.${port}`,
      ],
    )
  return { headers, checkoutUrl, status, openMachine }
}

const isOpen = (socket: WebSocket) => socket.readyState === WebSocket.OPEN

/**
 * Notice a peer that vanished without closing, for example while the laptop
 * slept or lost its network. Until then OpenCode reports its commands as
 * running. A path that never answered a ping is judged by its state alone.
 */
function watchPeer(socket: WebSocket, lost: () => void) {
  let answered = false
  socket.addEventListener("pong", () => {
    answered = true
  })
  const isAlive = (patience: number) =>
    new Promise<boolean>((resolve) => {
      if (!isOpen(socket)) return resolve(false)
      const timer = setTimeout(() => done(!answered), patience)
      const pong = () => done(true)
      const done = (alive: boolean) => {
        clearTimeout(timer)
        socket.removeEventListener("pong", pong)
        resolve(alive)
      }
      socket.addEventListener("pong", pong)
      // Bun's client has this; the DOM type does not.
      if ("ping" in socket && typeof socket.ping === "function") socket.ping()
    })
  const heartbeat = setInterval(() => {
    void isAlive(20_000).then((alive) => {
      if (!alive) lost()
    })
  }, 30_000)
  heartbeat.unref()
  socket.addEventListener("close", () => clearInterval(heartbeat))
  void isAlive(20_000)
  return () => isAlive(5_000)
}

/** The bridge between a MicroVM's worker and the OpenCode server. */
export type MachineConnection = {
  /** Whether both ends still answer. */
  readonly isAlive: () => Promise<boolean>
  /** Closing it also stops every command the worker is running. */
  readonly close: () => void
}

/**
 * Bridge a MicroVM's worker to OpenCode until its Machine is online. The
 * invitation pairs a new worker; an empty one reconnects a paired worker.
 */
async function connectMachine({
  name,
  invitation,
  openCode,
  openMachine,
  signal,
}: {
  name: string
  invitation: string
  openCode: OpenCodeApi
  openMachine: () => Promise<WebSocket>
  signal?: AbortSignal
}): Promise<MachineConnection> {
  const { api, listMachines } = machineClient(openCode)
  const sockets: WebSocket[] = []
  const close = () => {
    for (const socket of sockets) socket.close()
  }
  const statusType = async () =>
    object((await listMachines()).find((entry) => entry.id === name)?.status)
      .type
  try {
    const remote = await openMachine()
    sockets.push(remote)
    signal?.throwIfAborted()
    const local = await connect(`${api.replace(/^http:/, "ws:")}/link`)
    sockets.push(local)
    signal?.throwIfAborted()
    const bridge = (from: WebSocket, to: WebSocket) => {
      from.addEventListener("message", ({ data }) => {
        if (data instanceof ArrayBuffer && isOpen(to)) to.send(data)
        else from.close()
      })
      from.addEventListener("error", () => to.close())
      from.addEventListener("close", () => to.close())
    }
    bridge(remote, local)
    bridge(local, remote)
    remote.send(invitation)
    await waitFor("Authenticated Machine pairing", 15_000, async () => {
      signal?.throwIfAborted()
      if (!isOpen(remote) || !isOpen(local))
        throw new Error("Machine connection closed before pairing.")
      const type = await statusType()
      if (type === "incompatible")
        throw new Error(
          "The MicroVM Machine worker is incompatible with OpenCode.",
        )
      return type === "online" ? true : undefined
    })
    signal?.throwIfAborted()
    const answers = watchPeer(remote, close)
    return {
      close,
      isAlive: async () => isOpen(local) && (await answers()),
    }
  } catch (error) {
    close()
    throw error
  }
}

/**
 * Connect to the prepared checkout of a running MicroVM, which first gets the
 * operator's current GitHub login: the one it was launched with may have been
 * replaced since.
 */
export async function connectRecordedCheckout({
  attempt: { id: name, vmId: id, settings },
  vm,
  call,
  openCode,
  project,
  sendCredential,
  network = { fetch, connect },
  signal,
}: {
  attempt: RecordedMicrovm["attempt"]
  vm: Fields
  call: (action: string, ...args: string[]) => Promise<Fields>
  openCode: OpenCodeApi
  project: string
  sendCredential: SendCredential
  network?: Network
  signal?: AbortSignal
}) {
  const ingress = await openIngress(id, vm, settings.region, call, network)
  await waitFor("MicroVM checkout service", 30_000, async () => {
    signal?.throwIfAborted()
    const value = await ingress.status()
    if (value === undefined) return undefined
    if (value !== "ready")
      throw new Error("The MicroVM has no prepared checkout.")
    return true
  })
  await sendCredential({
    url: ingress.checkoutUrl,
    headers: { ...ingress.headers, "X-RFA-Project": project },
    signal,
  })
  return connectMachine({
    name,
    invitation: "",
    openCode,
    openMachine: ingress.openMachine,
    signal,
  })
}

/**
 * Connect to a recorded MicroVM again, resuming it when it is suspended. The
 * checkout, its files and the Machine identity stay as they were.
 */
export async function reconnectRemoteCheckout({
  connectCheckout = connectRecordedCheckout,
  openCode,
  project,
  sendCredential,
  signal,
  ...microvm
}: RecordedMicrovm & {
  openCode: OpenCodeApi
  project: string
  sendCredential: SendCredential
  signal?: AbortSignal
  connectCheckout?: typeof connectRecordedCheckout
}) {
  const id = microvm.attempt.vmId
  const { call, get, recorder } = await openRecorded(microvm)
  let requested = false
  const running = await waitFor("MicroVM resume", 60_000, async () => {
    signal?.throwIfAborted()
    const { vm, state } = await get()
    if (hasEnded(state)) throw new MicrovmEnded(`MicroVM ${id} has ended.`)
    if (state === "RUNNING") return vm
    if (state === "SUSPENDED" && !requested) {
      await call("resume-microvm", "--microvm-identifier", id)
      requested = true
      await recorder.record({ id, event: "resume-requested" })
    }
    return undefined
  })
  const connection = await connectCheckout({
    attempt: microvm.attempt,
    vm: running,
    call,
    openCode,
    project,
    sendCredential,
    signal,
  })
  await recorder.record({ id, event: "checkout-reconnected" })
  return connection
}

export async function launchRemoteCheckout({
  settings,
  project,
  branch,
  replaces,
  openCode,
  attemptsDirectory,
  saveAttempt,
  sendCredential,
  network = { fetch, connect },
  awsBinary = "aws",
  signal,
}: {
  awsBinary?: string
  signal?: AbortSignal
  network?: Network
  settings: RemoteExecution
  project: string
  branch: string
  /**
   * The outdated MicroVM that this one takes over from. It is only read here:
   * the caller ends it once the replacement works.
   */
  replaces?: { vmId: string; settings: RemoteExecution }
  openCode: OpenCodeApi
  attemptsDirectory: string
  saveAttempt?: SaveAttempt
  sendCredential: SendCredential
}) {
  if (
    !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(project) ||
    !/^rfa\/[a-z0-9/-]+$/i.test(branch)
  )
    throw new Error(
      "A valid configured GitHub repository and implementation branch are required.",
    )
  signal?.throwIfAborted()
  const name = `rfa-${crypto.randomUUID()}`
  let id: string | undefined
  let connection: MachineConnection | undefined
  const { fetchLocal, listMachines } = machineClient(openCode)
  await listMachines()

  const imageName = `ready-for-agent-${settings.architecture.toLowerCase().replace("_", "-")}-${settings.memoryMiB}`
  const call = (action: string, ...args: string[]) =>
    aws(awsBinary, settings, "lambda-microvms", action, ...args)
  const prefix = `arn:aws:lambda:${settings.region}:`
  const { Account } = await aws(
    awsBinary,
    settings,
    "sts",
    "get-caller-identity",
  )
  // AWS only finds an image by its ARN, not by its name.
  const imageArn = `${prefix}${Account}:microvm-image:${imageName}`
  const image = await call("get-microvm-image", "--image-identifier", imageArn)
  const version = image.latestActiveImageVersion
  if (
    image.imageArn !== imageArn ||
    typeof version !== "string" ||
    !/^\d+(?:\.\d+)*$/.test(version)
  )
    throw new Error(
      "Provision the configured Ready for Agent MicroVM image first.",
    )
  const imageArgs = ["--image-identifier", imageArn, "--image-version", version]
  const details = await call("get-microvm-image-version", ...imageArgs)
  if (
    !Array.isArray(details.cpuConfigurations) ||
    !details.cpuConfigurations.some(
      (cpu: unknown) => object(cpu).architecture === settings.architecture,
    ) ||
    !Array.isArray(details.resources) ||
    !details.resources.some(
      (resource: unknown) =>
        object(resource).minimumMemoryInMiB === settings.memoryMiB,
    )
  )
    throw new Error(
      "The provisioned MicroVM image does not match the configured size and architecture.",
    )
  if (replaces) {
    const old = await aws(
      awsBinary,
      replaces.settings,
      "lambda-microvms",
      "get-microvm",
      "--microvm-identifier",
      replaces.vmId,
    )
    if (
      !hasEnded(String(old.state)) &&
      old.imageArn === imageArn &&
      old.imageVersion === version
    )
      throw new WorkerImageOutdated(
        `The active worker image is still version ${version}, which MicroVM ${replaces.vmId} already runs and which cannot receive your current GitHub login. ${DEPLOY_WORKER_IMAGE} MicroVM ${replaces.vmId} was kept. Replacing it discards files and commits that were not pushed.`,
      )
  }

  signal?.throwIfAborted()
  const attempt = { id: name, settings }
  const recorder = await attemptRecorder(
    attemptsDirectory,
    attempt,
    saveAttempt,
  )
  const { record, observe } = recorder
  await record({
    event: "launch-requested",
    clientToken: name,
    settings,
    imageArn,
    version,
  })

  // Save before launching, so a MicroVM never exists without a saved attempt.
  await saveAttempt?.(attempt)

  const get = () => call("get-microvm", "--microvm-identifier", id ?? "")
  let termination: Promise<void> | undefined
  const dispose = () => {
    connection?.close()
    if (!id) return Promise.resolve()
    termination ??= terminateMicrovm(id, call, recorder)
    return termination
  }
  const waitForStartup = <T>(
    label: string,
    budgetMs: number,
    read: () => Promise<T | undefined>,
  ) =>
    waitFor(label, budgetMs, async () => {
      signal?.throwIfAborted()
      const value = await read()
      signal?.throwIfAborted()
      return value
    })
  const run = async () => {
    const vm = await call(
      "run-microvm",
      ...imageArgs,
      "--client-token",
      name,
      "--maximum-duration-in-seconds",
      String(settings.lifetimeSeconds),
      "--ingress-network-connectors",
      `${prefix}aws:network-connector:aws-network-connector:HTTP_INGRESS`,
      "--egress-network-connectors",
      `${prefix}aws:network-connector:aws-network-connector:INTERNET_EGRESS`,
      "--logging",
      '{"disabled":{}}',
    )
    if (typeof vm.microvmId !== "string" || !/^[a-z0-9-]+$/i.test(vm.microvmId))
      throw new Error("AWS did not return a MicroVM identity.")
    return { vm, id: vm.microvmId }
  }
  try {
    signal?.throwIfAborted()
    // The first request may have reached AWS before the CLI lost its response.
    // Replay the same request once, even during shutdown, to recover its ID.
    const launch = await run().catch((error: unknown) => {
      if (error instanceof AwsRequestRejected) throw error
      // If reconciliation also fails, retain the ambiguous first outcome.
      return run().catch(() => {
        throw error
      })
    })
    id = launch.id
    await observe(launch.id, launch.vm)
    const running = await waitForStartup("MicroVM launch", 60_000, async () => {
      const current = await get()
      const state = await observe(launch.id, current)
      if (state === "PENDING") return
      if (state !== "RUNNING")
        throw new Error(`MicroVM launch stopped in state ${state}.`)
      return current
    })
    const { headers, checkoutUrl, status, openMachine } = await openIngress(
      id,
      running,
      settings.region,
      call,
      network,
    )
    await waitForStartup("MicroVM checkout service", 30_000, async () => {
      const value = await status()
      if (value === undefined) return
      if (value !== "unprepared")
        throw new Error("Expected a fresh, unprepared MicroVM.")
      return true
    })
    await sendCredential({
      url: checkoutUrl,
      signal,
      headers: {
        ...headers,
        "X-RFA-Project": project,
        "X-RFA-Branch": branch,
      },
    })
    await waitForStartup("MicroVM bootstrap", 600_000, async () => {
      const value = await status()
      if (value === "ready") return true
      if (value === undefined || value === "preparing") return
      throw new Error(
        setupFailures.get(value) ?? "Unexpected MicroVM bootstrap status.",
      )
    })
    // Every reconnection sends the login again. An image that cannot receive
    // it would strand the work at the first suspension, so refuse it now.
    await sendCredential({
      url: checkoutUrl,
      signal,
      headers: { ...headers, "X-RFA-Project": project },
    })

    const invitation = await fetchLocal({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        reach: [{ type: "url", url: workerAddress }],
      }),
    })
    const joinCode = object(
      object(await invitation.json().catch(() => null)).data,
    ).join
    if (!invitation.ok || typeof joinCode !== "string")
      throw new Error("OpenCode rejected the Machine invitation request.")
    connection = await connectMachine({
      name,
      invitation: joinCode,
      openCode,
      openMachine,
      signal,
    })
    await record({ id, event: "checkout-ready" })
    signal?.throwIfAborted()
    return { id, directory: `${name}:~/repo`, connection, dispose }
  } catch (error) {
    const cause =
      error instanceof Error ? error.message : "Remote checkout failed."
    await record({ id, event: "checkout-failed" }).catch(() => undefined)
    await dispose().catch(() => {
      throw new MicrovmTerminationUnconfirmed(
        `${cause} Could not confirm termination of MicroVM ${id}. Check it in AWS.`,
      )
    })
    if (!id) {
      if (
        error instanceof AwsRequestRejected ||
        (signal?.aborted && error === signal.reason)
      )
        throw error
      await record({ event: "launch-unconfirmed", clientToken: name }).catch(
        () => undefined,
      )
      throw new MicrovmTerminationUnconfirmed(
        `${cause} AWS did not confirm a VM identity for attempt ${name}; a VM may still be running until its configured expiry.`,
      )
    }
    const message = `${cause} MicroVM ${id} was terminated.`
    throw error instanceof WorkerImageOutdated
      ? new WorkerImageOutdated(message)
      : new Error(message)
  }
}

/** Own checkouts while they start. Shutdown ends those; ready ones survive. */
export function makeRemoteCheckoutScope() {
  const stop = new AbortController()
  const starting = new Set<ReturnType<typeof launchRemoteCheckout>>()
  return {
    launch(input: Parameters<typeof launchRemoteCheckout>[0]) {
      stop.signal.throwIfAborted()
      const attempt = launchRemoteCheckout({
        ...input,
        signal: input.signal
          ? AbortSignal.any([stop.signal, input.signal])
          : stop.signal,
      })
      starting.add(attempt)
      return attempt.finally(() => starting.delete(attempt))
    },
    async dispose() {
      stop.abort(new Error("The Harness stopped during MicroVM startup."))
      // Startup handles its own cleanup; surface any failure to confirm it.
      for (const outcome of await Promise.allSettled(starting))
        if (
          outcome.status === "rejected" &&
          outcome.reason instanceof MicrovmTerminationUnconfirmed
        )
          throw outcome.reason
    },
  }
}
