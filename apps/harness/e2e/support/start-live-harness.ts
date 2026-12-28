/**
 * Start the production-built Harness with a fresh isolated database.
 * When `E2E_HARNESS_WORKER_INDEX` is set (UI-history Playwright workers,
 * issue #1000), listen port, supervisor state file, database, and Keymaxxer
 * home / Sidecar are unique to that worker.
 * Production lifecycle owns migrations and Keymaxxer Sidecar coordination.
 *
 * CI / fixture mode: temporary HOME with the checked-in encrypted vault.
 * Local mode: developer's vault; does not copy over ~/.keymaxxer.
 * Vault-free mode (`KEYMAXXER_ENABLED=false`): no Keymaxxer Sidecar or vault
 * (used by `@no-backend` / `harness:e2e-no-backend`, issue #958, and by
 * `@ui-history` / `harness:e2e-ui-history`, issue #999).
 *
 * The Harness runs as a supervised child so scenarios can request a restart
 * and seed legacy rows against the stopped database (issue #838); see
 * `live-harness-control.ts` for the file protocol. A deterministic fake
 * `claude` binary is prepended to `PATH` so Claude Code readiness and its
 * Agent Model catalog are fixed for the run: no Anthropic login, no AWS call,
 * and no billable model is ever involved. `CLAUDE_CODE_USE_BEDROCK` is
 * explicitly removed so the Harness runs in first-party configuration mode.
 * Default mode also prepends a fake `opencode` whose catalog file can change
 * while the Harness stays running.
 *
 * `E2E_AGENT_BACKEND_MODE=no-opencode` strips ambient Agent Backend CLIs
 * (`opencode`, `grok`, `codex`, ambient `claude`) from the product PATH and
 * fails closed if they still resolve, except the controlled fake `claude`
 * (issue #958).
 */

import { type ChildProcess, spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { experimentalEnvironment } from "../../src/server/experimental.ts"
import {
  assertNoAmbientAgentCliOnProductPath,
  buildProductPath,
  resolveAgentBackendE2eMode,
} from "./agent-backend-path.ts"
import {
  type KeymaxxerE2ePolicy,
  fixtureVaultEnvOverrides,
  resolveKeymaxxerE2ePolicy,
  seedFixtureVaultHome,
} from "./keymaxxer-e2e-policy.ts"
import {
  CONTROL_FILES,
  type LiveHarnessState,
  fakeOpencodeModelCatalog,
  liveHarnessStateFilePath,
} from "./live-harness-control.ts"
import { liveHarnessSupervisorBindings } from "./live-harness-worker.ts"
import { Database } from "bun:sqlite"

const supportDir = dirname(fileURLToPath(import.meta.url))
const harnessRoot = resolve(supportDir, "../..")
const workerBindings = liveHarnessSupervisorBindings()
const port = workerBindings.port
const stateFile = liveHarnessStateFilePath(workerBindings.workerIndex)

// Fail fast, before creating any temp dir, fake CLI, or production-build
// check: a missing credential must never get far enough to touch the
// Harness, Sidecar, or Keymaxxer CLI (unless Keymaxxer is soft-disabled).
let keymaxxerPolicy: KeymaxxerE2ePolicy
let agentBackendMode: ReturnType<typeof resolveAgentBackendE2eMode>
try {
  keymaxxerPolicy = resolveKeymaxxerE2ePolicy()
  agentBackendMode = resolveAgentBackendE2eMode()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const runDir = mkdtempSync(join(tmpdir(), "ready-for-agent-e2e-harness-"))
const dbPath = join(runDir, "harness.db")
const controlDir = join(runDir, "control")
const binDir = join(runDir, "bin")
mkdirSync(controlDir, { recursive: true })
mkdirSync(binDir, { recursive: true })

const controlFile = (
  file: (typeof CONTROL_FILES)[keyof typeof CONTROL_FILES],
) => join(controlDir, file)

writeFileSync(controlFile(CONTROL_FILES.claudeMode), "firstParty")
writeFileSync(
  controlFile(CONTROL_FILES.opencodeModels),
  fakeOpencodeModelCatalog([
    {
      id: "test-model-a",
      providerID: "opencode",
      name: "Test Model A",
      thinkingLevels: ["low", "high"],
    },
  ]),
)

/**
 * Fake `claude` CLI. Only `auth status` matters for readiness and catalog:
 * first-party authenticated yields the adapter's static alias catalog, and
 * unauthenticated yields Claude Code Unavailable with no catalog. Agent Turns
 * are never run in these scenarios, so any other invocation is a loud failure
 * rather than a silent success.
 */
writeFileSync(
  join(binDir, "claude"),
  `#!/usr/bin/env bash
set -u
if [ "\${1-}" = "--version" ]; then
  echo "0.0.0-e2e-fake (Claude Code)"
  exit 0
fi
if [ "\${1-}" = "auth" ] && [ "\${2-}" = "status" ]; then
  mode="$(cat ${JSON.stringify(controlFile(CONTROL_FILES.claudeMode))} 2>/dev/null || echo firstParty)"
  if [ "$mode" = "unauthenticated" ]; then
    echo '{"loggedIn":false,"apiProvider":"firstParty"}'
    exit 1
  fi
  echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
  exit 0
fi
echo "e2e fake claude: unsupported invocation: $*" >&2
exit 1
`,
)
chmodSync(join(binDir, "claude"), 0o755)

/**
 * Fake `opencode` CLI. Catalog-only live scenarios mutate
 * {@link CONTROL_FILES.opencodeModels} while the Harness stays running.
 * A successful OpenCode catalog is reused until the Harness restarts.
 * Installed only in default mode: `no-opencode` must keep OpenCode absent.
 */
if (agentBackendMode === "default") {
  writeFileSync(
    join(binDir, "opencode"),
    `#!/usr/bin/env bash
set -u
if [ "\${1-}" = "--version" ]; then
  echo "0.0.0-e2e-fake (OpenCode)"
  exit 0
fi
if [ "\${1-}" = "models" ]; then
  echo "ERROR Unrecognized flag: --verbose in command opencode models" >&2
  exit 1
fi
if [ "\${1-}" = "serve" ]; then
  port=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--port" ]; then
      port="$arg"
    fi
    prev="$arg"
  done
  if [ -z "$port" ]; then
    echo "e2e fake opencode: serve requires --port" >&2
    exit 1
  fi
  export E2E_OPENCODE_PORT="$port"
  exec python3 -c 'import base64, os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
port = int(os.environ["E2E_OPENCODE_PORT"])
password = os.environ.get("OPENCODE_SERVER_PASSWORD", "")
config = os.environ.get("OPENCODE_CONFIG_CONTENT", "{}")
expected = "Basic " + base64.b64encode(("opencode:" + password).encode()).decode()
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Authorization", "") != expected or self.path.split("?", 1)[0] != "/api/config":
            self.send_response(401)
            self.end_headers()
            return
        body = config.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, fmt, *args):
        return
ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
'
fi
for arg in "$@"; do
  if [ "$arg" = "/api/plugin" ]; then
    echo '{"data":[{"id":"opencode.config.provider","state":{"status":"active"}}]}'
    exit 0
  fi
  if [ "$arg" = "/api/model" ]; then
    cat ${JSON.stringify(controlFile(CONTROL_FILES.opencodeModels))}
    exit 0
  fi
done
echo "e2e fake opencode: unsupported invocation: $*" >&2
exit 1
`,
  )
  chmodSync(join(binDir, "opencode"), 0o755)
}

/**
 * UI-history runs must not use the operator's `gh` login or reach GitHub.
 * A fake `gh` supplies a dummy token and `fake-github.ts` answers requests.
 */
const fakeGitHub = process.env.E2E_UI_HISTORY === "1"
if (fakeGitHub) {
  writeFileSync(
    join(binDir, "gh"),
    `#!/usr/bin/env bash
if [ "$*" = "auth token" ]; then
  echo "e2e-fake-token"
  exit 0
fi
echo "e2e fake gh: unsupported invocation: $*" >&2
exit 1
`,
  )
  chmodSync(join(binDir, "gh"), 0o755)
}

const productPath = buildProductPath({
  mode: agentBackendMode,
  fakeCliBinDir: binDir,
  ambientPath: process.env.PATH ?? "",
})
try {
  assertNoAmbientAgentCliOnProductPath({
    mode: agentBackendMode,
    productPath,
    fakeCliBinDir: binDir,
  })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}

const env: NodeJS.ProcessEnv = {
  ...process.env,
  AWS_CONFIG_FILE: controlFile(CONTROL_FILES.awsConfig),
  AWS_SHARED_CREDENTIALS_FILE: join(runDir, "empty-credentials"),
  PATH: productPath,
  SQLITE_DATABASE_PATH: dbPath,
  PORT: String(port),
  NO_BROWSER: "1",
  E2E_CONTROL_DIR: controlDir,
}
// First-party configuration mode: a stale Bedrock value must be visible as
// unavailable rather than accepted, and no AWS discovery may be attempted.
delete env.CLAUDE_CODE_USE_BEDROCK

if (keymaxxerPolicy.mode === "fixture") {
  const keymaxxerHome = join(runDir, "keymaxxer-home")
  seedFixtureVaultHome(keymaxxerHome)
  Object.assign(
    env,
    fixtureVaultEnvOverrides(keymaxxerHome, keymaxxerPolicy.masterKey),
  )
  // Fresh sidecar bound to the fixture vault — do not reuse a developer sidecar.
  delete env.KEYMAXXER_SIDECAR_URL
  // Ambient product soft-disable must not keep Keymaxxer off when vault e2e
  // intentionally selected fixture mode (master key wins in the policy).
  delete env.KEYMAXXER_ENABLED
} else if (keymaxxerPolicy.mode === "disabled") {
  // Soft-disable product Keymaxxer (same as overnight / packed smoke). Do not
  // seed a vault or reuse a developer sidecar.
  env.KEYMAXXER_ENABLED = "false"
  delete env.KEYMAXXER_SIDECAR_URL
  delete env.KEYMAXXER_MASTER_KEY
  delete env.E2E_KEYMAXXER_MASTER_KEY
}
// keymaxxerPolicy.mode === "interactive": leave the environment untouched so
// Keymaxxer uses the operator's ambient ~/.keymaxxer vault, prompts and all.

const serverEntry = resolve(harnessRoot, "server.ts")
const distServer = resolve(harnessRoot, "dist/server/server.js")
if (!existsSync(distServer)) {
  console.error(
    `Production build missing at ${distServer}. Run harness:build before e2e.`,
  )
  process.exit(1)
}

const state: LiveHarnessState = { dbPath, controlDir }
writeFileSync(stateFile, JSON.stringify(state))

let generation = 0
let child: ChildProcess | null = null
let stopping = false
let restarting = false

/** On unless a scenario turned it off, so most scenarios need no restart. */
const experimentalRequested = () => {
  const path = controlFile(CONTROL_FILES.experimental)
  return !existsSync(path) || readFileSync(path, "utf8") !== "0"
}

const startChild = () => {
  generation += 1
  child = spawn(
    process.execPath,
    [
      ...(fakeGitHub ? ["--preload", join(supportDir, "fake-github.ts")] : []),
      "--conditions",
      "@ready-for-agent/source",
      serverEntry,
    ],
    {
      cwd: harnessRoot,
      env: { ...env, ...experimentalEnvironment(experimentalRequested()) },
      stdio: "inherit",
    },
  )
  writeFileSync(controlFile(CONTROL_FILES.generation), String(generation))
  child.on("exit", (childCode, signal) => {
    if (stopping || restarting) {
      return
    }
    cleanup()
    if (signal) process.kill(process.pid, signal)
    process.exit(childCode ?? 1)
  })
}

const cleanup = () => {
  rmSync(runDir, { recursive: true, force: true })
  rmSync(stateFile, { force: true })
}

const stopChild = (signal: NodeJS.Signals = "SIGTERM") =>
  new Promise<void>((done) => {
    const current = child
    if (
      current === null ||
      current.exitCode !== null ||
      current.signalCode !== null
    ) {
      done()
      return
    }
    current.once("exit", () => done())
    current.kill(signal)
  })

/** Apply a scenario's seed SQL against the stopped Harness database. */
const applySeedSql = () => {
  const seedPath = controlFile(CONTROL_FILES.seedSql)
  if (!existsSync(seedPath)) {
    return
  }
  const sql = readFileSync(seedPath, "utf8")
  unlinkSync(seedPath)
  if (sql.trim().length === 0) {
    // A restart with nothing to seed (e.g. only the fake CLI changed).
    return
  }
  const db = new Database(dbPath)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
}

const pollRestartRequests = () => {
  const restartPath = controlFile(CONTROL_FILES.restart)
  return setInterval(() => {
    if (restarting || stopping || !existsSync(restartPath)) {
      return
    }
    restarting = true
    unlinkSync(restartPath)
    void stopChild()
      .then(() => {
        if (stopping) return
        applySeedSql()
        startChild()
      })
      .catch((error: unknown) => {
        console.error("live harness restart failed:", error)
        cleanup()
        process.exit(1)
      })
      .finally(() => {
        restarting = false
      })
  }, 100)
}

const shutdown = (signal: NodeJS.Signals) => {
  stopping = true
  // Otherwise the restart poll keeps the supervisor alive until Playwright
  // escalates to SIGKILL, even after the Harness has exited.
  clearInterval(restartPoll)
  void stopChild(signal).then(cleanup)
}
process.once("SIGINT", () => shutdown("SIGINT"))
process.once("SIGTERM", () => shutdown("SIGTERM"))

startChild()
const restartPoll = pollRestartRequests()
