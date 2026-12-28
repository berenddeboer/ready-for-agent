import { Effect, Schema } from "effect"
import { sanitizeInheritedEnvironment } from "@ready-for-agent/agent-backend"
import { OpencodeConfigError } from "./errors.js"

const OpencodeConfigObject = Schema.Record(Schema.String, Schema.Unknown)
const OpencodeConfigFromJson = Schema.fromJsonString(OpencodeConfigObject)

export type MakeOpencodeEnvironmentOptions = {
  readonly environment?: Readonly<Record<string, string | undefined>>
}

export const makeOpencodeEnvironment = Effect.fn("makeOpencodeEnvironment")(
  function* (options: MakeOpencodeEnvironmentOptions) {
    const environment =
      options.environment ??
      (yield* Effect.sync(
        () => process.env as Record<string, string | undefined>,
      ))
    const config = environment.OPENCODE_CONFIG_CONTENT
    // Fail here rather than let every OpenCode command report it.
    if (config !== undefined)
      yield* Schema.decodeUnknownEffect(OpencodeConfigFromJson)(config).pipe(
        Effect.mapError(
          (cause) =>
            new OpencodeConfigError({
              message: "OPENCODE_CONFIG_CONTENT must contain a JSON object",
              cause,
            }),
        ),
      )
    // Agent Turns use the operator's own Forge logins.
    return sanitizeInheritedEnvironment(environment)
  },
)
