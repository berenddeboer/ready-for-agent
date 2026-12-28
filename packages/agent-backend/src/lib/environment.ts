/**
 * Harness operational names that must never reach repository-controlled child
 * processes. The KEYMAXXER names are no longer used, but an operator who
 * upgraded may still export them, including a vault master key.
 */
export const HARNESS_OWNED_ENVIRONMENT_NAMES = [
  "SQLITE_DATABASE_PATH",
  "KEYMAXXER_SIDECAR_URL",
  "KEYMAXXER_SIDECAR_PORT",
  "KEYMAXXER_ENABLED",
  "KEYMAXXER_MASTER_KEY",
  "KEYMAXXER_APPROVE",
  "READY_FOR_AGENT_GRAPHQL_URL",
] as const

const harnessOwnedEnvironmentNameSet = new Set<string>(
  HARNESS_OWNED_ENVIRONMENT_NAMES,
)

const isHarnessOwnedEnvironmentName = (name: string) =>
  harnessOwnedEnvironmentNameSet.has(name)

/** Inherit the process environment without the Harness's own names. */
export const sanitizeInheritedEnvironment = (
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !isHarnessOwnedEnvironmentName(entry[0]),
    ),
  )
