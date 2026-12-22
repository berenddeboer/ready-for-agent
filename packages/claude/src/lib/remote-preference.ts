import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { runCliCapture } from "@ready-for-agent/agent-backend"
import { shouldUsePromptStdin } from "./build-args.js"
import { extractFirstJsonObject } from "./parse-auth-status.js"
import { resolveClaudeConfigDir } from "./session-store.js"
import { CLAUDE_BACKEND, type ClaudeTurn } from "./types.js"

export const usesClaudeAccount = (output: string) => {
  try {
    const status: unknown = JSON.parse(extractFirstJsonObject(output) ?? "")
    return (
      typeof status === "object" &&
      status !== null &&
      "loggedIn" in status &&
      status.loggedIn === true &&
      "apiProvider" in status &&
      status.apiProvider === "firstParty" &&
      "authMethod" in status &&
      status.authMethod === "claude.ai"
    )
  } catch {
    return false
  }
}

// Claude supports '*' anywhere in these URL patterns. Treat every other
// character literally, including "." in the loopback address.
const matchesUrl = (url: string, pattern: string) => {
  const parts = pattern.split("*")
  if (parts.length === 1) return url === pattern
  const first = parts.shift() ?? ""
  const last = parts.pop() ?? ""
  if (!url.startsWith(first) || !url.endsWith(last)) return false
  let offset = first.length
  for (const part of parts) {
    const index = url.indexOf(part, offset)
    if (index < 0) return false
    offset = index + part.length
  }
  return offset <= url.length - last.length
}

const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT"

const managedFiles = () => {
  const dir = "/etc/claude-code/managed-settings.d"
  const files = ["/etc/claude-code/managed-settings.json"]
  try {
    for (const file of readdirSync(dir)) {
      if (file.endsWith(".json") && !file.startsWith("."))
        files.push(join(dir, file))
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
  return files
}

/** Only explicit user opt-in can select interactive turns. Leave final policy,
 * login, workspace trust and Remote Control connection decisions to Claude. */
export const wantsRemoteControl = (
  { environment, cwd }: Pick<ClaudeTurn, "environment" | "cwd">,
  hookUrl?: () => string,
) => {
  if (
    typeof Bun === "undefined" ||
    !Bun.Terminal ||
    process.platform !== "linux" ||
    environment.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ||
    environment.CLAUDE_CODE_DISABLE_FEATURE_FLAGS ||
    environment.DISABLE_GROWTHBOOK
  )
    return false
  try {
    const config = resolveClaudeConfigDir({ env: environment })
    const user = join(config, "settings.json")
    let allowed: string[] | undefined
    for (const file of [
      user,
      join(cwd, ".claude", "settings.json"),
      join(cwd, ".claude", "settings.local.json"),
      ...managedFiles(),
    ]) {
      let settings: unknown
      try {
        settings = Bun.JSONC.parse(readFileSync(file, "utf8"))
      } catch (error) {
        if (file !== user && missing(error)) continue
        return false
      }
      if (!settings || typeof settings !== "object" || Array.isArray(settings))
        return false
      const preference =
        "remoteControlAtStartup" in settings
          ? settings.remoteControlAtStartup
          : undefined
      if (
        (file === user && preference !== true) ||
        preference === false ||
        ("disableRemoteControl" in settings &&
          settings.disableRemoteControl === true) ||
        ("disableAllHooks" in settings && settings.disableAllHooks === true) ||
        ("allowManagedHooksOnly" in settings &&
          settings.allowManagedHooksOnly === true) ||
        ("httpHookAllowedEnvVars" in settings &&
          Array.isArray(settings.httpHookAllowedEnvVars) &&
          !settings.httpHookAllowedEnvVars.includes("RFA_CLAUDE_HOOK_TOKEN"))
      )
        return false
      if ("allowedHttpHookUrls" in settings) {
        // Arrays merge across Claude settings scopes.
        if (!Array.isArray(settings.allowedHttpHookUrls)) return false
        allowed ??= []
        for (const pattern of settings.allowedHttpHookUrls) {
          if (typeof pattern === "string") allowed.push(pattern)
        }
      }
    }
    if (!allowed) return true
    if (!hookUrl || !allowed.length) return false
    const url = hookUrl()
    return allowed.some((pattern) => matchesUrl(url, pattern))
  } catch {
    return false
  }
}

/** Interactive turns depend on prompt IDs and the Interrupt hook (2.1.335).
 * Decide before delivering any prompt; older CLIs keep their print-mode path. */
export const canUseRemoteControl = (
  turn: ClaudeTurn,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  hookUrl: () => string,
) =>
  Effect.suspend(() => {
    if (shouldUsePromptStdin(turn) || !wantsRemoteControl(turn, hookUrl))
      return Effect.succeed(false)
    const probe = (args: string[]) =>
      runCliCapture({
        spawner,
        backend: CLAUDE_BACKEND,
        binary: turn.binary,
        args,
        cwd: turn.cwd,
        env: turn.environment,
        timeout: "5 seconds",
      })
    return Effect.all([probe(["auth", "status"]), probe(["--version"])], {
      concurrency: 2,
    }).pipe(
      Effect.map(([auth, version]) => {
        const installed = version.stdout.trim().split(/\s+/)[0]
        return (
          usesClaudeAccount(auth.stdout) &&
          installed !== undefined &&
          Bun.semver.satisfies(installed, ">=2.1.335")
        )
      }),
      Effect.catch(() => Effect.succeed(false)),
    )
  })
