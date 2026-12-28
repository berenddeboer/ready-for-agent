import { Effect } from "effect"
import type { RepositoryRecord } from "@ready-for-agent/db-service"
import {
  GitHubCliToken,
  githubCliLoginRemedy,
} from "@ready-for-agent/github-service"
import { runGitInWorktree } from "./checkout-execution.js"

// Matched to Git's own lines, so that output of a pre-push hook does not count.
const REJECTED_BY_GITHUB =
  /^fatal: (?:Authentication failed|could not read (?:Username|Password)|unable to access .*returned error: 40[134])|^remote: (?:Repository not found|Permission to \S+ denied)|\[remote rejected\].*refusing to allow/im

/**
 * What to do when Git output says that GitHub refused the operator's login,
 * or null when it does not. The text never repeats that output.
 */
export const githubRejectionRemedy = (output: string): string | null => {
  if (!REJECTED_BY_GITHUB.test(output)) return null
  if (/SAML/i.test(output))
    return "The organization requires single sign-on. Run `gh auth refresh --hostname github.com` and authorize the organization in the browser."
  if (/refusing to allow/i.test(output))
    return "The login may not change GitHub Actions workflows. Run `gh auth refresh --hostname github.com --scopes workflow`."
  if (/Authentication failed|could not read|error: 401/i.test(output))
    return `The login expired or was revoked. ${githubCliLoginRemedy()}`
  return "Check with `gh auth status` that the active account may write to this repository, and that the login is authorized if the organization requires single sign-on."
}

const AUTHORIZATION = "RFA_GIT_AUTHORIZATION"
const ORIGIN = "RFA_GIT_ORIGIN"

/** Options and environment that let one Git command authenticate to a Forge. */
export type ForgeGitAccess = {
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** Removes the credential from anything Git or a hook printed. */
  readonly redact: (output: string) => string
}

const withoutCredential: ForgeGitAccess = {
  args: [],
  env: {},
  redact: (output) => output,
}

/**
 * Send a token to URLs that start with `url`. Git reads it from a variable by
 * name, so it is never a process argument and never saved in Git config.
 */
export const forgeGitAuthorization = (
  url: string,
  username: string,
  token: string,
): ForgeGitAccess => {
  const basic = Buffer.from(`${username}:${token}`, "utf8").toString("base64")
  return {
    args: [`--config-env=http.${url}.extraheader=${AUTHORIZATION}`],
    env: { [AUTHORIZATION]: `Authorization: Basic ${basic}` },
    redact: (output) =>
      output.replaceAll(token, "[redacted]").replaceAll(basic, "[redacted]"),
  }
}

/**
 * Whether Git would contact another machine for this address. SSH host aliases
 * and URL shorthands need not name GitHub, so only a local path is ruled out.
 */
const isNetworkAddress = (address: string): boolean =>
  !/^(?:file:|[a-z]:[/\\])/i.test(address) && /^[^/\\]+:/.test(address)

/**
 * Access to `origin` for local Git. For GitHub that is the operator's GitHub
 * CLI login over HTTPS, whatever address and credentials `origin` itself uses:
 * an SSH key or credential helper can belong to another account. A local path
 * is used as it is, and so are the other Forges.
 */
export const originGitAccess = (
  repository: Pick<
    RepositoryRecord,
    "forge" | "forgeHost" | "projectPath" | "localPath"
  >,
) =>
  Effect.gen(function* () {
    if (repository.forge !== "github") return withoutCredential
    const configured = yield* runGitInWorktree(repository.localPath, [
      "-C",
      repository.localPath,
      "config",
      "--get-regexp",
      String.raw`^remote\.origin\.(url|pushurl)$`,
    ])
    const addresses = configured.stdout
      .split("\n")
      .map((line) => line.slice(line.indexOf(" ") + 1).trim())
      .filter(isNetworkAddress)
    if (addresses.length === 0) return withoutCredential

    const resolveToken = yield* GitHubCliToken
    const token = yield* resolveToken(repository.forgeHost)
    const url = `https://${repository.forgeHost}/${repository.projectPath}.git`
    const authorization = forgeGitAuthorization(url, "x-access-token", token)
    return {
      ...authorization,
      // Shut out the operator's other credentials: helpers, URL rewrites (often
      // to SSH) and headers. Only a reset as specific as the URL clears a
      // host-scoped header, and only a full address outranks other rewrites.
      args: [
        "-c",
        "credential.helper=",
        // An address can hold a password, so it is not an argument either.
        ...addresses.flatMap((_, index) => [
          `--config-env=url.${url}.insteadOf=${ORIGIN}_${index}`,
          `--config-env=url.${url}.pushInsteadOf=${ORIGIN}_${index}`,
        ]),
        "-c",
        `http.${url}.extraheader=`,
        ...authorization.args,
      ],
      env: {
        ...authorization.env,
        ...Object.fromEntries(
          addresses.map((address, index) => [`${ORIGIN}_${index}`, address]),
        ),
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "false",
      },
    } satisfies ForgeGitAccess
  })
