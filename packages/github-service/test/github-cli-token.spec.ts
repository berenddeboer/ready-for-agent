import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  GITHUB_HOST,
  resolveGitHubCliToken,
} from "../src/lib/github-cli-token.js"

/**
 * A stand-in for `gh`, so that no test reads the operator's real login. It
 * knows one login per host, and like `gh` prefers the environment's tokens.
 */
const FAKE_GH = `#!/bin/sh
[ "$1 $2 $3" = "auth token --hostname" ] || exit 64
case "$4" in
  github.com) echo "\${GH_TOKEN:-\${GITHUB_TOKEN:-stored-login}}" ;;
  signed-out.example) echo "leaked-detail no oauth token" >&2; exit 1 ;;
  broken.example) echo "leaked-detail"; exit 1 ;;
  slow.example) exec sleep 30 ;;
  multiline.example) printf "leaked-detail\\nX-Injected: 1\\n" ;;
esac
`

let bin: string

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), "rfa-fake-gh-"))
  writeFileSync(join(bin, "gh"), FAKE_GH)
  chmodSync(join(bin, "gh"), 0o755)
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`)
  vi.stubEnv("GH_TOKEN", undefined)
  vi.stubEnv("GITHUB_TOKEN", undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(bin, { recursive: true, force: true })
})

const resolve = (host: string = GITHUB_HOST) =>
  Effect.runPromise(
    resolveGitHubCliToken(host).pipe(Effect.provide(BunServices.layer)),
  )

const failure = (host?: string) =>
  resolve(host).then(
    () => expect.unreachable("expected no token"),
    (error: unknown) => {
      expect(JSON.stringify(error)).not.toContain("leaked-detail")
      expect(String(error)).not.toContain("leaked-detail")
      return error
    },
  )

describe("resolveGitHubCliToken", () => {
  it("uses the active GitHub CLI login for the requested host", async () => {
    expect(await resolve()).toBe("stored-login")
  })

  it("lets GH_TOKEN and then GITHUB_TOKEN override the login", async () => {
    vi.stubEnv("GITHUB_TOKEN", "from-github-token")
    expect(await resolve()).toBe("from-github-token")
    vi.stubEnv("GH_TOKEN", "from-gh-token")
    expect(await resolve()).toBe("from-gh-token")
  })

  it.each(["signed-out.example", "broken.example", "multiline.example"])(
    "says how to sign in, without repeating gh's output, for %s",
    async (host) => {
      expect(await failure(host)).toMatchObject({
        message: expect.stringContaining(`gh auth login --hostname ${host}`),
        retryable: false,
      })
    },
  )

  it("says to install gh when it is missing", async () => {
    vi.stubEnv("PATH", "/nonexistent")
    expect(await failure()).toMatchObject({
      message: expect.stringContaining("Install `gh`"),
    })
  })

  it("does not say to install a gh that is too slow", async () => {
    const error = await Effect.runPromise(
      resolveGitHubCliToken("slow.example", { timeout: "200 millis" }).pipe(
        Effect.flip,
        Effect.provide(BunServices.layer),
      ),
    )
    expect(error.message).toContain("did not answer in time")
    expect(error.message).not.toContain("Install")
  })
})
