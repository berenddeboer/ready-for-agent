import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "bun:test"

const supportName = "ready-for-agent-microvm-build"
const imageName = "ready-for-agent-arm-64-4096"
let dir: string
const read = (file: string) => readFileSync(join(dir, file), "utf8")
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rfa-aws-test-"))
  writeFileSync(join(dir, "calls"), "")
  const fake = join(import.meta.dir, "microvm/aws.fixture.ts")
  writeFileSync(
    join(dir, "aws"),
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o700 },
  )
  for (const file of [
    ".env",
    ".machine-key",
    ".machine-link",
    ".git-credentials",
  ])
    writeFileSync(join(dir, file), "TOKEN=synthetic-secret")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function run(env = {}, args: string[] = [], profile = "build admin") {
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dir, "provision-aws.ts"),
      `--profile=${profile}`,
      "--account",
      "123456789012",
      ...args,
    ],
    {
      cwd: dir,
      env: {
        PATH: dir,
        HOME: dir,
        TMPDIR: dir,
        GITHUB_TOKEN: "synthetic-secret",
        ...env,
      },
      encoding: "utf8",
      timeout: 15000,
    },
  )
  const log = read("calls")
  expect(log + result.stderr + result.stdout).not.toContain("synthetic-secret")
  const calls = log
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const argv: string[] = JSON.parse(line)
      expect(argv).toContain(`--profile=${profile}`)
      expect(argv[argv.indexOf("--region") + 1]).toBe("ap-southeast-2")
      return argv.join(" ")
    })
  return { ...result, calls: calls.join("\n") }
}

test("provisions once, reuses across time zones and updates on a new base", async () => {
  const first = run({ TZ: "UTC" })
  expect(first.status, first.stderr).toBe(0)
  const result = JSON.parse(first.stdout)
  expect(result).toMatchObject({
    account: "123456789012",
    region: "ap-southeast-2",
    profile: "build admin",
    architecture: "ARM_64",
    memoryMiB: 4096,
    baseImageVersion: "3",
    imageArn:
      "arn:aws:lambda:ap-southeast-2:123456789012:microvm-image:ready-for-agent-arm-64-4096",
    imageVersion: "1.0",
    stackId: expect.stringContaining(`:stack/${supportName}/`),
    imageStackId: expect.stringContaining(`:stack/${imageName}/`),
    bucket: "private-build",
    buildRoleArn: "arn:aws:iam::123456789012:role/build",
  })
  const zip = Bun.file(join(dir, "uploaded.zip"))
  expect(result.artifact).toBe(
    `s3://private-build/worker/${Bun.SHA256.hash(await zip.bytes(), "hex")}.zip`,
  )
  const archive = new Bun.Archive(zip)
  const files = await archive.files()
  expect([...files.keys()].sort()).toEqual([
    "Dockerfile",
    "checkout-server.js",
    "machine-worker.js",
    "photon_rs_bg.wasm",
  ])
  for (const file of files.values())
    expect(Buffer.from(await file.bytes()).includes("synthetic-secret")).toBe(
      false,
    )
  const home = join(dir, "clean")
  mkdirSync(home)
  await archive.extract(home)
  const worker = spawnSync(process.execPath, ["machine-worker.js"], {
    cwd: home,
    env: { HOME: home },
    input: "",
    encoding: "utf8",
  })
  expect(worker.status).toBe(1)
  expect(worker.stderr).toContain("error: Unpaired worker home.")
  const support = JSON.parse(read(`stack-${supportName}.inputs`))
  expect(support.template).toContain("Action: s3:GetObject")
  expect(support.template).not.toContain("lambda:RunMicrovm")
  expect(support.args).toContain("CAPABILITY_IAM")
  const image = JSON.parse(read(`stack-${imageName}.inputs`))
  expect(image.template).toContain("Type: AWS::Lambda::MicrovmImage")
  expect(image.template).toContain(
    "!GetAtt WorkerImage.LatestActiveImageVersion",
  )
  for (const hook of [
    "Ready",
    "Validate",
    "Run",
    "Resume",
    "Suspend",
    "Terminate",
  ])
    expect(image.template).toContain(`${hook}: DISABLED`)
  for (const parameter of [
    "Architecture=ARM_64",
    "MemoryMiB=4096",
    "BaseImageVersion=3",
    `BaseImageArn=${result.baseImageArn}`,
    `ArtifactUri=${result.artifact}`,
    `BuildRoleArn=${result.buildRoleArn}`,
    `LogGroup=${result.logGroup}`,
  ])
    expect(image.args).toContain(parameter)
  expect(first.calls).toContain("--expected-bucket-owner 123456789012")
  expect(read("changes")).toBe(`${supportName}\n${imageName}\n`)

  const repeat = run({ TZ: "Australia/Sydney" })
  expect(repeat.status, repeat.stderr).toBe(0)
  expect(repeat.stdout).toBe(first.stdout)
  expect(read("changes")).toBe(`${supportName}\n${imageName}\n`)

  const changed = run({ BASE: "4", VERSION: "7.0" })
  expect(changed.status, changed.stderr).toBe(0)
  expect(JSON.parse(changed.stdout)).toEqual({
    ...result,
    baseImageVersion: "4",
    imageVersion: "7.0",
  })
  expect(read("changes")).toBe(`${supportName}\n${imageName}\n${imageName}\n`)
}, 20000)

test("uses a separate image stack per architecture and memory size", () => {
  const first = run()
  expect(first.status, first.stderr).toBe(0)
  const other = run({}, ["--architecture", "X86_64", "--memory-mib", "8192"])
  expect(other.status, other.stderr).toBe(0)
  const result = JSON.parse(other.stdout)
  expect(result.stackId).toBe(JSON.parse(first.stdout).stackId)
  expect(result.imageStackId).toContain(":stack/ready-for-agent-x86-64-8192/")
  expect(read("changes")).toBe(
    `${supportName}\n${imageName}\nready-for-agent-x86-64-8192\n`,
  )
}, 15000)

test("passes a profile beginning with a hyphen as a single AWS option", () => {
  const result = run({}, [], "-build-admin")
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout).profile).toBe("-build-admin")
})

test.each(["not-a-number", "3072"])(
  "rejects --memory-mib %s with the supported sizes before calling AWS",
  (value) => {
    const result = run({}, ["--memory-mib", value])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(
      "--memory-mib must be one of 512, 1024, 2048, 4096, 8192",
    )
    expect(result.calls).toBe("")
  },
)

test("refuses the wrong account before provisioning", () => {
  const result = run({}, ["--account", "999999999999"])
  expect(result.status).toBe(1)
  expect(result.stderr).toContain("no changes")
  expect(result.stderr).not.toContain("Failed step:")
  expect(result.stderr).not.toContain("stack events")
  expect(result.calls).toContain("sts get-caller-identity")
  expect(result.calls.trim().split("\n")).toHaveLength(1)
})

test("reports an upload denial without deploying an image", () => {
  const result = run({ DENY: "put-object" })
  expect(result.status).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("put-object failed (AccessDeniedException)")
  expect(result.stderr).toContain("Failed step: Uploading worker package")
  expect(result.stderr).not.toContain("stack events")
  expect(result.stderr).toContain("administrative profile")
  expect(read("changes")).toBe(`${supportName}\n`)
})

test.each(["cloudformation:CreateChangeSet", "cloudformation:TagResource"])(
  "identifies denied %s before there are stack events",
  (permission) => {
    const denied = run({
      DENY: "deploy",
      DENIAL_MESSAGE: `User: synthetic-secret is not authorized to perform: ${permission} on resource: arn:aws:cloudformation:ap-southeast-2:123456789012:stack/example/id`,
    })
    expect(denied.status).toBe(1)
    expect(denied.stdout).toBe("")
    expect(denied.stderr).toContain("AccessDenied")
    expect(denied.stderr).toContain(
      `Failed step: Deploying support stack ${supportName}`,
    )
    expect(denied.stderr).toContain(permission)
    expect(denied.stderr).not.toContain("arn:aws:")
    expect(denied.calls).not.toContain("put-object")
  },
)

test("retries an untagged placeholder after change set execution was denied", () => {
  const denied = run({ DENY_EXECUTE: imageName })
  expect(denied.status).toBe(1)
  expect(denied.stdout).toBe("")
  expect(denied.stderr).toContain("AccessDenied")
  const retry = run()
  expect(retry.status, retry.stderr).toBe(0)
  expect(retry.calls).toContain("cloudformation describe-change-set")
  expect(retry.calls).not.toContain("cloudformation delete-stack")
  expect(read("changes")).toBe(`${supportName}\n${imageName}\n`)
}, 15000)

test("leaves a placeholder alone when its change set belongs to someone else", () => {
  const StackId = `arn:aws:cloudformation:ap-southeast-2:123456789012:stack/${supportName}/id`
  writeFileSync(
    join(dir, `stack-${supportName}`),
    JSON.stringify({ StackId, StackStatus: "REVIEW_IN_PROGRESS" }),
  )
  writeFileSync(
    join(dir, `change-set-${supportName}`),
    JSON.stringify({
      StackId,
      Tags: [{ Key: "ManagedBy", Value: "other" }],
    }),
  )
  const result = run()
  expect(result.status).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain("REVIEW_IN_PROGRESS")
  expect(result.calls).not.toContain("cloudformation deploy")
  expect(result.calls).not.toContain("cloudformation delete-stack")
})

test("a failed image create requires cleanup before a successful retry", () => {
  const failed = run({ FAIL_STACK: imageName })
  expect(failed.status).toBe(1)
  expect(failed.stdout).toBe("")
  expect(failed.stderr).toContain(
    `Failed step: Deploying image stack ${imageName}`,
  )
  expect(failed.stderr).toContain("stack events")
  expect(failed.stderr).toContain("/ready-for-agent/microvm-build")
  expect(failed.stderr).toContain("cleanup")
  const blocked = run()
  expect(blocked.status).toBe(1)
  expect(blocked.stdout).toBe("")
  expect(blocked.stderr).toContain("ROLLBACK_COMPLETE")
  expect(blocked.stderr).toContain(imageName)
  expect(blocked.calls.slice(failed.calls.length)).not.toContain(
    `deploy --stack-name ${imageName}`,
  )
  // The operator deletes the failed image stack and waits for deletion.
  rmSync(join(dir, `stack-${imageName}`))
  const retry = run()
  expect(retry.status, retry.stderr).toBe(0)
  expect(read("changes")).toBe(`${supportName}\n${imageName}\n`)
}, 15000)

test("requires the operator to finish a failed update rollback before retrying", () => {
  const initial = run()
  expect(initial.status, initial.stderr).toBe(0)
  const file = `stack-${imageName}`
  const stack = JSON.parse(read(file))
  const setStatus = (StackStatus: string) =>
    writeFileSync(join(dir, file), JSON.stringify({ ...stack, StackStatus }))
  setStatus("UPDATE_ROLLBACK_FAILED")
  const blocked = run({ BASE: "4" })
  expect(blocked.status).toBe(1)
  expect(blocked.stdout).toBe("")
  expect(blocked.stderr).toContain(imageName)
  expect(blocked.stderr).toContain("UPDATE_ROLLBACK_FAILED")
  expect(blocked.stderr).toContain("continue-update-rollback")
  expect(blocked.calls.slice(initial.calls.length)).not.toContain(
    `deploy --stack-name ${imageName}`,
  )
  expect(blocked.calls).not.toContain("continue-update-rollback")
  expect(blocked.calls).not.toContain("delete-stack")

  setStatus("UPDATE_ROLLBACK_COMPLETE")
  const retry = run({ BASE: "4" })
  expect(retry.status, retry.stderr).toBe(0)
  expect(JSON.parse(retry.stdout).imageStackId).toBe(stack.StackId)
  expect(read("changes")).toBe(`${supportName}\n${imageName}\n${imageName}\n`)
}, 15000)

test("points to change set validation events even before a build starts", () => {
  const failed = run({ FAIL_VALIDATION: supportName })
  expect(failed.status).toBe(1)
  expect(failed.stdout).toBe("")
  expect(failed.stderr).toContain(supportName)
  expect(failed.stderr).toContain("list-change-sets")
  expect(failed.stderr).toContain("describe-events --change-set-name")
  expect(failed.calls).not.toContain("put-object")
})

test("never reports success without the active version output", () => {
  const result = run({ OMIT_VERSION: "yes" })
  expect(result.status).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toContain(`${imageName} output ImageVersion`)
})
