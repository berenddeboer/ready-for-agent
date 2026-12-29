/**
 * Credentials for the live Forge fixture Repositories.
 *
 * CI supplies read-only tokens as `E2E_GITHUB_TOKEN` and `E2E_GITLAB_TOKEN`.
 * On a developer machine the GitHub fixture falls back to the GitHub CLI
 * login, which is what the Harness itself uses.
 */

import { spawnSync } from "node:child_process"

const supplied = (name: string, environment: NodeJS.ProcessEnv) =>
  environment[name]?.trim() || undefined

/** What the Harness under test reads as its own GitHub and GitLab login. */
export const fixtureLoginEnvironment = (
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
  const github = supplied("E2E_GITHUB_TOKEN", environment)
  const gitlab = supplied("E2E_GITLAB_TOKEN", environment)
  return {
    ...(github === undefined ? {} : { GH_TOKEN: github }),
    ...(gitlab === undefined ? {} : { GITLAB_TOKEN: gitlab }),
  }
}

export const hasGitLabFixtureToken = (
  environment: NodeJS.ProcessEnv = process.env,
): boolean => supplied("E2E_GITLAB_TOKEN", environment) !== undefined

/** Errors never include the output of `gh`, which can hold the token. */
export const fixtureToken = (
  forge: "github" | "gitlab",
  environment: NodeJS.ProcessEnv = process.env,
): string => {
  if (forge === "gitlab") {
    const token = supplied("E2E_GITLAB_TOKEN", environment)
    if (token === undefined)
      throw new Error("Set E2E_GITLAB_TOKEN to a read-only GitLab token.")
    return token
  }
  const token = supplied("E2E_GITHUB_TOKEN", environment)
  if (token !== undefined) return token
  const login = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], {
    env: environment,
    encoding: "utf8",
    timeout: 15_000,
  })
  const fromLogin = login.status === 0 ? login.stdout.trim() : ""
  if (fromLogin === "")
    throw new Error(
      "Live Forge e2e needs access to the GitHub fixture Repository. Set E2E_GITHUB_TOKEN to a read-only token, or sign in with `gh auth login`.",
    )
  return fromLogin
}
