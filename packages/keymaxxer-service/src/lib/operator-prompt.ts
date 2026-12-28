import { spawn } from "node:child_process"

/** Sidecar path, next to `mcp`, that reports the prompt waiting for an answer. */
export const WAITING_PROMPT_PATH = "waiting-prompt"

const FORGE_PROVIDERS = new Set(["github", "gitlab", "azure-devops"])

/**
 * A path on one line, optionally after a host and port. Control and invisible
 * characters are refused because an agent can suggest a new secret's account.
 */
const REPOSITORY_PATH = /^[^/\p{C}\p{Zl}\p{Zp}]+(?:\/[^/\p{C}\p{Zl}\p{Zp}]+)+$/u

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/** The repository a secret belongs to, if its metadata names one. */
export const repositoryOfSecret = (secret: {
  readonly provider?: unknown
  readonly account?: unknown
}): string | undefined =>
  typeof secret.provider === "string" &&
  FORGE_PROVIDERS.has(secret.provider.toLowerCase()) &&
  typeof secret.account === "string" &&
  REPOSITORY_PATH.test(secret.account)
    ? secret.account
    : undefined

/** Repository per secret name, from the text of a `keymaxxer_list` result. */
export const secretRepositories = (
  listText: string,
): ReadonlyMap<string, string> => {
  const repositories = new Map<string, string>()
  let secrets: unknown
  try {
    secrets = JSON.parse(listText)
  } catch {
    return repositories
  }
  if (!Array.isArray(secrets)) return repositories
  for (const secret of secrets) {
    if (!isRecord(secret) || typeof secret.name !== "string") continue
    const repository = repositoryOfSecret(secret)
    if (repository !== undefined) repositories.set(secret.name, repository)
  }
  return repositories
}

const promptMessage = (action: string, repository?: string) =>
  `Keymaxxer is waiting for you to ${action}${
    repository === undefined ? "" : ` for ${repository}`
  }. Answer its prompt on your desktop; other commands that need a secret wait until you do.`

export const UNLOCK_PROMPT_MESSAGE = promptMessage("unlock the vault")

export const addSecretPromptMessage = (repository?: string) =>
  promptMessage("add a secret", repository)

/** Names the repository only when every secret that has one agrees on it. */
export const approvalPromptMessage = (
  secrets: unknown,
  repositories: ReadonlyMap<string, string>,
) => {
  const names = new Set(
    (Array.isArray(secrets) ? secrets : []).flatMap(
      (secret) => repositories.get(secret) ?? [],
    ),
  )
  return promptMessage(
    "approve a command",
    names.size === 1 ? [...names][0] : undefined,
  )
}

const NOTIFICATION_TITLE = "Ready for Agent"

/** Linux notification servers may read the body as markup. */
const escapeMarkup = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** Keymaxxer itself only has prompts for Linux and macOS. */
export const desktopNotificationCommand = (
  platform: string,
  message: string,
): readonly [string, ...string[]] | undefined => {
  if (platform === "linux") {
    return [
      "notify-send",
      "--app-name",
      NOTIFICATION_TITLE,
      "Keymaxxer",
      escapeMarkup(message),
    ]
  }
  if (platform === "darwin") {
    return [
      "osascript",
      "-e",
      "on run argv",
      "-e",
      `display notification (item 1 of argv) with title "${NOTIFICATION_TITLE}"`,
      "-e",
      "end run",
      message,
    ]
  }
  return undefined
}

/** Best effort: the Harness shows the same message without it. */
export const notifyDesktop = (message: string): void => {
  const command = desktopNotificationCommand(process.platform, message)
  if (command === undefined) return
  const [file, ...args] = command
  const failed = (error: unknown) =>
    console.error(
      `[facade] desktop notification failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  try {
    const child = spawn(file, args, { stdio: "ignore" })
    child.on("error", failed)
    child.unref()
  } catch (error) {
    failed(error)
  }
}
