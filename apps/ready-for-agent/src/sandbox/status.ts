import { type Aws, AwsFailure, rows } from "../../../../scripts/microvm/aws.ts"
import { type SandboxTarget, imageArn } from "./target.ts"

type ImageStatus = {
  readonly state: "ready" | "absent" | "building" | "failed" | "inaccessible"
  readonly imageArn: string | null
  readonly activeVersion: string | null
  /** Whether the active version runs the worker of this CLI release. */
  readonly workerMatchesCli: boolean | null
  readonly nextAction: string | null
}

const deploy = "ready-for-agent sandbox deploy"

/** Read the image with only the permissions the runtime policy grants. */
export function imageStatus(
  aws: Aws,
  target: SandboxTarget,
  workerKey: string,
): ImageStatus {
  const status = (
    state: ImageStatus["state"],
    nextAction: string | null,
    found: Partial<ImageStatus> = {},
  ): ImageStatus => ({
    state,
    imageArn: null,
    activeVersion: null,
    workerMatchesCli: null,
    ...found,
    nextAction,
  })
  const read = (action: string, ...args: string[]) =>
    aws(
      "lambda-microvms",
      action,
      "--image-identifier",
      imageArn(target),
      ...args,
    )
  try {
    const image = read("get-microvm-image")
    if (image.missing || image.state === "DELETED")
      return status("absent", `Create the image: ${deploy}`)
    const arn = typeof image.imageArn === "string" ? image.imageArn : null
    const activeVersion =
      typeof image.latestActiveImageVersion === "string"
        ? image.latestActiveImageVersion
        : null
    const found = { imageArn: arn, activeVersion }
    if (image.state === "DELETING")
      return status(
        "absent",
        `AWS is deleting the image. Once it is gone, create it again: ${deploy}`,
        found,
      )
    if (image.state === "CREATING" || image.state === "UPDATING")
      return status(
        "building",
        `Wait for the build, then check again.${activeVersion ? ` Version ${activeVersion} stays in use until then.` : ""}`,
        found,
      )
    if (
      (image.state !== "CREATED" && image.state !== "UPDATED") ||
      !activeVersion
    )
      return status(
        "failed",
        `Check the ${target.image} CloudFormation stack events and the /ready-for-agent/microvm-build logs in ${target.region}. Fix the cause, then run: ${deploy}`,
        found,
      )

    const version = read(
      "get-microvm-image-version",
      "--image-version",
      activeVersion,
    )
    // The Harness refuses to launch an image that differs from its settings.
    if (
      !rows(version.cpuConfigurations ?? []).some(
        (cpu) => cpu.architecture === target.architecture,
      ) ||
      !rows(version.resources ?? []).some(
        (resource) => resource.minimumMemoryInMiB === target.memoryMiB,
      )
    )
      return status(
        "failed",
        `The active version does not have the configured architecture and memory. Replace it: ${deploy}`,
        found,
      )
    const [artifact] = rows(version.codeArtifact ? [version.codeArtifact] : [])
    const workerMatchesCli = String(artifact?.uri).endsWith(`/${workerKey}`)
    return status(
      "ready",
      workerMatchesCli
        ? null
        : `The image runs the worker of another Ready for Agent version. Update it: ${deploy}`,
      { ...found, workerMatchesCli },
    )
  } catch (error) {
    if (!(error instanceof AwsFailure && error.denied)) throw error
    return status(
      "inaccessible",
      `Profile ${target.profile} may not read the image, so its state is unknown. Ask an administrator to allow lambda:GetMicrovmImage and lambda:GetMicrovmImageVersion on ${imageArn(target)}, or use --profile.`,
    )
  }
}
