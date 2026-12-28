import {
  type Aws,
  AwsFailure,
  awsCli,
} from "../../../../scripts/microvm/aws.ts"
import {
  accountOf,
  imageStackName,
  isRegion,
  memorySizes,
} from "../../../../scripts/microvm/provision.ts"

/** Saved Remote execution, without the lifetime: that applies at VM launch. */
export type SandboxSettings = {
  readonly profile: string
  readonly region: string
  readonly architecture: string
  readonly memoryMiB: number
}

export type SandboxTarget = SandboxSettings & {
  readonly account: string
  /** The runtime profile in Settings. `profile` may override it once. */
  readonly savedProfile: string
  readonly image: string
}

/** An expected failure with a stable CLI error code. */
export class SandboxFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const isProfile = (profile: string) =>
  profile.trim() !== "" && !/\p{Cc}/u.test(profile)

function verifiedAccount(aws: Aws, profile: string) {
  try {
    return accountOf(aws)
  } catch (error) {
    throw new SandboxFailure(
      "SANDBOX_IDENTITY_UNVERIFIED",
      `Could not verify the AWS account of profile ${profile}; no changes made. Sign in with that profile on this machine and retry. ${error instanceof Error ? error.message : ""}`.trim(),
    )
  }
}

/**
 * Turn the saved settings into a verified target. The operation's profile must
 * belong to the same account as the saved one, or the Harness could not use
 * the result.
 */
export function resolveTarget(
  settings: SandboxSettings | null,
  options: {
    readonly profile: string | undefined
    readonly account: string | undefined
  },
): { readonly aws: Aws; readonly target: SandboxTarget } {
  if (settings === null)
    throw new SandboxFailure(
      "SANDBOX_NOT_CONFIGURED",
      "Remote execution is not configured in this Harness; no changes made. Start the Harness with --experimental, enable Settings > Remote execution, choose an AWS profile, save and retry.",
    )
  const { profile: savedProfile, region, architecture, memoryMiB } = settings
  if (
    !isProfile(savedProfile) ||
    !isRegion(region) ||
    !["ARM_64", "X86_64"].includes(architecture) ||
    !memorySizes.includes(memoryMiB)
  )
    throw new SandboxFailure(
      "SANDBOX_NOT_CONFIGURED",
      "This CLI does not support the saved Remote execution settings; no changes made. Update ready-for-agent, or start the Harness with --experimental and save them again in Harness Settings.",
    )
  const profile = options.profile ?? savedProfile
  if (!isProfile(profile))
    throw new SandboxFailure(
      "SANDBOX_INVALID_OPTION",
      "--profile needs an AWS profile name.",
    )
  if (options.account !== undefined && !/^\d{12}$/.test(options.account))
    throw new SandboxFailure(
      "SANDBOX_INVALID_OPTION",
      "--account needs a 12-digit AWS account ID.",
    )

  const aws = awsCli(profile, region)
  const account = verifiedAccount(aws, profile)
  const savedAccount =
    profile === savedProfile
      ? account
      : verifiedAccount(awsCli(savedProfile, region), savedProfile)
  if (account !== savedAccount)
    throw new SandboxFailure(
      "SANDBOX_ACCOUNT_MISMATCH",
      `Profile ${profile} belongs to account ${account}, but the saved profile ${savedProfile} belongs to ${savedAccount}; no changes made. Use a profile for account ${savedAccount}, or start the Harness with --experimental and change the profile in Harness Settings.`,
    )
  if (options.account !== undefined && account !== options.account)
    throw new SandboxFailure(
      "SANDBOX_ACCOUNT_MISMATCH",
      `Profile ${profile} belongs to account ${account}, not ${options.account}; no changes made.`,
    )
  return {
    aws,
    target: {
      account,
      profile,
      savedProfile,
      region,
      architecture,
      memoryMiB,
      image: imageStackName(architecture, memoryMiB),
    },
  }
}

export const describeTarget = (target: SandboxTarget) =>
  [
    `AWS account ${target.account}, region ${target.region}`,
    `Profile ${target.profile}${target.profile === target.savedProfile ? "" : ` (this operation only; saved: ${target.savedProfile})`}`,
    `Image ${target.image}: ${target.architecture}, ${target.memoryMiB} MiB`,
  ].join("\n")

export const imageArn = (target: SandboxTarget) =>
  `arn:aws:lambda:${target.region}:${target.account}:microvm-image:${target.image}`

/** Stable code and message for anything a sandbox operation throws. */
export function sandboxError(error: unknown, fallbackCode: string) {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof SandboxFailure) return { code: error.code, message }
  if (error instanceof AwsFailure)
    return {
      code: error.denied ? "AWS_ACCESS_DENIED" : "AWS_REQUEST_FAILED",
      message,
    }
  return { code: fallbackCode, message }
}
