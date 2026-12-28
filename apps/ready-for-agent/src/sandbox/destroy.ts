import {
  type Aws,
  AwsFailure,
  rows,
  text,
} from "../../../../scripts/microvm/aws.ts"
import {
  ownedStack,
  ownershipTag,
  supportStack,
} from "../../../../scripts/microvm/provision.ts"
import { SandboxFailure, type SandboxTarget, imageArn } from "./target.ts"

type Resource = { readonly type: string; readonly id: string }
type StackReport = {
  readonly stack: string
  readonly resources: readonly Resource[]
}
type Retained = StackReport & { readonly reason: string }

const cleanupCommand = "ready-for-agent sandbox destroy --build-resources"

const refuse = (message: string) =>
  new SandboxFailure("SANDBOX_DESTROY_REFUSED", `${message} No changes made.`)
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

function ownedStackWithResources(aws: Aws, name: string) {
  const stack = ownedStack(aws, name)
  if (!stack) return
  if (stack.busy)
    throw new Error(
      `CloudFormation is still working on ${name} (${stack.status}).`,
    )
  const listed = aws(
    "cloudformation",
    "list-stack-resources",
    "--stack-name",
    stack.id,
  )
  const resources = rows(listed.StackResourceSummaries ?? [])
    // Without a physical ID there is nothing in AWS to delete.
    .filter(
      (r) => r.PhysicalResourceId && r.ResourceStatus !== "DELETE_COMPLETE",
    )
    .map((r) => ({
      type: text(r.ResourceType, `${name} resource type`),
      id: text(r.PhysicalResourceId, `${name} resource ID`),
    }))
  return { id: stack.id, stack: name, resources }
}

/** The image stack, verified as ours and unused. Undefined when absent. */
function removableImage(aws: Aws, target: SandboxTarget) {
  let stack: ReturnType<typeof ownedStackWithResources>
  try {
    stack = ownedStackWithResources(aws, target.image)
  } catch (error) {
    throw error instanceof AwsFailure ? error : refuse(messageOf(error))
  }
  if (!stack) {
    const image = aws(
      "lambda-microvms",
      "get-microvm-image",
      "--image-identifier",
      imageArn(target),
    )
    if (!image.missing && image.state !== "DELETED")
      throw refuse(
        `Image ${target.image} exists without its CloudFormation stack, so its ownership cannot be verified. Inspect it in AWS.`,
      )
    return
  }
  const arn = imageArn(target)
  const images = stack.resources.filter(
    (r) => r.type === "AWS::Lambda::MicrovmImage",
  )
  // A failed creation may not have an ARN yet.
  if (images.some(({ id }) => id.startsWith("arn:") && id !== arn))
    throw refuse(`Stack ${target.image} holds an unexpected image.`)
  const listed = images.length
    ? aws("lambda-microvms", "list-microvms", "--image-identifier", arn)
    : { missing: true }
  const inUse = listed.missing
    ? []
    : rows(listed.items).filter((vm) => vm.state !== "TERMINATED")
  if (inUse.length)
    throw refuse(
      `Image ${target.image} is in use by ${inUse.map((vm) => `${vm.microvmId} (${vm.state})`).join(", ")}. Finish, Abandon or Reset their Work Items first.`,
    )
  return stack
}

type BuildResources = StackReport & {
  readonly id?: string
  readonly bucket?: string
  readonly packages: readonly string[]
  /** Why they must stay, or undefined when nothing else needs them. */
  readonly blocked?: string
}

/** What uses the build resources, apart from the image being removed. */
function otherUsers(aws: Aws, image: string, resources: readonly Resource[]) {
  const others = new Set<string>()
  const ours = /^ready-for-agent-(arm-64|x86-64)-\d+$/
  for (const stack of rows(aws("cloudformation", "describe-stacks").Stacks)) {
    const name = text(stack.StackName, "stack name")
    if (name === image || name === supportStack) continue
    if (
      ours.test(name) ||
      rows(stack.Tags ?? []).some(ownershipTag) ||
      rows(stack.Parameters ?? []).some(({ ParameterValue }) =>
        resources.some(({ id }) => String(ParameterValue).includes(id)),
      )
    )
      others.add(name)
  }
  const images = aws(
    "lambda-microvms",
    "list-microvm-images",
    "--name-filter",
    "ready-for-agent-",
  )
  for (const { name, state } of rows(images.items))
    if (name !== image && state !== "DELETED")
      others.add(text(name, "image name"))
  return [...others].sort()
}

/** The regional build resources, or undefined when absent. Never throws. */
function buildResources(
  aws: Aws,
  target: SandboxTarget,
): BuildResources | undefined {
  let found: BuildResources = {
    stack: supportStack,
    resources: [],
    packages: [],
  }
  try {
    const stack = ownedStackWithResources(aws, supportStack)
    if (!stack) return
    found = { ...found, ...stack }
    const others = otherUsers(aws, target.image, stack.resources)
    if (others.length)
      return {
        ...found,
        blocked: `Needed by ${others.join(", ")}. Remove those first, by starting the Harness with --experimental and selecting their architecture and memory in Harness Settings.`,
      }
    const bucket = stack.resources.find((r) => r.type === "AWS::S3::Bucket")?.id
    if (bucket === undefined) return found
    const objects = aws(
      "s3api",
      "list-objects-v2",
      "--bucket",
      bucket,
      "--expected-bucket-owner",
      target.account,
    )
    const packages = rows(objects.Contents ?? []).map(({ Key }) =>
      text(Key, "object key"),
    )
    if (!packages.every((key) => /^worker\/[0-9a-f]{64}\.zip$/.test(key)))
      return {
        ...found,
        blocked: `Bucket ${bucket} holds files that Ready for Agent did not upload. Move them first.`,
      }
    return { ...found, bucket, packages }
  } catch (error) {
    return {
      ...found,
      blocked: `Could not verify that nothing else needs them. ${messageOf(error)}`,
    }
  }
}

function deleteStack(aws: Aws, id: string) {
  aws("cloudformation", "delete-stack", "--stack-name", id)
  aws("cloudformation", "wait", "stack-delete-complete", "--stack-name", id)
}

function deleteBuildResources(
  aws: Aws,
  { id, bucket, packages }: BuildResources,
  account: string,
) {
  // Well below the API's limit of 1000, and the command line limit on Windows.
  const batch = 200
  for (let start = 0; bucket && start < packages.length; start += batch) {
    const Objects = packages.slice(start, start + batch).map((Key) => ({ Key }))
    const { Errors } = aws(
      "s3api",
      "delete-objects",
      "--bucket",
      bucket,
      "--expected-bucket-owner",
      account,
      "--delete",
      JSON.stringify({ Objects, Quiet: true }),
    )
    if (rows(Errors ?? []).length)
      throw new Error(`AWS did not delete every worker package in ${bucket}.`)
  }
  deleteStack(aws, text(id, `${supportStack} stack ID`))
}

const listResources = ({ stack, resources }: StackReport) =>
  [
    `  ${stack} (CloudFormation stack)`,
    ...resources.map(({ type, id }) => `    ${type} ${id}`),
  ].join("\n")

/**
 * Remove the selected image, and the build resources when asked and nothing
 * else needs them. Changes nothing before `confirm` resolves to true.
 */
export async function destroy(
  aws: Aws,
  target: SandboxTarget,
  options: {
    readonly buildResources: boolean
    readonly progress: (text: string) => void
    readonly confirm: (answer: string) => Promise<boolean>
  },
) {
  const { progress } = options
  const image = removableImage(aws, target)
  let build = buildResources(aws, target)
  const report = ({ stack, resources }: StackReport): StackReport => ({
    stack,
    resources,
  })
  const removed: StackReport[] = []
  const retained: Retained[] = []
  const retain = (reason: string) => {
    if (build) retained.push({ ...report(build), reason })
  }
  const removesBuild = options.buildResources && build && !build.blocked
  const result = (nextAction: string | null = null) => ({
    removed,
    retained,
    /** Requested cleanup that did not happen. */
    incomplete: options.buildResources && retained.length > 0,
    nextAction,
  })
  const optional = () =>
    build?.blocked ??
    `Kept for the next deploy. No other image needs them. To remove them: ${cleanupCommand}`

  if (!image && !removesBuild) {
    retain(optional())
    return result(
      `Nothing was removed: ${target.image} does not exist in ${target.region}.`,
    )
  }

  progress(
    [
      "This permanently removes:",
      ...(image ? [listResources(image)] : []),
      ...(removesBuild && build
        ? [
            listResources(build),
            `    ${build.packages.length} worker package(s) in the bucket, and all build logs`,
          ]
        : []),
      ...(build && !removesBuild
        ? [`This keeps:\n${listResources(build)}\n    ${optional()}`]
        : []),
    ].join("\n"),
  )
  if (!(await options.confirm(`${target.region}/${target.image}`)))
    throw new SandboxFailure(
      "SANDBOX_DESTROY_CANCELLED",
      "Not confirmed. No changes made.",
    )

  // The operator may have taken a while. Only delete what was shown.
  if (removableImage(aws, target)?.id !== image?.id)
    throw refuse(`${target.image} changed since it was shown. Retry.`)
  if (image) {
    progress(`Deleting ${image.stack}`)
    deleteStack(aws, image.id)
    removed.push(report(image))
  }
  if (!removesBuild) {
    retain(optional())
    return result()
  }

  const shown = build?.id
  build = buildResources(aws, target)
  if (!build) return result()
  if (build.blocked || build.id !== shown) {
    retain(build.blocked ?? "They changed since they were shown.")
    return result(`Then run: ${cleanupCommand}`)
  }
  try {
    progress(`Deleting ${build.stack}`)
    deleteBuildResources(aws, build, target.account)
    removed.push(report(build))
    return result()
  } catch (error) {
    retain(`Deletion did not finish. ${messageOf(error)}`)
    return result(`Fix the cause, then run: ${cleanupCommand}`)
  }
}
