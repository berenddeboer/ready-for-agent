import {
  HARNESS_OWNED_ENVIRONMENT_NAMES,
  sanitizeInheritedEnvironment,
} from "../src/lib/environment.js"
import { describe, expect, it } from "bun:test"

const HARNESS_OWNED_ENVIRONMENT_NAME_SET = [
  "SQLITE_DATABASE_PATH",
  "KEYMAXXER_SIDECAR_URL",
  "KEYMAXXER_SIDECAR_PORT",
  "KEYMAXXER_ENABLED",
  "KEYMAXXER_MASTER_KEY",
  "KEYMAXXER_APPROVE",
  "READY_FOR_AGENT_GRAPHQL_URL",
] as const

describe("sanitizeInheritedEnvironment", () => {
  it("names the full Harness-owned operational set", () => {
    expect([...HARNESS_OWNED_ENVIRONMENT_NAMES]).toEqual([
      ...HARNESS_OWNED_ENVIRONMENT_NAME_SET,
    ])
  })

  it("always strips Harness-owned operational names", () => {
    const result = sanitizeInheritedEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/op",
      PORT: "3000",
      HOST: "localhost",
      PWD: "/work",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      CLAUDE_CODE_USE_BEDROCK: "1",
      KEYMAXXER_ENTRYPOINT: "/usr/bin/keymaxxer",
      SQLITE_DATABASE_PATH: "/tmp/ready-for-agent.db",
      KEYMAXXER_SIDECAR_URL: "http://127.0.0.1:6057/cap/mcp",
      KEYMAXXER_SIDECAR_PORT: "6057",
      KEYMAXXER_ENABLED: "true",
      KEYMAXXER_MASTER_KEY: "master",
      KEYMAXXER_APPROVE: "deny",
      READY_FOR_AGENT_GRAPHQL_URL: "http://127.0.0.1:7000/graphql",
    })
    expect(result).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/op",
      PORT: "3000",
      HOST: "localhost",
      PWD: "/work",
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      CLAUDE_CODE_USE_BEDROCK: "1",
      KEYMAXXER_ENTRYPOINT: "/usr/bin/keymaxxer",
    })
  })

  it("keeps the operator's Forge tokens", () => {
    const forgeTokens = {
      GH_TOKEN: "ambient",
      GITHUB_TOKEN: "ambient-github",
      GITLAB_TOKEN: "ambient-gitlab",
      AZURE_DEVOPS_EXT_PAT: "ambient-azure",
    }
    expect(
      sanitizeInheritedEnvironment({
        ...forgeTokens,
        EMPTY: undefined,
        SQLITE_DATABASE_PATH: "/tmp/ready-for-agent.db",
      }),
    ).toEqual(forgeTokens)
  })
})
