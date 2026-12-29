import { Effect, Result } from "effect"
import { makeOpencodeEnvironment } from "../src/index.js"
import { OpencodeConfigError } from "../src/lib/errors.js"
import { describe, expect, it } from "bun:test"

const makeEnv = (options: Parameters<typeof makeOpencodeEnvironment>[0]) =>
  Effect.runSync(makeOpencodeEnvironment(options))

describe("makeOpencodeEnvironment", () => {
  it("keeps the operator's Forge tokens", () => {
    const env = makeEnv({
      environment: {
        PATH: "/usr/bin",
        GH_TOKEN: "secret",
        GITHUB_TOKEN: "secret",
        GITHUB_TOKEN_ACME_WIDGETS: "secret",
        GITLAB_TOKEN: "secret",
        GITLAB_TOKEN_ACME_WIDGETS: "secret",
        SQLITE_DATABASE_PATH: "/tmp/ready-for-agent.db",
        KEYMAXXER_SIDECAR_URL: "http://127.0.0.1:6057/cap/mcp",
        KEEP: "yes",
      },
    })
    expect(env.PATH).toBe("/usr/bin")
    expect(env.KEEP).toBe("yes")
    expect(env.GH_TOKEN).toBe("secret")
    expect(env.GITHUB_TOKEN).toBe("secret")
    expect(env.GITHUB_TOKEN_ACME_WIDGETS).toBe("secret")
    expect(env.GITLAB_TOKEN).toBe("secret")
    expect(env.GITLAB_TOKEN_ACME_WIDGETS).toBe("secret")
    expect(env.SQLITE_DATABASE_PATH).toBeUndefined()
    expect(env.KEYMAXXER_SIDECAR_URL).toBeUndefined()
  })

  it("passes the operator's OpenCode configuration through unchanged", () => {
    const config = `{ "mcp": { "keymaxxer": { "type": "local" } } }`
    expect(
      makeEnv({ environment: { OPENCODE_CONFIG_CONTENT: config } }),
    ).toEqual({ OPENCODE_CONFIG_CONTENT: config })
    expect(makeEnv({ environment: {} })).toEqual({})
  })

  it("fails with OpencodeConfigError for non-object OPENCODE_CONFIG_CONTENT", () => {
    const result = Effect.runSync(
      makeOpencodeEnvironment({
        environment: { OPENCODE_CONFIG_CONTENT: "[]" },
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(OpencodeConfigError)
      expect(result.failure.message).toBe(
        "OPENCODE_CONFIG_CONTENT must contain a JSON object",
      )
    }
  })

  it("fails with OpencodeConfigError for invalid JSON OPENCODE_CONFIG_CONTENT", () => {
    const result = Effect.runSync(
      makeOpencodeEnvironment({
        environment: { OPENCODE_CONFIG_CONTENT: "{" },
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(OpencodeConfigError)
    }
  })
})
