import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { RemoteExecution } from "@ready-for-agent/db-service"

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

async function aws(
  binary: string,
  settings: RemoteExecution,
  action: string,
  ...args: string[]
) {
  try {
    const cli = Bun.spawn(
      [
        binary,
        "lambda-microvms",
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

async function waitFor<T>(
  label: string,
  deadline: number,
  read: () => Promise<T | undefined>,
) {
  do {
    const result = await read()
    if (result !== undefined) return result
    await Bun.sleep(250)
  } while (Date.now() < deadline)
  throw new Error(`${label} timed out.`)
}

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
    "GitHub rejected the repository token. Check its expiry and Contents access.",
  ],
  [
    "clone",
    "Git clone failed. Check repository access and MicroVM internet egress.",
  ],
  [
    "branch",
    "Could not create the implementation branch from the GitHub default branch.",
  ],
  [
    "mise-config",
    "The GitHub default branch must contain a root mise.toml declaring a bootstrap task.",
  ],
  ["mise-install", "mise install failed on the MicroVM."],
  ["mise-bootstrap", "mise run bootstrap failed on the MicroVM."],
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
    await waitFor("MicroVM termination", Date.now() + 30_000, terminated)
  } catch {
    await record({ id, event: "termination-unconfirmed" }).catch(
      () => undefined,
    )
    throw new MicrovmTerminationUnconfirmed(
      `Could not confirm termination of MicroVM ${id}. Check it in AWS.`,
    )
  }
}

/** Terminate a recorded MicroVM that this process holds no connection to. */
export async function terminateRecordedMicrovm({
  attempt,
  attemptsDirectory,
  saveAttempt,
  awsBinary = "aws",
}: {
  attempt: RemoteAttempt & { vmId: string }
  attemptsDirectory: string
  saveAttempt: SaveAttempt
  awsBinary?: string
}) {
  await terminateMicrovm(
    attempt.vmId,
    (action, ...args) => aws(awsBinary, attempt.settings, action, ...args),
    await attemptRecorder(attemptsDirectory, attempt, saveAttempt),
  )
}

export async function launchRemoteCheckout({
  settings,
  project,
  branch,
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
  network?: {
    fetch: (url: string, init: RequestInit) => Promise<Response>
    connect: typeof connect
  }
  settings: RemoteExecution
  project: string
  branch: string
  openCode: { baseUrl: string; headers: Readonly<Record<string, string>> }
  attemptsDirectory: string
  saveAttempt?: SaveAttempt
  sendCredential: (request: {
    url: string
    headers: Record<string, string>
    signal?: AbortSignal
  }) => Promise<void>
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
  let local: WebSocket | undefined
  let remote: WebSocket | undefined
  const api = `${openCode.baseUrl}${machineApi}`
  const fetchLocal = (url: string, init: RequestInit = {}) =>
    fetch(url, {
      ...init,
      headers: { ...openCode.headers, ...init.headers },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {
      throw new Error("Could not contact the Harness OpenCode Machine API.")
    })
  const listMachines = async () => {
    const response = await fetchLocal(api)
    if (!response.ok)
      throw new Error("Enable Machine support on the Harness OpenCode server.")
    const { data } = object(await response.json().catch(() => null))
    if (!Array.isArray(data))
      throw new Error("Unexpected OpenCode Machine API response.")
    return data.map(object)
  }
  await listMachines()

  const imageName = `ready-for-agent-${settings.architecture.toLowerCase().replace("_", "-")}-${settings.memoryMiB}`
  const call = (action: string, ...args: string[]) =>
    aws(awsBinary, settings, action, ...args)
  const image = await call("get-microvm-image", "--image-identifier", imageName)
  const { imageArn, latestActiveImageVersion: version } = image
  const prefix = `arn:aws:lambda:${settings.region}:`
  if (
    typeof imageArn !== "string" ||
    !imageArn.startsWith(prefix) ||
    !/^\d{12}:microvm-image:/.test(imageArn.slice(prefix.length)) ||
    !imageArn.endsWith(`:microvm-image:${imageName}`) ||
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
    local?.close()
    remote?.close()
    if (!id) return Promise.resolve()
    termination ??= terminateMicrovm(id, call, recorder)
    return termination
  }
  const waitForStartup = <T>(
    label: string,
    deadline: number,
    read: () => Promise<T | undefined>,
  ) =>
    waitFor(label, deadline, async () => {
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
    const running = await waitForStartup(
      "MicroVM launch",
      Date.now() + 60_000,
      async () => {
        const current = await get()
        const state = await observe(launch.id, current)
        if (state === "PENDING") return
        if (state !== "RUNNING")
          throw new Error(`MicroVM launch stopped in state ${state}.`)
        return current
      },
    )
    if (typeof running.endpoint !== "string")
      throw new Error("AWS did not return a MicroVM endpoint.")
    const endpoint = new URL(
      running.endpoint.startsWith("https://")
        ? running.endpoint
        : `https://${running.endpoint}`,
    )
    if (
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.port ||
      endpoint.hostname !== `${id}.lambda-microvm.${settings.region}.on.aws`
    )
      throw new Error("AWS did not return a trusted HTTPS MicroVM endpoint.")
    const auth = await call(
      "create-microvm-auth-token",
      "--microvm-identifier",
      id,
      "--expiration-in-minutes",
      // Covers checkout readiness, Keymaxxer approval, bootstrap and pairing.
      "20",
      "--allowed-ports",
      `[{"port":${port}}]`,
    )
    const token = object(auth.authToken)["X-aws-proxy-auth"]
    if (typeof token !== "string" || !/^[a-z0-9_.-]+$/i.test(token))
      throw new Error("AWS did not return a valid MicroVM ingress token.")
    const headers = { "X-aws-proxy-auth": token, "X-aws-proxy-port": port }
    const checkoutUrl = new URL("/checkout", endpoint).href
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
    await waitForStartup(
      "MicroVM checkout service",
      Date.now() + 30_000,
      async () => {
        const value = await status()
        if (value === undefined) return
        if (value !== "unprepared")
          throw new Error("Expected a fresh, unprepared MicroVM.")
        return true
      },
    )
    await sendCredential({
      url: checkoutUrl,
      signal,
      headers: {
        ...headers,
        "X-RFA-Project": project,
        "X-RFA-Branch": branch,
      },
    })
    await waitForStartup(
      "MicroVM bootstrap",
      Date.now() + 600_000,
      async () => {
        const value = await status()
        if (value === "ready") return true
        if (value === undefined || value === "preparing") return
        throw new Error(
          setupFailures.get(value) ?? "Unexpected MicroVM bootstrap status.",
        )
      },
    )

    const invitation = await fetchLocal(api, {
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
    remote = await network.connect(
      new URL("/machine", endpoint).href.replace(/^https:/, "wss:"),
      [
        "lambda-microvms",
        `lambda-microvms.authentication.${token}`,
        `lambda-microvms.port.${port}`,
      ],
    )
    signal?.throwIfAborted()
    local = await connect(`${api.replace(/^http:/, "ws:")}/link`)
    signal?.throwIfAborted()
    const bridge = (from: WebSocket, to: WebSocket) => {
      from.addEventListener("message", ({ data }) => {
        if (data instanceof ArrayBuffer && to.readyState === WebSocket.OPEN)
          to.send(data)
        else from.close()
      })
      from.addEventListener("error", () => to.close())
      from.addEventListener("close", () => to.close())
    }
    bridge(remote, local)
    bridge(local, remote)
    remote.send(joinCode)
    await waitForStartup(
      "Authenticated Machine pairing",
      Date.now() + 15_000,
      async () => {
        if (
          remote?.readyState !== WebSocket.OPEN ||
          local?.readyState !== WebSocket.OPEN
        )
          throw new Error("Machine connection closed before pairing.")
        const machine = (await listMachines()).find(
          (entry) => entry.id === name,
        )
        const type = object(machine?.status).type
        if (type === "incompatible")
          throw new Error(
            "The MicroVM Machine worker is incompatible with OpenCode.",
          )
        return type === "online" ? true : undefined
      },
    )
    await record({ id, event: "checkout-ready" })
    signal?.throwIfAborted()
    return { id, directory: `${name}:~/repo`, dispose }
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
    throw new Error(`${cause} MicroVM ${id} was terminated.`)
  }
}

/** Own both starting and ready checkouts until the Harness has finished cleanup. */
export function makeRemoteCheckoutScope() {
  const stop = new AbortController()
  const attempts = new Set<ReturnType<typeof launchRemoteCheckout>>()
  const release = async (attempt: ReturnType<typeof launchRemoteCheckout>) => {
    try {
      // Startup handles its own cleanup; surface any failure to confirm it.
      const checkout = await attempt.catch((error: unknown) => {
        if (error instanceof MicrovmTerminationUnconfirmed) throw error
        return undefined
      })
      await checkout?.dispose()
    } finally {
      attempts.delete(attempt)
    }
  }
  return {
    launch(input: Parameters<typeof launchRemoteCheckout>[0]) {
      stop.signal.throwIfAborted()
      const attempt = launchRemoteCheckout({
        ...input,
        signal: input.signal
          ? AbortSignal.any([stop.signal, input.signal])
          : stop.signal,
      })
      attempts.add(attempt)
      return attempt.then(
        (checkout) => ({ ...checkout, dispose: () => release(attempt) }),
        (error: unknown) => {
          attempts.delete(attempt)
          throw error
        },
      )
    },
    async dispose() {
      stop.abort(new Error("The Harness stopped during MicroVM startup."))
      const outcomes = await Promise.allSettled([...attempts].map(release))
      const failure = outcomes.find((outcome) => outcome.status === "rejected")
      if (failure) throw failure.reason
    },
  }
}
