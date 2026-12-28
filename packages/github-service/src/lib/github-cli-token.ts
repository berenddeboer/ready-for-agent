import { Context, Duration, Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { extractErrorCode } from "@ready-for-agent/forge-contract"
import { GitHubRequestError } from "./errors.js"

/** The host whose GitHub CLI login the Harness uses. */
export const GITHUB_HOST = "github.com"

const GITHUB_CLI_TOKEN_TIMEOUT = Duration.seconds(60)

/** How to give the Harness another GitHub login, for a login that failed. */
export const githubCliLoginRemedy = (host: string = GITHUB_HOST): string =>
  `Run \`gh auth login --hostname ${host}\` on the Harness host, or replace the GH_TOKEN or GITHUB_TOKEN it was started with.`

/** A failure to get a token from `gh`. It never holds what `gh` printed. */
export const githubCliLoginError = (
  problem: string,
  cause?: unknown,
): GitHubRequestError => {
  const code = extractErrorCode(cause)
  return new GitHubRequestError({
    message: problem,
    authenticationSource: "gh",
    retryable: false,
    ...(code !== undefined ? { code } : {}),
  })
}

/**
 * The token of the operator's active GitHub CLI account for `host`. As in
 * `gh` itself, GH_TOKEN and then GITHUB_TOKEN take precedence for github.com.
 */
export const resolveGitHubCliToken = (
  host: string,
  options: {
    readonly cwd?: string
    readonly timeout?: Duration.Input
  } = {},
): Effect.Effect<
  string,
  GitHubRequestError,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make("gh", ["auth", "token", "--hostname", host], {
          cwd: options.cwd,
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      const [exitCode, output] = yield* Effect.all(
        [
          handle.exitCode,
          Stream.decodeText(handle.stdout).pipe(Stream.mkString),
        ],
        { concurrency: 2 },
      )
      return Number(exitCode) === 0 ? output.trim() : ""
    }),
  ).pipe(
    Effect.timeout(options.timeout ?? GITHUB_CLI_TOKEN_TIMEOUT),
    Effect.mapError((cause) =>
      githubCliLoginError(
        cause._tag === "TimeoutError"
          ? `The GitHub CLI did not answer in time. Check that \`gh auth token --hostname ${host}\` works on the Harness host, then try again.`
          : `Could not run the GitHub CLI. Install \`gh\` on the Harness host. ${githubCliLoginRemedy(host)}`,
        cause,
      ),
    ),
    Effect.filterOrFail(
      // Anything else could not be sent as a header or written as a credential.
      (token) => /^[\x21-\x7e]+$/.test(token),
      () =>
        githubCliLoginError(
          `The GitHub CLI has no login for ${host}. ${githubCliLoginRemedy(host)}`,
        ),
    ),
  )

/** Where local Git operations and MicroVM launches get the operator's token. */
export const GitHubCliToken = Context.Reference<typeof resolveGitHubCliToken>(
  "@ready-for-agent/github-service/GitHubCliToken",
  { defaultValue: () => resolveGitHubCliToken },
)
