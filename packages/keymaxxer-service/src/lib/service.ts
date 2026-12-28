import { spawn } from "node:child_process"
import { Context, Effect, Layer } from "effect"
import type {
  AddSecretInput,
  FindSecretInput,
  RunWithSecretsInput,
  RunWithSecretsResult,
} from "./models.js"
import { type KeymaxxerError, keymaxxerError } from "./models.js"

export interface KeymaxxerServiceShape {
  readonly enabled?: boolean
  readonly initialize: Effect.Effect<void, KeymaxxerError>
  /**
   * What Keymaxxer is waiting for the operator to answer, or null. Absent when
   * nothing watches its prompts. Never opens a prompt itself.
   */
  readonly waitingPrompt?: Effect.Effect<string | null, KeymaxxerError>
  readonly hasSecret: (name: string) => Effect.Effect<boolean, KeymaxxerError>
  readonly findSecret: (
    input: FindSecretInput,
  ) => Effect.Effect<string | null, KeymaxxerError>
  readonly findSecrets: (
    inputs: readonly FindSecretInput[],
  ) => Effect.Effect<readonly (string | null)[], KeymaxxerError>
  readonly addSecret: (
    input: AddSecretInput,
  ) => Effect.Effect<boolean, KeymaxxerError>
  readonly runWithSecrets: (
    input: RunWithSecretsInput,
  ) => Effect.Effect<RunWithSecretsResult, KeymaxxerError>
}

export const githubTokenSecretName = ({
  projectPath,
}: {
  readonly projectPath: string
}) => `GITHUB_TOKEN_${projectPath}`.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()

export const githubCredentialLabel = (projectPath: string) =>
  `${githubTokenSecretName({ projectPath })} for ${projectPath}`

/** Verify ownership too: different repository paths can normalize to the same name. */
export const findGitHubToken = (
  keymaxxer: KeymaxxerServiceShape,
  projectPath: string,
) => {
  const name = githubTokenSecretName({ projectPath })
  return keymaxxer
    .findSecret({ provider: "github", account: projectPath, name })
    .pipe(
      Effect.map((found) => (found === name ? name : null)),
      Effect.mapError(() =>
        keymaxxerError(
          "findSecret",
          `Could not look up GitHub credentials in Keymaxxer: ${githubCredentialLabel(projectPath)}.`,
        ),
      ),
    )
}

export class KeymaxxerService extends Context.Service<
  KeymaxxerService,
  KeymaxxerServiceShape
>()("@ready-for-agent/keymaxxer-service/KeymaxxerService") {}

export const testKeymaxxerLayer = (
  secretNames: readonly string[] = [],
): Layer.Layer<KeymaxxerService> =>
  Layer.sync(KeymaxxerService, () => {
    const secrets = new Set(secretNames)

    return {
      initialize: Effect.void,
      hasSecret: (name: string) => Effect.succeed(secrets.has(name)),
      findSecret: () => Effect.succeed(null),
      findSecrets: (inputs) => Effect.succeed(inputs.map(() => null)),
      addSecret: (input: AddSecretInput) =>
        Effect.sync(() => {
          secrets.add(input.name)
          return true
        }),
      runWithSecrets: () =>
        Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    }
  })

/**
 * Fallback when Keymaxxer is unavailable: run commands through the ambient
 * process environment without vault injection. Intentionally Promise-based
 * `child_process` (not Effect process DI) — a process-boundary shim.
 */
export const disabledKeymaxxerLayer: Layer.Layer<KeymaxxerService> =
  Layer.succeed(KeymaxxerService, {
    enabled: false,
    initialize: Effect.void,
    hasSecret: () => Effect.succeed(false),
    findSecret: () => Effect.succeed(null),
    findSecrets: (inputs) => Effect.succeed(inputs.map(() => null)),
    addSecret: () => Effect.succeed(false),
    runWithSecrets: Effect.fn("KeymaxxerService.disabled.runWithSecrets")(
      function* (input: RunWithSecretsInput) {
        return yield* Effect.tryPromise({
          try: () =>
            new Promise<RunWithSecretsResult>((resolve, reject) => {
              const child = spawn("bash", ["-c", input.command], {
                cwd: input.cwd,
                env: process.env,
                timeout: input.timeoutMs,
              })
              let stdout = ""
              let stderr = ""
              child.stdout.setEncoding("utf8")
              child.stderr.setEncoding("utf8")
              child.stdout.on("data", (chunk: string) => {
                stdout += chunk
              })
              child.stderr.on("data", (chunk: string) => {
                stderr += chunk
              })
              child.once("error", reject)
              child.once("close", (exitCode) => {
                resolve({ exitCode: exitCode ?? 1, stdout, stderr })
              })
            }),
          catch: () =>
            keymaxxerError(
              "run command",
              "Failed to run command without Keymaxxer",
            ),
        })
      },
    ),
  })
