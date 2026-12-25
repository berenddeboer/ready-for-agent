import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { workerArchive } from "./microvm/archive"
import { awsCli } from "./microvm/aws"
import {
  accountOf,
  isRegion,
  memorySizes,
  setup,
  workerKey,
} from "./microvm/provision"

const usage = `bun scripts/provision-aws.ts --profile NAME --account 123456789012 [--region ap-southeast-2]
  [--architecture ARM_64|X86_64] [--memory-mib ${memorySizes.join("|")}]
bun scripts/provision-aws.ts --verify-local [--architecture ARM_64|X86_64]`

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
      !isRegion(region)
    )
      throw new Error(usage)
    process.stderr.write(
      `AWS profile ${profile}; target account ${account}, region ${region}\n`,
    )
    const aws = awsCli(profile, region)
    const actual = accountOf(aws)
    if (actual !== account)
      throw new Error(`Profile belongs to account ${actual}; no changes made.`)
    let currentStep = "AWS setup"
    const progress = (step: string) => {
      currentStep = step
      process.stderr.write(`${step}\n`)
    }
    const templates = join(import.meta.dir, "microvm")
    const result = await (async () => {
      progress("Packaging the Machine worker")
      const worker = join(dir, "worker.zip")
      await Bun.write(worker, await (await workerArchive()).bytes())
      return setup(
        aws,
        { account, region, architecture, memoryMiB },
        {
          supportTemplate: join(templates, "build.yaml"),
          imageTemplate: join(templates, "image.yaml"),
          worker,
          workerKey: workerKey(await Bun.file(worker).bytes()),
        },
        progress,
      )
    })().catch((error: unknown) => {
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
