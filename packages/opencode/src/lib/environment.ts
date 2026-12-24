import { Effect, Schema } from "effect"
import { sanitizeInheritedEnvironment } from "@ready-for-agent/agent-backend"
import { OpencodeConfigError } from "./errors.js"

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const DEFAULT_MCP_TIMEOUT_MS = 300_000

const OpencodeConfigObject = Schema.Record(Schema.String, Schema.Unknown)
const OpencodeConfigFromJson = Schema.fromJsonString(OpencodeConfigObject)

export type MakeOpencodeEnvironmentOptions = {
  readonly keymaxxerMcpUrl?: string
  readonly environment?: Readonly<Record<string, string | undefined>>
}

export const makeOpencodeEnvironment = Effect.fn("makeOpencodeEnvironment")(
  function* (options: MakeOpencodeEnvironmentOptions) {
    const keymaxxerMcpUrl = options.keymaxxerMcpUrl?.trim()

    const environment =
      options.environment ??
      (yield* Effect.sync(
        () => process.env as Record<string, string | undefined>,
      ))
    const existingConfigContent = environment.OPENCODE_CONFIG_CONTENT
    const config: Record<string, unknown> =
      existingConfigContent === undefined
        ? {}
        : yield* Schema.decodeUnknownEffect(OpencodeConfigFromJson)(
            existingConfigContent,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new OpencodeConfigError({
                  message: "OPENCODE_CONFIG_CONTENT must contain a JSON object",
                  cause,
                }),
            ),
          )
    const mcp = isObject(config.mcp) ? config.mcp : {}
    const { keymaxxer: _keymaxxer, ...mcpWithoutKeymaxxer } = mcp

    const vaultMcpConfigured =
      keymaxxerMcpUrl !== undefined && keymaxxerMcpUrl !== ""
    const opencodeConfig = vaultMcpConfigured
      ? {
          ...config,
          mcp: {
            ...mcp,
            keymaxxer: {
              type: "remote",
              url: keymaxxerMcpUrl,
              enabled: true,
              oauth: false,
              timeout: DEFAULT_MCP_TIMEOUT_MS,
            },
          },
        }
      : {
          ...config,
          ...(config.mcp === undefined ? {} : { mcp: mcpWithoutKeymaxxer }),
        }

    const inherited: Record<string, string> = {
      ...sanitizeInheritedEnvironment(environment, {
        stripGitHubTokens: vaultMcpConfigured,
        stripGitLabTokens: vaultMcpConfigured,
      }),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfig),
    }
    return inherited
  },
)

/** Load one more plugin, keeping those the configuration already names. */
export const withOpencodePlugin = (
  environment: Readonly<Record<string, string>>,
  directory: string,
): Record<string, string> => {
  const config: Record<string, unknown> = JSON.parse(
    environment.OPENCODE_CONFIG_CONTENT ?? "{}",
  )
  const plugins = Array.isArray(config.plugins) ? config.plugins : []
  return {
    ...environment,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...config,
      plugins: [...plugins, directory],
    }),
  }
}
