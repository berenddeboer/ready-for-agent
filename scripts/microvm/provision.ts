import { type Aws, rows, text } from "./aws"

/** Memory baselines and regions as offered in the Harness Settings. */
export const memorySizes = [512, 1024, 2048, 4096, 8192]
export const isRegion = (region: string) => /^[a-z]{2}-[a-z]+-\d+$/.test(region)

export const supportStack = "ready-for-agent-microvm-build"
const owner = "ready-for-agent-microvm"

/** An image and its stack share this name. */
export const imageStackName = (architecture: string, memoryMiB: number) =>
  `ready-for-agent-${architecture.toLowerCase().replace("_", "-")}-${memoryMiB}`

export const workerKey = (zip: Uint8Array) =>
  `worker/${Bun.SHA256.hash(zip, "hex")}.zip`

export const accountOf = (aws: Aws) =>
  text(aws("sts", "get-caller-identity").Account, "Account")

export function ownershipTag(tag: Record<string, unknown>) {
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

/**
 * The named stack, or undefined when there is none. Throws when it exists but
 * is not verifiably ours.
 */
export function ownedStack(aws: Aws, name: string) {
  const existing = aws(
    "cloudformation",
    "describe-stacks",
    "--stack-name",
    name,
  )
  if (existing.missing) return
  const stack = rows(existing.Stacks)[0]
  const id = text(stack?.StackId, `${name} stack ID`)
  const status = String(stack?.StackStatus ?? "")
  const tags = rows(stack?.Tags ?? [])
  if (status === "REVIEW_IN_PROGRESS" && !tags.length) {
    if (!ownsPendingChanges(aws, name, id))
      throw new Error(
        `Cannot verify ownership of ${name} (REVIEW_IN_PROGRESS). Inspect its change sets before cleanup.`,
      )
  } else if (!tags.some(ownershipTag)) {
    throw new Error(`Refusing to change an unrecognized stack: ${name}.`)
  }
  return {
    id,
    status,
    /** CloudFormation is still working on it. A placeholder is not. */
    busy: status.endsWith("_IN_PROGRESS") && status !== "REVIEW_IN_PROGRESS",
    outputs: rows(stack?.Outputs ?? []),
  }
}

function deploy(aws: Aws, name: string, template: string, ...args: string[]) {
  const existing = ownedStack(aws, name)
  if (existing?.busy)
    throw new Error(
      `CloudFormation is still working on ${name} (${existing.status}). Wait for it to finish, then retry.`,
    )
  if (existing?.status === "UPDATE_ROLLBACK_FAILED")
    throw new Error(
      `${name} is in UPDATE_ROLLBACK_FAILED. Correct the failure reported in stack events, then run aws cloudformation continue-update-rollback for this stack. Wait for UPDATE_ROLLBACK_COMPLETE before retrying.`,
    )
  // Never fully created, or partly deleted: CloudFormation cannot update these.
  if (
    existing &&
    /^(CREATE_FAILED|ROLLBACK_COMPLETE|ROLLBACK_FAILED|DELETE_FAILED)$/.test(
      existing.status,
    )
  )
    throw new Error(
      `${name} cannot be updated (${existing.status}). Delete this failed stack with ready-for-agent sandbox destroy${name === supportStack ? " --build-resources" : ""}, or in CloudFormation, before retrying.`,
    )

  aws(
    "cloudformation",
    "deploy",
    "--stack-name",
    name,
    "--template-file",
    template,
    "--no-fail-on-empty-changeset",
    "--tags",
    `ManagedBy=${owner}`,
    ...args,
  )
  const stack = ownedStack(aws, name)
  return {
    id: text(stack?.id, `${name} stack ID`),
    output: (key: string) =>
      text(
        stack?.outputs.find((o) => o.OutputKey === key)?.OutputValue,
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
  return text(available[0]?.imageVersion, "managed imageVersion")
}

/** Create or update the build resources and one image. Launches nothing. */
export function setup(
  aws: Aws,
  target: {
    account: string
    region: string
    architecture: string
    memoryMiB: number
  },
  /** Paths of the templates and the worker ZIP, and where S3 stores the ZIP. */
  files: {
    supportTemplate: string
    imageTemplate: string
    worker: string
    workerKey: string
  },
  progress: (step: string) => void,
) {
  const { account, region, architecture, memoryMiB } = target
  progress(`Deploying support stack ${supportStack}`)
  const support = deploy(
    aws,
    supportStack,
    files.supportTemplate,
    "--capabilities",
    "CAPABILITY_IAM",
  )
  const bucket = support.output("Bucket")
  const buildRoleArn = support.output("BuildRoleArn")
  const logGroup = support.output("LogGroup")
  const baseImageArn = `arn:aws:lambda:${region}:aws:microvm-image:al2023-1`
  progress(`Selecting a base image for ${architecture}`)
  const baseImageVersion = managedVersion(aws, baseImageArn, architecture)

  const artifact = `s3://${bucket}/${files.workerKey}`
  progress(`Uploading worker package to ${artifact}`)
  aws(
    "s3api",
    "put-object",
    "--bucket",
    bucket,
    "--expected-bucket-owner",
    account,
    "--key",
    files.workerKey,
    "--body",
    files.worker,
  )

  const imageStack = imageStackName(architecture, memoryMiB)
  progress(`Deploying image stack ${imageStack}; build logs ${logGroup}`)
  const image = deploy(
    aws,
    imageStack,
    files.imageTemplate,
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
