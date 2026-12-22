import { spawnSync } from "node:child_process"

type Fields = Record<string, unknown>

function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an AWS object. Check your AWS CLI version.")
  return { ...value }
}

export function rows(value: unknown): Fields[] {
  if (!Array.isArray(value)) throw new Error("Expected an AWS list.")
  return value.map(object)
}

export function text(value: unknown, field: string) {
  if (typeof value !== "string" || !value)
    throw new Error(`AWS did not return ${field}.`)
  return value
}

function parse(raw: string) {
  try {
    return object(JSON.parse(raw))
  } catch {
    throw new Error(
      "Expected AWS CLI JSON. Check the CLI version and profile sign-in.",
    )
  }
}

// "deploy" wraps several API calls. Only surface known IAM actions from the message.
function deniedPermission(message: unknown) {
  return String(message).match(
    /\bcloudformation:(?:DescribeStacks|GetTemplateSummary|CreateChangeSet|DescribeChangeSet|ExecuteChangeSet|TagResource|UntagResource)\b/i,
  )?.[0]
}

// Do not forward raw CLI output: a credential helper can write secrets to stderr.
export function awsCli(profile: string, region: string) {
  return (service: string, action: string, ...args: string[]): Fields => {
    const { status, stdout, stderr, error } = spawnSync(
      "aws",
      [
        service,
        action,
        ...args,
        `--profile=${profile}`,
        "--region",
        region,
        "--no-cli-pager",
        "--no-cli-auto-prompt",
        "--output",
        "json",
        "--cli-error-format",
        "json",
      ],
      { encoding: "utf8" },
    )
    if (error)
      throw new Error("Install AWS CLI v2 with lambda-microvms support.")
    // cloudformation deploy writes human-readable progress even with --output json.
    if (status === 0)
      return action === "deploy" || !stdout.trim() ? {} : parse(stdout)

    const failure = stderr.trim().startsWith("{") ? parse(stderr) : {}
    const code = String(failure.Code ?? "")
    if (
      action === "describe-stacks" &&
      code === "ValidationError" &&
      String(failure.Message).includes("does not exist")
    )
      return { missing: true }

    const detail = /^[a-zA-Z0-9]+$/.test(code) ? ` (${code})` : ""
    const hint = /AccessDenied|Unauthorized/.test(code)
      ? `Check the administrative profile's permissions for ${deniedPermission(failure.Message) ?? "this action"}.`
      : action === "deploy"
        ? "Check the administrative profile's permissions. For validation failures, use cloudformation list-change-sets, then describe-events --change-set-name <change-set-arn>."
        : "Check AWS CLI v2, profile sign-in, region and the setup instructions."
    const events =
      action === "deploy"
        ? " If execution started, inspect the CloudFormation stack events."
        : ""
    throw new Error(
      `aws ${service} ${action} failed${detail}. ${hint}${events}`,
    )
  }
}
