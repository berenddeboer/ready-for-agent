import type { AzureDevOpsRepository } from "@ready-for-agent/azure-devops-service"
import type { GitHubRepository } from "@ready-for-agent/github-service"
import type { GitLabRepository } from "@ready-for-agent/gitlab-service"
import type { Forge } from "@ready-for-agent/lifecycle-model"

/**
 * Human-readable Forge name for operator-facing messages. Exhaustive over
 * the three Forges so a new Forge fails to compile here instead of silently
 * mislabeling itself as one of the other two.
 */
export const forgeDisplayName = (forge: Forge): string => {
  switch (forge) {
    case "github":
      return "GitHub"
    case "gitlab":
      return "GitLab"
    case "azure-devops":
      return "Azure DevOps"
    default: {
      const _exhaustive: never = forge
      return _exhaustive
    }
  }
}

export type AgentTurnForgeRepository = {
  readonly forge: Forge
  readonly forgeHost: string
  readonly projectPath: string
}

const forgeRepositoryIdentity = (
  repository: AgentTurnForgeRepository,
): {
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
} => ({
  forge: repository.forge,
  forgeHost: repository.forgeHost,
  projectPath: repository.projectPath,
})

export const toGitHubRepository = (
  repository: AgentTurnForgeRepository,
): GitHubRepository => forgeRepositoryIdentity(repository)

export const toGitLabRepository = (
  repository: AgentTurnForgeRepository,
): GitLabRepository => forgeRepositoryIdentity(repository)

export const toAzureDevOpsRepository = (
  repository: AgentTurnForgeRepository,
): AzureDevOpsRepository => forgeRepositoryIdentity(repository)

/**
 * Git must not fall back to an SSH key or stored login of another account, so
 * the guidance names the one helper that uses the GitHub CLI login, and keeps
 * the operator's URL rewrites from turning the address into an SSH one.
 */
const agentTurnGitHubCredentialGuidance = (
  repository: AgentTurnForgeRepository,
  accessScope: string,
): string => {
  const url = `https://${repository.forgeHost}/${repository.projectPath}.git`
  return [
    `Use the gh CLI with its existing login for any ${accessScope}. Do not sign in, switch accounts or print the token.`,
    `Fetch from and push to GitHub with that same login: run \`git -c credential.helper= -c 'credential.helper=!gh auth git-credential' -c url.${url}.insteadOf=${url} -c url.${url}.pushInsteadOf=${url} <command> ${url} <refspec>\` instead of using origin's own address.`,
  ].join(" ")
}

/**
 * Forge-selected credential and tool guidance for lifecycle Agent Turns.
 * GitLab guidance uses host-scoped glab. Azure DevOps has no CLI convention
 * here, so it uses the REST API with the PAT as HTTP Basic auth. Both exclude
 * the GitHub CLI so the Turn cannot silently target the wrong Forge.
 */
export const agentTurnForgeCredentialGuidance = (
  repository: AgentTurnForgeRepository,
  accessScope: string,
): string => {
  const target = `https://${repository.forgeHost}/${repository.projectPath}`
  switch (repository.forge) {
    case "github":
      return agentTurnGitHubCredentialGuidance(repository, accessScope)
    case "azure-devops":
      return `For any ${accessScope}, use the ambient AZURE_DEVOPS_EXT_PAT environment variable as HTTP Basic auth (empty username, the PAT as password) against the Azure DevOps REST API for ${target}.`
    case "gitlab":
      return `For any ${accessScope}, use the glab CLI authenticated for ${repository.forgeHost} and target ${target}.`
    default: {
      const _exhaustive: never = repository.forge
      return _exhaustive
    }
  }
}
