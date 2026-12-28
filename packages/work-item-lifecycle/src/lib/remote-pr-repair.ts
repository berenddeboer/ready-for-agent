import { Effect } from "effect"
import { LifecycleStepFailedError } from "./errors.js"
import { RemoteCheckout, quoteShell } from "./remote-checkout.js"
import { promptUserContentSection } from "./sanitize-prompt-user-content.js"

// Matched to Git's own lines, so that output of a pre-push hook does not count.
const REJECTED_BY_GITHUB =
  /^fatal: (?:Authentication failed|could not read (?:Username|Password)|unable to access .*returned error: 40[134])|^remote: (?:Repository not found|Permission to \S+ denied)|\[remote rejected\].*refusing to allow/im

/** Whether Git output says that GitHub refused the MicroVM's token. */
export const isRejectedByGitHub = (output: string): boolean =>
  REJECTED_BY_GITHUB.test(output)

const DIAGNOSTIC_CHAR_LIMIT = 8_000

const WITHOUT_CHECKOUT =
  "To continue without the MicroVM, fix the pull request on GitHub yourself, then Retry."

const rejectedCredential = () =>
  new LifecycleStepFailedError({
    message: `GitHub rejected the MicroVM's token. Check its expiry and its Contents and Workflows access, then Retry. Commits that were not pushed are still in the remote checkout. The MicroVM keeps the token it was launched with, so it cannot use a replacement token. ${WITHOUT_CHECKOUT} To start again on a new MicroVM, Reset the Work Item.`,
  })

/**
 * Repair a pull request in its remote checkout. Losing the MicroVM is the
 * reason reported, whichever operation noticed it.
 */
export const withRemotePrCheckout = <A, E, R>(
  directory: string,
  repair: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const remote = yield* RemoteCheckout
    const requireConnected = remote.run({ directory, command: "true" }).pipe(
      Effect.mapError(
        (cause) =>
          new LifecycleStepFailedError({
            message: `${cause.message} ${WITHOUT_CHECKOUT}`,
            cause,
          }),
      ),
    )
    return yield* requireConnected.pipe(
      Effect.andThen(
        remote.hold(
          directory,
          repair.pipe(Effect.tapError(() => requireConnected)),
        ),
      ),
    )
  })

/** Fetch everything on GitHub and return the pull request's current head. */
export const fetchRemotePr = (directory: string, branch: string) =>
  Effect.gen(function* () {
    const { exitCode, stdout, stderr } = yield* (yield* RemoteCheckout).run({
      directory,
      command: `git fetch --quiet origin && git rev-parse --verify ${quoteShell(`refs/remotes/origin/${branch}`)}`,
    })
    if (exitCode === 0) return stdout.trim()
    return yield* isRejectedByGitHub(stderr)
      ? rejectedCredential()
      : new LifecycleStepFailedError({
          message: `Could not fetch the pull request into the remote checkout: ${stderr.trim().slice(-500)}`,
        })
  })

/**
 * Push the agent's repair from the remote checkout, running its Git hooks.
 * Returns why nothing was pushed, for the agent to fix, or null once pushed.
 * A rebased branch replaces the pull request's branch only when the agent
 * worked from every commit that is on it now.
 */
export const pushRemotePrRepair = (
  directory: string,
  branch: string,
  expected:
    | { readonly newCommitSince: string }
    | { readonly rebasedOnto: string },
) =>
  Effect.gen(function* () {
    const rebased = "rebasedOnto" in expected
    const name = quoteShell(branch)
    const stop = (reason: string) =>
      `{ echo ${quoteShell(reason)} >&2; exit 1; }`
    const { exitCode, stdout, stderr } = yield* (yield* RemoteCheckout).run({
      directory,
      command: [
        `[ "$(git symbolic-ref -q HEAD)" = ${quoteShell(`refs/heads/${branch}`)} ] || ${stop(`${branch} is not checked out, or a rebase is unfinished.`)}`,
        rebased
          ? `git merge-base --is-ancestor ${quoteShell(`refs/remotes/origin/${expected.rebasedOnto}`)} HEAD || ${stop(`${branch} does not contain the latest origin/${expected.rebasedOnto}.`)}`
          : `[ "$(git rev-list --count ${quoteShell(`${expected.newCommitSince}..HEAD`)})" -gt 0 ] || ${stop("There is no new commit to push to the pull request.")}`,
        `git push ${rebased ? `--force-with-lease=${name} --force-if-includes ` : ""}origin ${name}`,
      ].join("\n"),
    })
    if (exitCode === 0) return null
    if (isRejectedByGitHub(stderr)) return yield* rejectedCredential()
    const output = [stdout, stderr]
      .map((text) => text.trim())
      .filter(Boolean)
      .join("\n")
    return (
      output.slice(-DIAGNOSTIC_CHAR_LIMIT) || `git push failed (${exitCode})`
    )
  })

/**
 * Whether the checkout has commits that were never on GitHub. A person can
 * replace the branch, so what was pushed before is found in its history.
 */
export const hasUnpushedCommits = (directory: string, branch: string) =>
  Effect.gen(function* () {
    const ref = quoteShell(`refs/remotes/origin/${branch}`)
    const { exitCode, stdout, stderr } = yield* (yield* RemoteCheckout).run({
      directory,
      command: `git rev-list --count HEAD --not --remotes $(git reflog show --format=%H ${ref})`,
    })
    if (exitCode === 0) return stdout.trim() !== "0"
    return yield* new LifecycleStepFailedError({
      message: `Could not compare the remote checkout with the pull request: ${stderr.trim().slice(-500)}`,
    })
  })

/** What a remote agent can and cannot do about its pull request. */
export const remotePrRepairGuidance = (branch: string): readonly string[] => [
  `Work on the branch ${branch} in this checkout. The pull request is currently at origin/${branch}, which was just fetched. If the checkout is behind it or differs from it, first bring in those commits; do not drop another contributor's commits.`,
  "Git can fetch from origin here. The GitHub CLI and API are unavailable, and the harness monitors the status checks itself.",
  "Commit the result without bypassing hooks. Exclude harness-owned files such as `.ready-for-agent/`.",
  "Do not push, comment on the pull request, or open another one. The harness pushes the branch to the existing pull request after this turn.",
]

/** One more turn after the first left the pull request unrepaired. */
export const buildRemotePrRecoveryPrompt = (
  reason: string,
  branch: string,
  outcomeContract: readonly string[],
): string =>
  [
    "Make one focused recovery attempt to repair the pull request. The previous attempt did not reach it:",
    promptUserContentSection("failed_reason", reason),
    ...remotePrRepairGuidance(branch),
    ...outcomeContract,
  ].join("\n")
