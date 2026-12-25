/**
 * `sandbox` as installed: the compiled binary, run outside the checkout
 * against a mock Harness and a fake AWS CLI. Nothing here can reach AWS.
 */
import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  bunCompileTarget,
  selectPlatformPackage,
} from "../bin/select-platform.js"
import { platformCompileArgs } from "../scripts/platform-compile-args.ts"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test"

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workspaceRoot = resolve(appRoot, "../..")
const account = "123456789012"
const support = "ready-for-agent-microvm-build"
const saved = {
  profile: "rfa-operator",
  region: "us-east-1",
  architecture: "X86_64",
  memoryMiB: 8192,
}
const image = "ready-for-agent-x86-64-8192"
const confirmation = `us-east-1/${image}\n`

const root = mkdtempSync(join(tmpdir(), "rfa-sandbox-binary-"))
const binary = join(root, "ready-for-agent")
let dir: string
let remoteExecution: typeof saved | null
let harness: ReturnType<typeof Bun.serve>

beforeAll(() => {
  const host = selectPlatformPackage({
    platform: process.platform,
    arch: process.arch,
  })
  if (!host.ok) throw new Error(host.message)
  const preferred = bunCompileTarget(host.platformKey)
  // Not every Bun can download the baseline target. See compile-platform-binary.
  const compiled = [preferred, preferred.replace("-baseline", "")].some(
    (target) =>
      Bun.spawnSync(
        [
          process.execPath,
          ...platformCompileArgs({
            target,
            outfile: binary,
            entrypoint: join(appRoot, "src/main.ts"),
          }),
        ],
        { cwd: workspaceRoot, stdout: "ignore", stderr: "inherit" },
      ).exitCode === 0,
  )
  expect(compiled).toBe(true)
  harness = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ data: { config: { remoteExecution } } }),
  })
}, 180_000)
afterAll(() => {
  harness?.stop(true)
  rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  remoteExecution = saved
  dir = mkdtempSync(join(root, "run-"))
  mkdirSync(join(dir, "tmp"))
  writeFileSync(join(dir, "calls"), "")
  writeFileSync(
    join(dir, "aws"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(workspaceRoot, "scripts/microvm/aws.fixture.ts")}" "$@"\n`,
    { mode: 0o700 },
  )
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const read = (file: string) =>
  existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : ""
const write = (file: string, value: unknown) =>
  writeFileSync(join(dir, file), JSON.stringify(value))
const stackOf = (name: string) => JSON.parse(read(`stack-${name}`))

const writes =
  /^(deploy|put-object|delete-stack|delete-objects|create-|update-|run-|terminate-)/

/** Run `ready-for-agent sandbox ...`; `input` stays open unless it ends. */
async function sandbox(
  args: string[],
  { env = {}, input = "" }: { env?: object; input?: string } = {},
) {
  writeFileSync(join(dir, "calls"), "")
  const child = spawn(binary, ["sandbox", ...args], {
    cwd: dir,
    env: {
      PATH: dir,
      HOME: dir,
      TMPDIR: join(dir, "tmp"),
      AWS_SECRET_ACCESS_KEY: "synthetic-secret",
      READY_FOR_AGENT_GRAPHQL_URL: `http://127.0.0.1:${harness.port}/graphql`,
      NO_COLOR: "1",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  // With input, leave the pipe open as a terminal would.
  if (input) child.stdin.write(input)
  else child.stdin.end()
  const status = await new Promise((done) => child.on("close", done))
  const calls = read("calls")
    .split("\n")
    .filter(Boolean)
    .map((line): string[] => JSON.parse(line))
  expect(stdout + stderr + read("calls")).not.toContain("synthetic-secret")
  expect(calls.map(([, action]) => action)).not.toContain("run-microvm")
  expect(readdirSync(join(dir, "tmp"))).toEqual([])
  const result = stdout ? JSON.parse(stdout) : undefined
  const error = stdout
    ? undefined
    : JSON.parse(stderr.trim().split("\n").at(-1) ?? "").error
  return {
    status,
    stderr,
    result,
    error,
    calls,
    writes: calls.filter(([, action = ""]) => writes.test(action)),
  }
}

async function deployed(...args: string[]) {
  const run = await sandbox(["deploy", ...args])
  expect(run.status, run.stderr).toBe(0)
  return run
}

test("deploys the saved settings, once per change that affects the image", async () => {
  const first = await deployed()
  expect(first.result).toMatchObject({
    schemaVersion: 1,
    command: "sandbox",
    action: "deploy",
    target: { ...saved, savedProfile: saved.profile, account, image },
    imageArn: `arn:aws:lambda:us-east-1:${account}:microvm-image:${image}`,
    imageVersion: "1.0",
  })
  for (const call of first.calls) {
    expect(call).toContain("--profile=rfa-operator")
    expect(call[call.indexOf("--region") + 1]).toBe("us-east-1")
  }
  const shown = first.stderr.indexOf(`AWS account ${account}, region us-east-1`)
  expect(shown).toBeGreaterThanOrEqual(0)
  expect(shown).toBeLessThan(first.stderr.indexOf("Deploying support stack"))
  expect(first.stderr).toContain("X86_64, 8192 MiB")
  const files = await new Bun.Archive(
    Bun.file(join(dir, "uploaded.zip")),
  ).files()
  expect([...files.keys()].sort()).toEqual([
    "Dockerfile",
    "checkout-server.js",
    "machine-worker.js",
    "photon_rs_bg.wasm",
  ])
  const inputs = JSON.parse(read(`stack-${image}.inputs`))
  expect(inputs.args).toContain("Architecture=X86_64")
  expect(inputs.args).toContain("MemoryMiB=8192")
  expect(inputs.template).toContain("AWS::Lambda::MicrovmImage")

  const repeat = await deployed()
  expect(repeat.result).toEqual(first.result)
  expect(read("changes")).toBe(`${support}\n${image}\n`)

  remoteExecution = { ...saved, architecture: "ARM_64", memoryMiB: 2048 }
  expect((await sandbox(["status"])).result.state).toBe("absent")
  const changed = await deployed()
  expect(changed.result.stackId).toBe(first.result.stackId)
  expect(read("changes")).toBe(
    `${support}\n${image}\nready-for-agent-arm-64-2048\n`,
  )
}, 30_000)

test("deploys with another profile of the same account, for one run", async () => {
  const run = await deployed("--profile", "build-admin", "--account", account)
  expect(run.result.target).toMatchObject({
    profile: "build-admin",
    savedProfile: "rfa-operator",
  })
  expect(run.stderr).toContain("Profile build-admin (this operation only")
  for (const call of run.calls.filter(([service]) => service !== "sts"))
    expect(call).toContain("--profile=build-admin")
  const next = await sandbox(["status"])
  expect(next.result.target.profile).toBe("rfa-operator")
}, 20_000)

test.each([
  [
    "the profile belongs to another account",
    { "build-admin": "999999999999" },
    ["--profile", "build-admin"],
    "SANDBOX_ACCOUNT_MISMATCH",
  ],
  [
    "the saved profile cannot be verified",
    { "rfa-operator": "" },
    ["--profile", "build-admin"],
    "SANDBOX_IDENTITY_UNVERIFIED",
  ],
  [
    "--account names another account",
    {},
    ["--account", "999999999999"],
    "SANDBOX_ACCOUNT_MISMATCH",
  ],
])(
  "changes nothing when %s",
  async (_case, accounts, flags, code) => {
    write("accounts", accounts)
    for (const action of ["deploy", "destroy"]) {
      const run = await sandbox([action, ...flags], { input: confirmation })
      expect(run.status).toBe(1)
      expect(run.error.code).toBe(code)
      expect(run.error.message).toContain("no changes made")
      expect(run.calls.every(([service]) => service === "sts")).toBe(true)
    }
  },
  20_000,
)

test("does not call AWS without a Harness or saved settings", async () => {
  remoteExecution = null
  const unset = await sandbox(["deploy"])
  expect(unset.status).toBe(1)
  expect(unset.error.code).toBe("SANDBOX_NOT_CONFIGURED")
  expect(unset.error.message).toContain("Settings > Remote execution")
  const down = await sandbox(["deploy"], {
    env: { READY_FOR_AGENT_GRAPHQL_URL: "http://127.0.0.1:1/graphql" },
  })
  expect(down.status).toBe(1)
  expect(down.error.code).toBe("HARNESS_UNREACHABLE")
  expect([...unset.calls, ...down.calls]).toEqual([])
}, 20_000)

test("reports a denied deployment and its step", async () => {
  const run = await sandbox(["deploy"], { env: { DENY: "put-object" } })
  expect(run.status).toBe(1)
  expect(run.error.code).toBe("AWS_ACCESS_DENIED")
  expect(run.error.message).toContain("Failed step: Uploading worker package")
  expect(read("changes")).toBe(`${support}\n`)
}, 20_000)

test("status needs only the runtime permissions and tells states apart", async () => {
  const absent = await sandbox(["status"])
  expect(absent.status).toBe(0)
  expect(absent.result).toMatchObject({ state: "absent", imageArn: null })
  expect(absent.result.nextAction).toContain("sandbox deploy")

  await deployed()
  const check = async (env: object = {}) => {
    const run = await sandbox(["status"], { env })
    expect(run.writes).toEqual([])
    for (const [, action] of run.calls)
      expect([
        "get-caller-identity",
        "get-microvm-image",
        "get-microvm-image-version",
      ]).toContain(action)
    return run
  }
  expect((await check()).result).toMatchObject({
    state: "ready",
    activeVersion: "1.0",
    workerMatchesCli: true,
    nextAction: null,
  })
  for (const [IMAGE_STATE, state] of [
    ["UPDATING", "building"],
    ["CREATE_FAILED", "failed"],
    ["DELETING", "absent"],
  ])
    expect((await check({ IMAGE_STATE })).result.state).toBe(state)

  for (const DENY of ["get-microvm-image", "get-microvm-image-version"]) {
    const denied = await check({ DENY })
    expect(denied.status).toBe(1)
    expect(denied.result.state).toBe("inaccessible")
    expect(denied.result.nextAction).toContain("lambda:GetMicrovmImage")
  }

  const inputs = read(`stack-${image}.inputs`)
  writeFileSync(
    join(dir, `stack-${image}.inputs`),
    inputs.replace(/worker\/[0-9a-f]+/, "worker/0"),
  )
  const old = await check()
  expect(old.result).toMatchObject({ state: "ready", workerMatchesCli: false })
  expect(old.result.nextAction).toContain("sandbox deploy")
}, 30_000)

test.each([
  ["another answer", "yes\n"],
  ["no answer", ""],
])(
  "cancels deletion on %s",
  async (_case, input) => {
    await deployed()
    const run = await sandbox(["destroy", "--build-resources"], { input })
    expect(run.status).toBe(1)
    expect(run.error.code).toBe("SANDBOX_DESTROY_CANCELLED")
    expect(run.writes).toEqual([])
    expect(run.stderr).toContain(`AWS account ${account}, region us-east-1`)
    expect(run.stderr).toContain(`AWS::Lambda::MicrovmImage arn:aws:lambda:`)
    expect(run.stderr).toContain("AWS::S3::Bucket private-build")
  },
  20_000,
)

test("removes only the image by default, then the build resources on request", async () => {
  await deployed()
  const removed = await sandbox(["destroy"], { input: confirmation })
  expect(removed.status, removed.stderr).toBe(0)
  expect(removed.result.removed).toMatchObject([{ stack: image }])
  expect(removed.result.retained).toMatchObject([
    {
      stack: support,
      reason: expect.stringContaining("destroy --build-resources"),
    },
  ])
  expect(read("changes")).toEndWith(`deleted ${image}\n`)

  const again = await sandbox(["destroy"])
  expect(again.status).toBe(0)
  expect(again.result.nextAction).toContain("Nothing was removed")
  expect(again.writes).toEqual([])

  const rest = await sandbox(["destroy", "--build-resources"], {
    input: confirmation,
  })
  expect(rest.status, rest.stderr).toBe(0)
  expect(rest.result).toMatchObject({
    removed: [{ stack: support }],
    retained: [],
  })
  expect(read("objects")).toBe("")
  expect(read("changes")).toEndWith(`deleted ${support}\n`)
}, 30_000)

test("keeps build resources that another image or an unknown file needs", async () => {
  await deployed()
  remoteExecution = { ...saved, memoryMiB: 4096 }
  await deployed()
  const shared = await sandbox(["destroy", "--build-resources"], {
    input: "us-east-1/ready-for-agent-x86-64-4096\n",
  })
  expect(shared.status).toBe(1)
  expect(shared.result.removed).toMatchObject([
    { stack: "ready-for-agent-x86-64-4096" },
  ])
  expect(shared.result.retained[0].reason).toContain(`Needed by ${image}`)
  expect(shared.writes.map(([, action]) => action)).toEqual(["delete-stack"])

  remoteExecution = saved
  writeFileSync(join(dir, "objects"), "notes.txt\n")
  const foreign = await sandbox(["destroy", "--build-resources"], {
    input: confirmation,
  })
  expect(foreign.status).toBe(1)
  expect(foreign.result.removed).toMatchObject([{ stack: image }])
  expect(foreign.result.retained[0].reason).toContain("did not upload")
  expect(read("objects")).toBe("notes.txt\n")
}, 30_000)

test("keeps build resources while another image waits for its first build", async () => {
  await deployed()
  const pending = "ready-for-agent-arm-64-4096"
  write(`stack-${pending}`, {
    StackName: pending,
    StackStatus: "REVIEW_IN_PROGRESS",
  })
  const run = await sandbox(["destroy", "--build-resources"], {
    input: confirmation,
  })
  expect(run.result.retained[0].reason).toContain(`Needed by ${pending}`)
  expect(existsSync(join(dir, `stack-${support}`))).toBe(true)
}, 20_000)

test("refuses images in use, unverified or being changed", async () => {
  await deployed()
  const refused = async (reason: string, env: object = {}) => {
    const run = await sandbox(["destroy", "--build-resources"], {
      input: confirmation,
      env,
    })
    expect(run.status).toBe(1)
    expect(run.error.message).toContain(reason)
    expect(run.writes).toEqual([])
    return run.error.code
  }
  write("microvms", [
    { microvmId: "vm-1", state: "TERMINATED" },
    { microvmId: "vm-2", state: "SUSPENDED" },
  ])
  expect(await refused("vm-2 (SUSPENDED)")).toBe("SANDBOX_DESTROY_REFUSED")
  write("microvms", [{ microvmId: "vm-1", state: "TERMINATED" }])
  expect(await refused("list-microvms", { DENY: "list-microvms" })).toBe(
    "AWS_ACCESS_DENIED",
  )

  const stack = stackOf(image)
  write(`stack-${image}`, { ...stack, StackStatus: "UPDATE_IN_PROGRESS" })
  expect(await refused("still working")).toBe("SANDBOX_DESTROY_REFUSED")
  const busy = await sandbox(["deploy"])
  expect(busy.error.message).toContain("still working")
  write(`stack-${image}`, { ...stack, Tags: [] })
  expect(await refused("unrecognized stack")).toBe("SANDBOX_DESTROY_REFUSED")
}, 30_000)

test("reports what remains when cleanup stops halfway", async () => {
  await deployed()
  const run = await sandbox(["destroy", "--build-resources"], {
    input: confirmation,
    env: { FAIL_DELETE: support },
  })
  expect(run.status).toBe(1)
  expect(run.result.removed).toMatchObject([{ stack: image }])
  expect(run.result.retained[0].reason).toContain("Deletion did not finish")
  expect(run.result.nextAction).toContain("--build-resources")
}, 20_000)

test("clears a failed first deployment so that deploy can start over", async () => {
  const failed = await sandbox(["deploy"], { env: { FAIL_STACK: image } })
  expect(failed.status).toBe(1)
  const blocked = await sandbox(["deploy"])
  expect(blocked.error.message).toContain("ready-for-agent sandbox destroy")
  const cleared = await sandbox(["destroy"], { input: confirmation })
  expect(cleared.status, cleared.stderr).toBe(0)
  await deployed()
}, 30_000)
