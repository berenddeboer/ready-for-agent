import { Data, type Duration, Effect } from "effect"
import {
  AZURE_DEVOPS_PAT_ENV_VAR,
  azureDevOpsVaultAccount,
} from "@ready-for-agent/azure-devops-service"
import {
  DbService,
  type RepositoryCredentialDetails,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import {
  GitLabService,
  gitlabVaultAccount,
} from "@ready-for-agent/gitlab-service"
import {
  KeymaxxerService,
  type KeymaxxerServiceShape,
  findGitHubToken,
  githubCredentialLabel,
  githubTokenSecretName,
  keymaxxerError,
} from "@ready-for-agent/keymaxxer-service"
import {
  LINEAR_API_KEY_CREATION_URL,
  LINEAR_API_KEY_ENV_VAR,
  LINEAR_API_KEY_SECRET_NAME,
  LINEAR_VAULT_ACCOUNT,
  LINEAR_VAULT_PROVIDER,
} from "@ready-for-agent/linear-service"
import { activateRepositoryPolling } from "./issue-polling.js"

/**
 * `forge` is untyped external data here (sourced from the persisted
 * Repository row via `DbService`, not the narrower literal union used by
 * `LocalRepository`/`AgentTurnForgeRepository`). Every switch below lists all
 * three known Forges explicitly and falls back to the historical
 * GitHub-first default for any unrecognized value, rather than relying on a
 * compile-time exhaustiveness check that plain `string` cannot provide.
 */
export type Repository = {
  id: string
  forge: string
  forgeHost: string
  projectPath: string
  issueTracker?: string
}

export class RepositoryCredentialError extends Data.TaggedError(
  "RepositoryCredentialError",
)<{ readonly message: string }> {}

/** Published operator list of minimum Forge token scopes per lifecycle step. */
const FORGE_TOKEN_SCOPES_DOC_URL =
  "https://github.com/berenddeboer/ready-for-agent/blob/main/docs/forge-token-scopes.md"

export { githubTokenSecretName }

/** Suggested Keymaxxer secret name: `GITLAB_TOKEN_<HOST>_<PATH>`. */
export const gitlabTokenSecretName = (repository: Repository) =>
  `GITLAB_TOKEN_${repository.forgeHost}_${repository.projectPath}`
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toUpperCase()

/** Suggested Keymaxxer secret name: `AZURE_DEVOPS_TOKEN_<ORG>_<PROJECT>`. */
export const azureDevOpsTokenSecretName = (repository: Repository) =>
  `AZURE_DEVOPS_TOKEN_${repository.projectPath}`
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toUpperCase()

const tokenSecretName = (repository: Repository) => {
  switch (repository.forge) {
    case "gitlab":
      return gitlabTokenSecretName(repository)
    case "azure-devops":
      return azureDevOpsTokenSecretName(repository)
    // "github" and any unrecognized/legacy forge value both preserve the
    // historical GitHub-first fallback (`Repository.forge` is untyped
    // external data here, so this default cannot be a compile-time
    // exhaustiveness check the way the narrower literal-union forge types are).
    default:
      return githubTokenSecretName(repository)
  }
}

const githubTokenCreationUrl = (repository: Repository) => {
  const [owner = "", name = ""] = repository.projectPath.split("/")
  const url = new URL("https://github.com/settings/personal-access-tokens/new")
  url.searchParams.set("name", `rfa - ${name}`)
  url.searchParams.set(
    "description",
    `Ready For Agent token for ${repository.projectPath}. Minimum scopes: ${FORGE_TOKEN_SCOPES_DOC_URL}`,
  )
  url.searchParams.set("target_name", owner)
  url.searchParams.set("expires_in", "90")
  url.searchParams.set("issues", "write")
  url.searchParams.set("contents", "write")
  url.searchParams.set("pull_requests", "write")
  // Actions write enables workflow reruns and job-log reads. Workflows write
  // is a separate permission required to push `.github/workflows/**`.
  // Commit statuses help with CI visibility. Per-check CheckRun nodes need Checks
  // API access, which fine-grained PATs cannot grant, so that 403 is expected:
  // status reads fall back to Actions jobs (docs/forge-token-scopes.md).
  url.searchParams.set("actions", "write")
  url.searchParams.set("workflows", "write")
  url.searchParams.set("statuses", "read")
  return url.toString()
}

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
  const [organization = ""] = repository.projectPath.split("/")
  return `https://dev.azure.com/${organization}/_usersSettings/tokens`
}

const tokenCreationUrl = (repository: Repository) => {
  switch (repository.forge) {
    case "gitlab":
      return gitlabTokenCreationUrl(repository)
    case "azure-devops":
      return azureDevOpsTokenCreationUrl(repository)
    default:
      return githubTokenCreationUrl(repository)
  }
}

export const linearCredential = (
  existingToken: string | null,
  configured = existingToken !== null,
) => ({
  configured,
  secretName: existingToken ?? LINEAR_API_KEY_SECRET_NAME,
  creationUrl: LINEAR_API_KEY_CREATION_URL,
})

export const hasLinearAmbientCredential = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean => {
  const value = environment[LINEAR_API_KEY_ENV_VAR]
  return typeof value === "string" && value.trim() !== ""
}

const linearHasCredential = (
  keymaxxer: KeymaxxerServiceShape,
  metadataTimeout?: Duration.Duration,
): Effect.Effect<boolean> => {
  if (keymaxxer.enabled === false) {
    return Effect.succeed(hasLinearAmbientCredential())
  }
  return probeVaultSecret(
    keymaxxer,
    { provider: LINEAR_VAULT_PROVIDER, account: LINEAR_VAULT_ACCOUNT },
    metadataTimeout,
  ).pipe(
    Effect.map((probe) =>
      probe.kind === "secret" ? true : hasLinearAmbientCredential(),
    ),
  )
}

export const repositoryCredential = (
  repository: Repository,
  existingToken: string | null,
  configured: boolean | null = existingToken !== null,
) => ({
  repositoryId: repository.id,
  configured:
    repository.forge === "github" &&
    existingToken !== null &&
    existingToken !== githubTokenSecretName(repository)
      ? false
      : configured,
  // Field names are historical (GitHub-first) but hold the active Forge's
  // suggested or configured vault secret name and creation URL.
  githubTokenSecretName:
    repository.forge === "github"
      ? githubTokenSecretName(repository)
      : (existingToken ?? tokenSecretName(repository)),
  githubTokenCreationUrl: tokenCreationUrl(repository),
})

/**
 * Bound a GraphQL-facing Keymaxxer metadata effect.
 *
 * This is a **client-side** wait bound: the GraphQL fiber fails with an
 * actionable error so the Harness UI unblocks. The underlying MCP/`tryPromise`
 * Keymaxxer call is not aborted, so the Sidecar dialog lane may still be
 * occupied until the operator dismisses the dialog or Keymaxxer returns.
 * Plumbing AbortSignal through the HTTP MCP client is a separate change.
 */
export const withKeymaxxerMetadataTimeout = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  timeout: Duration.Duration,
  operation = "metadata",
): Effect.Effect<A, E | ReturnType<typeof keymaxxerError>, R> =>
  effect.pipe(
    Effect.timeout(timeout),
    Effect.catchTag("TimeoutError", () =>
      Effect.fail(
        keymaxxerError(
          operation,
          "Keymaxxer did not respond in time (waiting for vault unlock or secret-use approval)",
        ),
      ),
    ),
  )

/**
 * Whether the ambient `AZURE_DEVOPS_EXT_PAT` env var resolves. Azure DevOps
 * has no `az`-CLI shellout convention in this codebase (PAT-only auth,
 * unlike GitLab's `glab`), so this is a direct env var check.
 */
export const hasAzureDevOpsAmbientCredential = (): boolean => {
  const value = process.env[AZURE_DEVOPS_PAT_ENV_VAR]
  return typeof value === "string" && value.trim() !== ""
}

/** Distinguish a clean vault miss from Keymaxxer unavailable (see below). */
type VaultProbe =
  | { readonly kind: "secret"; readonly name: string }
  | { readonly kind: "miss" }
  | { readonly kind: "unavailable" }

const probeVaultSecret = (
  keymaxxer: KeymaxxerServiceShape,
  input: { readonly provider: string; readonly account: string },
  metadataTimeout: Duration.Duration | undefined,
): Effect.Effect<VaultProbe> => {
  const lookup =
    input.provider === "github"
      ? findGitHubToken(keymaxxer, input.account)
      : keymaxxer.findSecret(input)
  const timedLookup =
    metadataTimeout === undefined
      ? lookup
      : withKeymaxxerMetadataTimeout(lookup, metadataTimeout, "findSecret")
  return timedLookup.pipe(
    Effect.map(
      (name): VaultProbe =>
        name === null ? { kind: "miss" } : { kind: "secret", name },
    ),
    Effect.catchTag(
      "KeymaxxerError",
      (): Effect.Effect<VaultProbe> => Effect.succeed({ kind: "unavailable" }),
    ),
  )
}

const vaultSecretInput = (repository: Repository) => {
  switch (repository.forge) {
    case "gitlab":
      return { provider: "gitlab", account: gitlabVaultAccount(repository) }
    case "azure-devops":
      return {
        provider: "azure-devops",
        account: azureDevOpsVaultAccount(repository),
      }
    default:
      return { provider: "github", account: repository.projectPath }
  }
}

/** Null when Keymaxxer cannot answer, which is not a confirmed miss. */
const observeCredential = Effect.fn("graphql-api.observeCredential")(function* (
  repository: Repository,
  metadataTimeout: Duration.Duration | undefined,
) {
  const keymaxxer = yield* KeymaxxerService
  if (keymaxxer.enabled !== false) {
    const probe = yield* probeVaultSecret(
      keymaxxer,
      vaultSecretInput(repository),
      metadataTimeout,
    )
    if (repository.forge === "github" && probe.kind !== "secret") {
      yield* Effect.logWarning(
        `${probe.kind === "miss" ? "Missing Keymaxxer secret" : "Keymaxxer lookup failed for"} ${githubCredentialLabel(repository.projectPath)}.`,
      )
    }
    if (probe.kind === "unavailable") return null
    if (probe.kind === "secret") {
      return {
        configured: true,
        secretName: probe.name,
      } satisfies RepositoryCredentialDetails
    }
  }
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
    // GitHub uses ambient `gh` only when Keymaxxer is disabled. A clean vault
    // miss is not credentialed.
    default:
      configured = keymaxxer.enabled === false
  }
  return { configured, secretName: null } satisfies RepositoryCredentialDetails
})

/**
 * Check whether Issue Polling has a Forge credential for this Repository, and
 * save the details Repos displays. When Keymaxxer cannot answer, the saved
 * details stay and the Repository counts as credentialed, so an outage does
 * not end polling and the next poll checks again.
 */
export const checkRepositoryCredential = Effect.fn(
  "graphql-api.checkRepositoryCredential",
)(function* (
  repository: RepositoryRecord,
  options?: { readonly metadataTimeout?: Duration.Duration },
) {
  const details = yield* observeCredential(repository, options?.metadataTimeout)
  if (details === null) return true
  const db = yield* DbService
  yield* db
    .saveRepositoryCredential(repository, details, { ifUnchanged: true })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not save Repository credential details", {
          repositoryId: repository.id,
          error,
        }),
      ),
    )
  return details.configured
})

/** Activate durable Issue Polling only when this repository has credentials. */
export const activatePollingIfCredentialed = Effect.fn(
  "graphql-api.activatePollingIfCredentialed",
)(function* (
  repository: RepositoryRecord,
  options?: { readonly metadataTimeout?: Duration.Duration },
) {
  const keymaxxer = yield* KeymaxxerService
  const [forgeCredentialed, trackerCredentialed] = yield* Effect.all(
    [
      checkRepositoryCredential(repository, options),
      repository.issueTracker === "linear"
        ? linearHasCredential(keymaxxer, options?.metadataTimeout)
        : Effect.succeed(null),
    ],
    { concurrency: "unbounded" },
  )
  if (trackerCredentialed ?? forgeCredentialed) {
    yield* activateRepositoryPolling(repository.id)
  }
})

/** Save details from completed token setup, then start Issue Polling. */
export const completeTokenSetup = Effect.fn("graphql-api.completeTokenSetup")(
  function* (repository: RepositoryRecord, secretName: string) {
    const db = yield* DbService
    yield* db
      .saveRepositoryCredential(repository, { configured: true, secretName })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not save Repository credential details", {
            repositoryId: repository.id,
            error,
          }),
        ),
      )
    yield* activateRepositoryPolling(repository.id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Automatic Repository polling was not activated", {
          repositoryId: repository.id,
          error,
        }),
      ),
    )
    return repositoryCredential(repository, secretName)
  },
)
