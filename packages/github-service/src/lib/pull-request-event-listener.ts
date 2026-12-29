import { Data, Duration, Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { GITHUB_HOST } from "./github-cli-token.js"

/**
 * Everything that can change what Watch PR Status Checks decides. Plain
 * comments are left out: they would only cause reads that find nothing new.
 */
const EVENT_TYPES = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
].join(",")

/**
 * How long one `gh` process listens. A new process picks up another `gh`
 * login, and one orphaned by a Harness crash does not outlive this.
 */
const LISTENER_LIFETIME = "1h"
/** `gh` exits with this status when `--timeout` is reached. */
const TIMED_OUT_EXIT_CODE = 8
const PROBLEM_TEXT_LIMIT = 4_000

/**
 * `attached`: later changes are delivered, earlier ones are not.
 * `detached`: changes are missed until the next `attached`.
 * `event`: something changed. It does not say what the current state is.
 */
export type PullRequestEventSignal = "attached" | "detached" | "event"

export type PullRequestEventProblem =
  | "cli_unsupported"
  | "preview_disabled"
  | "subscription_limit"
  | "authentication"
  | "stopped"

/** Why `gh` stopped listening. It never holds what `gh` printed. */
export class PullRequestEventListenerError extends Data.TaggedError(
  "PullRequestEventListenerError",
)<{ readonly problem: PullRequestEventProblem }> {}

const statusSignal = (line: string): PullRequestEventSignal | null => {
  if (line.startsWith("Listening for events")) return "attached"
  return /, (reconnecting|retrying|creating it again)\b/.test(line)
    ? "detached"
    : null
}

const problemFrom = (text: string): PullRequestEventProblem => {
  if (/unknown (command|flag)/i.test(text)) return "cli_unsupported"
  if (/not enabled for this account/i.test(text)) return "preview_disabled"
  if (/subscription limit/i.test(text)) return "subscription_limit"
  if (/HTTP 401|gh auth login/i.test(text)) return "authentication"
  return "stopped"
}

/**
 * Listen to one github.com pull request with the operator's GitHub CLI login.
 * `gh` reconnects and renews an expired subscription by itself. Succeeds when
 * the listener reaches its lifetime; interrupting it stops the process.
 */
export const listenToPullRequestEvents = (
  pullRequestUrl: string,
  onSignal: (signal: PullRequestEventSignal) => Effect.Effect<void>,
  options: { readonly cwd?: string } = {},
): Effect.Effect<
  void,
  PullRequestEventListenerError,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(
            "gh",
            [
              "event",
              "listen",
              "--follow",
              "--resource",
              pullRequestUrl,
              "--event",
              EVENT_TYPES,
              "--timeout",
              LISTENER_LIFETIME,
            ],
            {
              cwd: options.cwd,
              env: {
                GH_HOST: GITHUB_HOST,
                GH_NO_UPDATE_NOTIFIER: "1",
                GH_PROMPT_DISABLED: "1",
              },
              extendEnv: true,
              stdin: "ignore",
              killSignal: "SIGTERM",
              forceKillAfter: Duration.seconds(2),
            },
          ),
        )
        .pipe(
          Effect.mapError(
            () =>
              new PullRequestEventListenerError({ problem: "cli_unsupported" }),
          ),
        )
      let problemText = ""
      const stopped = () =>
        new PullRequestEventListenerError({ problem: "stopped" })
      yield* Effect.all(
        [
          handle.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) =>
              line.trim() === "" ? Effect.void : onSignal("event"),
            ),
          ),
          handle.stderr.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) => {
              problemText = `${problemText}\n${line}`.slice(-PROBLEM_TEXT_LIMIT)
              const signal = statusSignal(line)
              return signal === null ? Effect.void : onSignal(signal)
            }),
          ),
        ],
        { concurrency: 2, discard: true },
      ).pipe(Effect.mapError(stopped))
      const exitCode = Number(
        yield* handle.exitCode.pipe(Effect.mapError(stopped)),
      )
      if (exitCode !== TIMED_OUT_EXIT_CODE) {
        return yield* new PullRequestEventListenerError({
          problem: problemFrom(problemText),
        })
      }
    }),
  )
