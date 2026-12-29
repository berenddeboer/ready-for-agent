import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  FIXTURE_GITHUB_REPOSITORY,
  FIXTURE_GITLAB_FORGE_HOST,
  FIXTURE_GITLAB_PROJECT_PATH,
} from "./constants.ts"
import { fixtureToken } from "./fixture-credentials.ts"

export type FixtureForge = "github" | "gitlab"

const fixtures = {
  github: {
    displayRepository: FIXTURE_GITHUB_REPOSITORY,
    url: `https://github.com/${FIXTURE_GITHUB_REPOSITORY}.git`,
    username: "x-access-token",
  },
  gitlab: {
    displayRepository: FIXTURE_GITLAB_PROJECT_PATH,
    url: `https://${FIXTURE_GITLAB_FORGE_HOST}/${FIXTURE_GITLAB_PROJECT_PATH}.git`,
    username: "oauth2",
  },
} as const

/** Clone an End-to-End Fixture Repository into a fresh temporary checkout. */
export const cloneFixtureRepository = (
  forge: FixtureForge,
): {
  readonly checkoutPath: string
  readonly cleanup: () => void
  readonly displayRepository: string
} => {
  const { displayRepository, url, username } = fixtures[forge]
  const parent = mkdtempSync(join(tmpdir(), `rfa-e2e-${forge}-checkout-`))
  const cleanup = () => rmSync(parent, { recursive: true, force: true })
  const checkoutPath = join(parent, "repo")
  try {
    const result = spawnSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        `credential.helper=!f() { echo username=${username}; echo "password=$RFA_E2E_TOKEN"; }; f`,
        "clone",
        "--depth",
        "1",
        url,
        checkoutPath,
      ],
      {
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          RFA_E2E_TOKEN: fixtureToken(forge),
        },
        encoding: "utf8",
        timeout: 180_000,
      },
    )
    if (result.status !== 0 || !existsSync(join(checkoutPath, ".git")))
      throw new Error(
        `Failed to clone ${displayRepository}.\n${result.stderr?.trim() ?? ""}`,
      )
    return { checkoutPath, cleanup, displayRepository }
  } catch (error) {
    cleanup()
    throw error
  }
}
