import { Effect } from "effect"
import {
  AZURE_DEVOPS_PAT_ENV_VAR,
  splitAzureDevOpsProjectPath,
} from "@ready-for-agent/azure-devops-service"
import { DbService, type RepositoryRecord } from "@ready-for-agent/db-service"
import { githubCliLoginRemedy } from "@ready-for-agent/github-service"
import { GitLabService } from "@ready-for-agent/gitlab-service"
import {
  LINEAR_API_KEY_CREATION_URL,
  LINEAR_API_KEY_ENV_VAR,
} from "@ready-for-agent/linear-service"
import { activateRepositoryPolling } from "./issue-polling.js"

/**
 * `forge` is untyped external data here (sourced from the persisted
 * Repository row via `DbService`). Every switch below falls back to the
 * historical GitHub-first default for any unrecognized value.
 */
export type Repository = {
  id: string
  forge: string
  forgeHost: string
  projectPath: string
  issueTracker?: string
}

/** Published operator list of minimum Forge token scopes per lifecycle step. */
const FORGE_TOKEN_SCOPES_DOC_URL =
  "https://github.com/berenddeboer/ready-for-agent/blob/main/docs/forge-token-scopes.md"

/** Instance-correct GitLab personal access token creation page. */
const gitlabTokenCreationUrl = (repository: Repository) => {
  const url = new URL(
    `https://${repository.forgeHost}/-/user_settings/personal_access_tokens`,
  )
  url.searchParams.set("name", `rfa - ${repository.projectPath}`)
  url.searchParams.set(
    "description",
    `Ready For Agent token for ${repository.forgeHost}/${repository.projectPath}. Minimum scopes: ${FORGE_TOKEN_SCOPES_DOC_URL}`,
  )
  url.searchParams.set("scopes", "api,write_repository")
  return url.toString()
}

/** Organization-scoped Azure DevOps personal access token creation page. */
const azureDevOpsTokenCreationUrl = (repository: Repository) => {
  const organization =
    splitAzureDevOpsProjectPath(repository.projectPath)?.organization ?? ""
  return `https://dev.azure.com/${organization}/_usersSettings/tokens`
}

const credentialSetup = (repository: Repository) => {
  switch (repository.forge) {
    case "gitlab":
      return {
        setupInstructions: `Run \`glab auth login --hostname ${repository.forgeHost}\` on the Harness host, or restart the Harness with GITLAB_TOKEN set.`,
        tokenCreationUrl: gitlabTokenCreationUrl(repository),
      }
    case "azure-devops":
      return {
        setupInstructions: `Restart the Harness with ${AZURE_DEVOPS_PAT_ENV_VAR} set to a personal access token.`,
        tokenCreationUrl: azureDevOpsTokenCreationUrl(repository),
      }
    default:
      return {
        setupInstructions: githubCliLoginRemedy(),
        tokenCreationUrl: null,
      }
  }
}

export const linearCredential = (configured: boolean) => ({
  configured,
  setupInstructions: `Restart the Harness with ${LINEAR_API_KEY_ENV_VAR} set to a personal API key.`,
  creationUrl: LINEAR_API_KEY_CREATION_URL,
})

export const hasLinearAmbientCredential = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean => {
  const value = environment[LINEAR_API_KEY_ENV_VAR]
  return typeof value === "string" && value.trim() !== ""
}

export const repositoryCredential = (
  repository: Repository,
  configured: boolean | null,
) => ({
  repositoryId: repository.id,
  // GitHub always uses the GitHub CLI login, whose failures are reported by
  // `githubConnection`. A value saved by an earlier version says nothing.
  configured: repository.forge === "github" ? true : configured,
  ...credentialSetup(repository),
})

/**
 * Whether the ambient `AZURE_DEVOPS_EXT_PAT` env var resolves. Azure DevOps
 * has no `az`-CLI shellout convention in this codebase (PAT-only auth,
 * unlike GitLab's `glab`), so this is a direct env var check.
 */
const hasAzureDevOpsAmbientCredential = (): boolean => {
  const value = process.env[AZURE_DEVOPS_PAT_ENV_VAR]
  return typeof value === "string" && value.trim() !== ""
}

/**
 * Check whether Issue Polling has a Forge credential for this Repository, and
 * save the result that Repos displays.
 */
export const checkRepositoryCredential = Effect.fn(
  "graphql-api.checkRepositoryCredential",
)(function* (repository: RepositoryRecord) {
  let configured: boolean
  switch (repository.forge) {
    case "gitlab":
      configured = yield* (yield* GitLabService).hasAmbientCredentials(
        repository,
      )
      break
    case "azure-devops":
      configured = hasAzureDevOpsAmbientCredential()
      break
    // A GitHub operation resolves the GitHub CLI login and reports its failure.
    default:
      configured = true
  }
  const db = yield* DbService
  yield* db.saveRepositoryCredential(repository, configured).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not save Repository credential details", {
        repositoryId: repository.id,
        error,
      }),
    ),
  )
  return configured
})

/** Activate durable Issue Polling only when this repository has credentials. */
export const activatePollingIfCredentialed = Effect.fn(
  "graphql-api.activatePollingIfCredentialed",
)(function* (repository: RepositoryRecord) {
  const forgeCredentialed = yield* checkRepositoryCredential(repository)
  const credentialed =
    repository.issueTracker === "linear"
      ? hasLinearAmbientCredential()
      : forgeCredentialed
  if (credentialed) {
    yield* activateRepositoryPolling(repository.id)
  }
})
