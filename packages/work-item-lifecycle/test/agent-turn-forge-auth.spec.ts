import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentTurnForgeCredentialGuidance } from "../src/index.js"
import { describe, expect, it } from "bun:test"

describe("agentTurnForgeCredentialGuidance", () => {
  it("guides GitHub turns to the operator's GitHub CLI login for gh and Git", () => {
    const guidance = agentTurnForgeCredentialGuidance(
      {
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
      },
      "GitHub CLI or API access",
    )
    expect(guidance).toContain(
      "Use the gh CLI with its existing login for any GitHub CLI or API access.",
    )
    expect(guidance).toContain("!gh auth git-credential")
    expect(guidance).toContain("https://github.com/acme/widgets.git")
  })

  it("gives GitHub turns a Git command that ignores the operator's URL rewrites", async () => {
    // Nothing listens there, so Git only reports the address it tried.
    const forgeHost = "localhost:1"
    const guidance = agentTurnForgeCredentialGuidance(
      { forge: "github", forgeHost, projectPath: "acme/widgets" },
      "GitHub CLI or API access",
    )
    const command = /`(git [^`]+)`/.exec(guidance)?.[1] ?? ""
    const home = await mkdtemp(join(tmpdir(), "rfa-turn-git-"))
    try {
      await writeFile(
        join(home, ".gitconfig"),
        `[url "git@${forgeHost}:"]
  insteadOf = https://${forgeHost}/
  pushInsteadOf = https://${forgeHost}/
`,
      )
      const run = async (script: string) => {
        const child = Bun.spawn(["sh", "-c", script], {
          cwd: home,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_SSH_COMMAND: "echo used-ssh >&2; false",
          },
          stdout: "ignore",
          stderr: "pipe",
        })
        return new Response(child.stderr).text()
      }
      await run(
        "git init -q . && git -c user.name=T -c user.email=t@example.com -c commit.gpgsign=false commit -q --allow-empty -m x",
      )
      for (const subcommand of ["fetch", "push"]) {
        const output = await run(
          command
            .replace("<command>", subcommand)
            .replace("<refspec>", "HEAD:refs/heads/x"),
        )
        expect(output).not.toContain("used-ssh")
        expect(output).toContain(`https://${forgeHost}/acme/widgets.git`)
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("guides GitLab turns to host-authenticated glab and never curl or gh", () => {
    const guidance = agentTurnForgeCredentialGuidance(
      {
        forge: "gitlab",
        forgeHost: "git.drupalcode.org",
        projectPath: "project/oauth_client",
      },
      "GitLab Issue or API access",
    )
    expect(guidance).toContain("glab")
    expect(guidance).toContain(
      "https://git.drupalcode.org/project/oauth_client",
    )
    expect(guidance).not.toContain("curl")
    expect(guidance).not.toMatch(/\bgh\b/i)
  })

  it("guides Azure DevOps turns to the REST API with AZURE_DEVOPS_EXT_PAT", () => {
    const guidance = agentTurnForgeCredentialGuidance(
      {
        forge: "azure-devops",
        forgeHost: "dev.azure.com",
        projectPath: "acme/widgets",
      },
      "Azure DevOps work item or API access",
    )
    expect(guidance).toContain("AZURE_DEVOPS_EXT_PAT")
    expect(guidance).toContain("https://dev.azure.com/acme/widgets")
    expect(guidance).not.toMatch(/\bgh\b/i)
    expect(guidance).not.toMatch(/\bglab\b/i)
  })
})
