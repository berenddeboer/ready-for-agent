/**
 * Control surface between Playwright steps (node) and the live-Harness
 * supervisor (bun).
 *
 * Two things a rendered Settings test needs that a plain `webServer` cannot
 * give it (issue #838):
 *
 * 1. **Legacy stored settings.** A model left over from another provider mode
 *    can no longer be written through GraphQL — that is the behavior under
 *    test — so it must be seeded straight into the Harness database.
 * 2. **A Harness restart.** Provider mode and the Agent Model catalog are
 *    cached indefinitely in the browser; only a restart proves Settings
 *    re-fetches them instead of serving what it learned before.
 *
 * Both are file-based so the step process never needs `bun:sqlite` or a
 * handle on the server process: steps drop a request in the control directory
 * and the supervisor (which owns the database and the child process) performs
 * it. The supervisor publishes its paths in a per-worker state file
 * (`.live-harness-state.<index>.json`) so isolated Playwright workers do not
 * share one Harness (issue #1000).
 */

import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  liveHarnessStateFileName,
  resolvePlaywrightParallelIndex,
} from "./live-harness-worker.ts"

const supportDir = dirname(fileURLToPath(import.meta.url))

/**
 * Supervisor writes this path with an explicit worker index. Step-side
 * callers omit the index and must use Playwright's parallel slot so a
 * leaked `E2E_HARNESS_WORKER_INDEX` cannot redirect seeds/restarts.
 */
export const liveHarnessStateFilePath = (
  workerIndex = resolvePlaywrightParallelIndex(),
): string => resolve(supportDir, `../${liveHarnessStateFileName(workerIndex)}`)

export type LiveHarnessState = {
  /** Isolated SQLite database the Harness process is using. */
  readonly dbPath: string
  /** Directory holding the request/among-processes control files. */
  readonly controlDir: string
}

/** Claude readiness the fake `claude` binary reports on `auth status`. */
export type FakeClaudeMode = "firstParty" | "unauthenticated"

export const CONTROL_FILES = {
  awsConfig: "aws-config",
  /** "0" starts the Harness as without `--experimental` from the next start. */
  experimental: "experimental",
  /** Current {@link FakeClaudeMode}, read by the fake CLI on every probe. */
  claudeMode: "claude-mode",
  /**
   * V2 `GET /api/model` JSON served by the fake OpenCode CLI. The supervisor
   * seeds a baseline catalog; steps may replace it while the Harness stays
   * running. `opencode models --verbose` is unsupported and must fail.
   */
  opencodeModels: "opencode-models",
  /** SQL applied against the stopped Harness database before the next start. */
  seedSql: "seed.sql",
  /** Presence requests a restart; the supervisor deletes it when it starts. */
  restart: "restart",
  /** Monotonic child-process generation, bumped after each spawn. */
  generation: "generation",
  /** Replies the fake GitHub gives in UI-history runs (`fake-github.ts`). */
  fakeGitHub: "fake-github.json",
  /** One JSON line per request the fake GitHub received or settled. */
  fakeGitHubLog: "fake-github.log",
} as const

export type FakeOpencodeCatalogModel = {
  /** Catalog model identity. May contain slashes. Not the provider wire id. */
  readonly id: string
  readonly providerID: string
  readonly name: string
  readonly thinkingLevels: readonly string[]
}

/** Stdout for the fake CLI's `api get /api/model` response. */
export const fakeOpencodeModelCatalog = (
  models: readonly FakeOpencodeCatalogModel[],
): string =>
  `${JSON.stringify({
    location: { directory: "e2e" },
    data: models.map((model) => ({
      id: model.id,
      modelID: model.id,
      providerID: model.providerID,
      name: model.name,
      enabled: true,
      variants: model.thinkingLevels.map((id) => ({ id })),
    })),
  })}\n`

/** Split an executable `provider/model` id on the first slash. */
export const splitExecutableOpencodeModelId = (
  executableId: string,
): { readonly providerID: string; readonly id: string } => {
  const slash = executableId.indexOf("/")
  return {
    providerID: executableId.slice(0, slash),
    id: executableId.slice(slash + 1),
  }
}

export const readLiveHarnessState = (): LiveHarnessState =>
  JSON.parse(
    readFileSync(liveHarnessStateFilePath(), "utf8"),
  ) as LiveHarnessState

export const controlFilePath = (
  state: LiveHarnessState,
  file: (typeof CONTROL_FILES)[keyof typeof CONTROL_FILES],
): string => join(state.controlDir, file)

export const readGeneration = (state: LiveHarnessState): number => {
  try {
    return Number(
      readFileSync(controlFilePath(state, CONTROL_FILES.generation), "utf8"),
    )
  } catch {
    return 0
  }
}

export const writeControlFile = (
  state: LiveHarnessState,
  file: (typeof CONTROL_FILES)[keyof typeof CONTROL_FILES],
  contents: string,
): void => {
  writeFileSync(controlFilePath(state, file), contents)
}
