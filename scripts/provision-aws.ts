import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { workerArchive } from "./microvm/archive"
import { awsCli, rows, text } from "./microvm/aws"

const memorySizes = [512, 1024, 2048, 4096, 8192]
const usage = `bun scripts/provision-aws.ts --profile NAME --account 123456789012 [--region ap-southeast-2]
  [--architecture ARM_64|X86_64] [--memory-mib ${memorySizes.join("|")}]
bun scripts/provision-aws.ts --verify-local [--architecture ARM_64|X86_64]`

const supportStack = "ready-for-agent-microvm-build"
const owner = "ready-for-agent-microvm"
type Aws = ReturnType<typeof awsCli>

function ownershipTag(tag: Record<string, unknown>) {
  return tag.Key === "ManagedBy" && tag.Value === owner
}

// Before the first change set executes, only the change set may have tags.
// Deploying a new change set invalidates the others, so verify all of them.
function ownsPendingChanges(aws: Aws, name: string, stackId: string) {
  const list = aws("cloudformation", "list-change-sets", "--stack-name", name)
  const changes = rows(list.Summaries ?? [])
  return (
    changes.length > 0 &&
    changes.every(({ ChangeSetId }) => {
      const change = aws(
        "cloudformation",
        "describe-change-set",
        "--stack-name",
        name,
        "--change-set-name",
        text(ChangeSetId, "change set ARN"),
      )
      return (
        change.StackId === stackId && rows(change.Tags ?? []).some(ownershipTag)
      )
    })
  )
}

function deploy(aws: Aws, name: string, template: string, ...args: string[]) {
  const describe = () =>
    aws("cloudformation", "describe-stacks", "--stack-name", name)
  const existing = describe()
  if (!existing.missing) {
    const stack = rows(existing.Stacks)[0]
    const tags = rows(stack?.Tags ?? [])
    if (stack?.StackStatus === "REVIEW_IN_PROGRESS" && !tags.length) {
      if (!ownsPendingChanges(aws, name, text(stack.StackId, "stack ID")))
        throw new Error(
          `Cannot verify ownership of ${name} (REVIEW_IN_PROGRESS). Inspect its change sets before cleanup.`,
        )
    } else if (!tags.some(ownershipTag)) {
      throw new Error(`Refusing to change an unrecognized stack: ${name}.`)
    } else if (stack.StackStatus === "ROLLBACK_COMPLETE") {
      throw new Error(
        `Initial creation of ${name} failed (ROLLBACK_COMPLETE). Delete this failed stack and wait for deletion before retrying.`,
      )
    } else if (stack.StackStatus === "UPDATE_ROLLBACK_FAILED") {
      throw new Error(
        `${name} is in UPDATE_ROLLBACK_FAILED. Correct the failure reported in stack events, then run aws cloudformation continue-update-rollback for this stack. Wait for UPDATE_ROLLBACK_COMPLETE before retrying.`,
      )
    }
  }

  aws(
    "cloudformation",
    "deploy",
    "--stack-name",
    name,
    "--template-file",
    join(import.meta.dir, "microvm", template),
    "--no-fail-on-empty-changeset",
    "--tags",
    `ManagedBy=${owner}`,
    ...args,
  )
  const stack = rows(describe().Stacks)[0]
  const outputs = rows(stack?.Outputs ?? [])
  return {
    id: text(stack?.StackId, `${name} stack ID`),
    output: (key: string) =>
      text(
        outputs.find((o) => o.OutputKey === key)?.OutputValue,
        `${name} output ${key}`,
      ),
  }
}

function managedVersion(aws: Aws, base: string, architecture: string) {
  const result = aws(
    "lambda-microvms",
    "list-managed-microvm-image-versions",
    "--image-identifier",
    base,
  )
  const available = rows(result.items).filter(
    (v) =>
      v.status === "AVAILABLE" &&
      rows(v.supportedCpuConfigurations ?? []).some(
        (c) => c.architecture === architecture,
      ),
  )
  available.sort((a, b) => Number(b.imageVersion) - Number(a.imageVersion))
  if (!available.length)
    throw new Error(
      `No available ${architecture} base image in ${base}. Check region and architecture.`,
    )
  return text(available[0].imageVersion, "managed imageVersion")
}

async function setup(
  aws: Aws,
  account: string,
  region: string,
  architecture: string,
  memoryMiB: number,
  dir: string,
  progress: (step: string) => void,
) {
  progress(`Deploying support stack ${supportStack}`)
  const support = deploy(
    aws,
    supportStack,
    "build.yaml",
    "--capabilities",
    "CAPABILITY_IAM",
  )
  const bucket = support.output("Bucket")
  const buildRoleArn = support.output("BuildRoleArn")
  const logGroup = support.output("LogGroup")
  const baseImageArn = `arn:aws:lambda:${region}:aws:microvm-image:al2023-1`
  progress(`Selecting a base image for ${architecture}`)
  const baseImageVersion = managedVersion(aws, baseImageArn, architecture)

  progress("Packaging the Machine worker")
  const zip = await (await workerArchive()).bytes()
  const key = `worker/${Bun.SHA256.hash(zip, "hex")}.zip`
  const artifact = `s3://${bucket}/${key}`
  const file = join(dir, "worker.zip")
  await Bun.write(file, zip)
  progress(`Uploading worker package to ${artifact}`)
  aws(
    "s3api",
    "put-object",
    "--bucket",
    bucket,
    "--expected-bucket-owner",
    account,
    "--key",
    key,
    "--body",
    file,
  )

  const imageStack = `ready-for-agent-${architecture.toLowerCase().replace("_", "-")}-${memoryMiB}`
  progress(`Deploying image stack ${imageStack}; build logs ${logGroup}`)
  const image = deploy(
    aws,
    imageStack,
    "image.yaml",
    "--parameter-overrides",
    `Architecture=${architecture}`,
    `MemoryMiB=${memoryMiB}`,
    `BaseImageArn=${baseImageArn}`,
    `BaseImageVersion=${baseImageVersion}`,
    `BuildRoleArn=${buildRoleArn}`,
    `ArtifactUri=${artifact}`,
    `LogGroup=${logGroup}`,
  )
  return {
    imageArn: image.output("ImageArn"),
    imageVersion: image.output("ImageVersion"),
    architecture,
    memoryMiB,
    baseImageArn,
    baseImageVersion,
    stackId: support.id,
    imageStackId: image.id,
    bucket,
    buildRoleArn,
    logGroup,
    artifact,
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      account: { type: "string" },
      profile: { type: "string" },
      region: { type: "string", default: "ap-southeast-2" },
      architecture: { type: "string", default: "ARM_64" },
      "memory-mib": { type: "string", default: "4096" },
      "verify-local": { type: "boolean" },
      help: { type: "boolean" },
    },
  })
  if (values.help) return process.stdout.write(`${usage}\n`)
  const { account, profile, region, architecture } = values
  const memoryMiB = Number(values["memory-mib"])
  if (!["ARM_64", "X86_64"].includes(architecture)) throw new Error(usage)
  if (!memorySizes.includes(memoryMiB))
    throw new Error(`--memory-mib must be one of ${memorySizes.join(", ")}.`)
  const dir = mkdtempSync(join(tmpdir(), "rfa-worker-"))
  try {
    if (values["verify-local"]) {
      await (await workerArchive()).extract(dir)
      const platform = architecture === "ARM_64" ? "linux/arm64" : "linux/amd64"
      const build = spawnSync(
        "docker",
        ["build", "--platform", platform, "--progress=plain", dir],
        { stdio: "inherit" },
      )
      if (build.status !== 0)
        throw new Error(`Check Docker and support for ${platform}.`)
      return
    }
    if (
      !profile?.trim() ||
      /\p{Cc}/u.test(profile) ||
      !account ||
      !/^\d{12}$/.test(account) ||
      !/^[a-z]{2}-[a-z]+-\d+$/.test(region)
    )
      throw new Error(usage)
    process.stderr.write(
      `AWS profile ${profile}; target account ${account}, region ${region}\n`,
    )
    const aws = awsCli(profile, region)
    const actual = text(aws("sts", "get-caller-identity").Account, "Account")
    if (actual !== account)
      throw new Error(`Profile belongs to account ${actual}; no changes made.`)
    let currentStep = "AWS setup"
    const progress = (step: string) => {
      currentStep = step
      process.stderr.write(`${step}\n`)
    }
    const result = await setup(
      aws,
      account,
      region,
      architecture,
      memoryMiB,
      dir,
      progress,
    ).catch((error: unknown) => {
      process.stderr.write(
        `Failed step: ${currentStep}\nSee docs/aws-microvm.md for permissions, retries and cleanup.\n`,
      )
      throw error
    })
    process.stdout.write(
      `${JSON.stringify({ account, region, profile, ...result }, null, 2)}\n`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Setup failed"}\n`,
    )
    process.exitCode = 1
  }
}
