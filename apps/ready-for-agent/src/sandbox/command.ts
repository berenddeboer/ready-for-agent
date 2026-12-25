import { writeSync } from "node:fs"
import { createInterface } from "node:readline"
import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { setup } from "../../../../scripts/microvm/provision.ts"
import {
  CLI_SCHEMA_VERSION,
  FiniteCommandFailed,
  encodeCompactJson,
} from "../cli-json.ts"
import { GraphqlApi } from "../services/graphql-api.ts"
import { destroy } from "./destroy.ts"
import { imageStatus } from "./status.ts"
import {
  SandboxFailure,
  describeTarget,
  resolveTarget,
  sandboxError,
} from "./target.ts"

const targetFlags = {
  profile: Flag.String("profile").pipe(
    Flag.withDescription(
      "AWS profile for this operation only. Must belong to the saved profile's account. Default: the profile saved in Harness Settings",
    ),
    Flag.optional,
  ),
  account: Flag.String("account").pipe(
    Flag.withDescription(
      "Stop unless the profile belongs to this 12-digit AWS account ID",
    ),
    Flag.optional,
  ),
}

type TargetFlags = {
  readonly profile: Option.Option<string>
  readonly account: Option.Option<string>
}

/** Written at once: the AWS CLI calls that follow block this process. */
const progress = (text: string) => {
  writeSync(2, `${text}\n`)
}

/** Only an exact answer confirms. End of input cancels. */
async function confirm(answer: string) {
  progress(`Type ${answer} to confirm:`)
  const input = createInterface({ input: process.stdin, terminal: false })
  try {
    for await (const line of input) return line.trim() === answer
    return false
  } finally {
    input.close()
  }
}

/** Resolve the target from the saved settings and print one JSON document. */
const sandboxWorkflow = Effect.fn("Cli.sandbox")(function* (
  action: "status" | "deploy" | "destroy",
  flags: TargetFlags,
  run: (
    resolved: ReturnType<typeof resolveTarget>,
  ) => Promise<{ readonly document: object; readonly exitCode?: number }>,
) {
  const failed = (error: { readonly code: string; readonly message: string }) =>
    new FiniteCommandFailed({
      command: "sandbox",
      code: error.code,
      message: error.message,
    })
  const graphqlApi = yield* GraphqlApi
  const settings = yield* graphqlApi.remoteExecution.pipe(
    Effect.mapError(failed),
  )
  const { target, document, exitCode } = yield* Effect.tryPromise({
    try: async () => {
      const resolved = resolveTarget(settings, {
        profile: Option.getOrUndefined(flags.profile),
        account: Option.getOrUndefined(flags.account),
      })
      return { target: resolved.target, ...(await run(resolved)) }
    },
    catch: (error) =>
      failed(sandboxError(error, `SANDBOX_${action.toUpperCase()}_FAILED`)),
  })
  yield* Console.log(
    encodeCompactJson({
      schemaVersion: CLI_SCHEMA_VERSION,
      command: "sandbox",
      action,
      target,
      ...document,
    }),
  )
  yield* Effect.sync(() => {
    process.exitCode = exitCode ?? 0
  })
})

// The release files are only generated for a build, so load them on use.
const release = () => import("./release.ts")

const statusCommand = Command.make("status", targetFlags, (flags) =>
  sandboxWorkflow("status", flags, async ({ aws, target }) => {
    const { releaseWorkerKey } = await release()
    const image = imageStatus(aws, target, await releaseWorkerKey())
    return { document: image, exitCode: image.state === "inaccessible" ? 1 : 0 }
  }),
).pipe(
  Command.withDescription(
    "Show whether the MicroVM image for the saved Remote execution settings is ready, absent, building, failed or inaccessible. Read-only",
  ),
)

const deployCommand = Command.make("deploy", targetFlags, (flags) =>
  sandboxWorkflow("deploy", flags, async ({ aws, target }) => {
    const { withReleaseFiles } = await release()
    progress(describeTarget(target))
    let currentStep = ""
    try {
      return {
        document: await withReleaseFiles((files) =>
          setup(aws, target, files, (step) => {
            currentStep = step
            progress(step)
          }),
        ),
      }
    } catch (error) {
      const { code, message } = sandboxError(error, "SANDBOX_DEPLOY_FAILED")
      throw new SandboxFailure(
        code,
        `${message}${currentStep && ` Failed step: ${currentStep}.`}`,
      )
    }
  }),
).pipe(
  Command.withDescription(
    "Create or update the AWS build resources and the MicroVM image for the saved Remote execution settings, and wait for the build. Never launches a MicroVM",
  ),
)

const destroyCommand = Command.make(
  "destroy",
  {
    ...targetFlags,
    buildResources: Flag.Boolean("build-resources").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Also remove the region's shared build resources, if no other image needs them",
      ),
    ),
  },
  ({ buildResources, ...flags }) =>
    sandboxWorkflow("destroy", flags, async ({ aws, target }) => {
      progress(describeTarget(target))
      const { incomplete, ...document } = await destroy(aws, target, {
        buildResources,
        progress,
        confirm,
      })
      return { document, exitCode: incomplete ? 1 : 0 }
    }),
).pipe(
  Command.withDescription(
    "Remove the MicroVM image for the saved Remote execution settings after confirmation. Refuses while a MicroVM uses it, including a suspended one",
  ),
)

export const sandboxCommand = Command.make("sandbox").pipe(
  Command.withDescription(
    "Manage the AWS Lambda MicroVM image for remote execution, using the settings saved in the Harness (requires AWS CLI v2)",
  ),
  Command.withSubcommands([statusCommand, deployCommand, destroyCommand]),
)
