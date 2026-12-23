import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { Claude, ClaudeRemoteControl } from "@ready-for-agent/claude"
import { DatabaseTest } from "@ready-for-agent/db/test"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import {
  type LifecycleStepContext,
  investigatePrStatusChecks,
  makeWorkItemId,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { describe, expect, spyOn, test } from "bun:test"

const STARTUP_MS = 30_000
const esc = String.fromCharCode(0x1b)
const colouredLog = [1, 2, 3, 4]
  .map((n) => `${esc}[36;1mtest ${n}${esc}[0m`)
  .join("\n")

// Claude drops ESC bytes from a prompt before reporting or recording it.
const fakeClaude = `#!${process.execPath}
import {appendFileSync,mkdirSync} from "node:fs"
const argv = process.argv.slice(2)
const arg = flag => argv[argv.indexOf(flag)+1]
if (argv[0] === "--version") { console.log("2.1.354 (Claude Code)"); process.exit() }
if (argv[0] === "auth") {
  console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",apiProvider:"firstParty"}))
  process.exit()
}
const session_id = arg("--resume")
appendFileSync("submissions", session_id+"\\n")
const sent = arg("--")
await Bun.write("prompt", sent)
const prompt = sent.replaceAll(String.fromCharCode(0x1b), "")
const {hooks} = JSON.parse(arg("--settings"))
const send = (hook_event_name, fields={}) => {
  const h = hooks[hook_event_name][0].hooks[0]
  return fetch(h.url, {method:"POST", headers:{
    Authorization:h.headers.Authorization.replace("$RFA_CLAUDE_HOOK_TOKEN",process.env.RFA_CLAUDE_HOOK_TOKEN),
    "Content-Type":"application/json"
  }, body:JSON.stringify({hook_event_name,session_id,prompt_id:"a",...fields})})
}
const config = process.env.CLAUDE_CONFIG_DIR
const status = status => Bun.write(config+"/sessions/"+process.pid+".json",
  JSON.stringify({pid:process.pid,sessionId:session_id,bridgeSessionId:"session_test",status,statusUpdatedAt:Date.now()}))
await status("busy")
if (process.env.TEST_CONFIRMATION === "hook") await send("UserPromptSubmit",{prompt})
else {
  mkdirSync(config+"/projects/checkout",{recursive:true})
  appendFileSync(config+"/projects/checkout/"+session_id+".jsonl",
    JSON.stringify({type:"user",promptId:"a",isSidechain:false,timestamp:new Date().toISOString(),message:{role:"user",content:prompt}})+"\\n")
}
await send("PreToolUse")
await Bun.write("working","")
while (!(await Bun.file("release").exists())) await Bun.sleep(10)
await send("Stop",{last_assistant_message:"READY_FOR_AGENT_RESULT: CHECKS_TRIGGERED"})
await status("idle")
setInterval(()=>{},10000)
`

/** Fires a still-armed startup deadline on demand; every other timer is real. */
const withStartupDeadline = async (
  run: (expire: () => void) => Promise<void>,
) => {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const armed = new Map<unknown, () => void>()
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const timer = realSet(handler, ms, ...args)
    if (ms === STARTUP_MS) armed.set(timer, () => handler(...args))
    return timer
  }) as typeof setTimeout)
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((
    timer: Parameters<typeof clearTimeout>[0],
  ) => {
    armed.delete(timer)
    realClear(timer)
  }) as typeof clearTimeout)
  try {
    await run(() => {
      for (const fire of Array.from(armed.values())) fire()
    })
  } finally {
    set.mockRestore()
    clear.mockRestore()
  }
}

const waitForFile = async (path: string) => {
  const deadline = Date.now() + 5000
  while (!(await Bun.file(path).exists()) && Date.now() < deadline)
    await Bun.sleep(10)
  expect(await Bun.file(path).exists()).toBeTrue()
}

const investigate = (
  dir: string,
  remote: ClaudeRemoteControl,
  confirmation: string,
) => {
  const repository = makeRepositoryRecord({ localPath: dir })
  const workItemId = makeWorkItemId()
  const context: LifecycleStepContext = {
    workItemId,
    repositoryId: repository.id,
    issueNumber: 42,
    issueTitle: null,
    agentBackend: "claude",
    model: "sonnet",
    thinkingLevel: "high",
    reviewModel: "sonnet",
    reviewThinkingLevel: "high",
    worktreePath: dir,
    startingCommitOid: null,
    completionSummary: null,
    publicationTitle: null,
    publicationBody: null,
    sessionId: "existing",
  }
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const now = Date.now()
    yield* sql.unsafe(
      `INSERT INTO repository (
         id, forge, forge_host, project_path, local_path, is_bare, paused,
         issues_reconciled_at, created_at, updated_at
       ) VALUES (?, 'github', 'github.com', 'acme/widgets', ?, 1, 0, NULL, ?, ?)`,
      [repository.id, dir, now, now],
    )
    yield* sql.unsafe(
      `INSERT INTO work_item (
         id, repository_id, issue_number, state, state_ready_at, worktree_path,
         session_id, failure_code, failure_message, created_at, updated_at
       ) VALUES (?, ?, 42, 'investigate_pr_status_checks', ?, ?, 'existing', NULL, NULL, ?, ?)`,
      [workItemId, repository.id, now, dir, now, now],
    )
    yield* sql.unsafe(
      `INSERT INTO pr_status_check (
         id, work_item_id, external_id, name, outcome,
         handled_at, observed_at, created_at, updated_at
       ) VALUES ('psc-1', ?, 'actions-job:1', 'unit', 'red', NULL, ?, ?, ?)`,
      [workItemId, now, now, now],
    )
    return yield* investigatePrStatusChecks(context)
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        DatabaseTest,
        stubDbServiceLayer({ listRepositories: Effect.succeed([repository]) }),
        stubAzureDevOpsServiceLayer(),
        stubGitLabServiceLayer(),
        stubGitHubServiceLayer({
          getPrStatusCheckDiagnostics: () =>
            Effect.succeed([
              {
                externalId: "actions-job:1",
                name: "unit",
                source: "actions-job" as const,
                htmlUrl: null,
                logFetch: {
                  _tag: "ok" as const,
                  excerpt: colouredLog,
                  localPath: null,
                },
              },
            ]),
        }),
        Layer.succeed(KeymaxxerService, {
          enabled: false,
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(false),
          findSecret: () => Effect.die("must not inspect the vault"),
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(false),
          runWithSecrets: () => Effect.die("must not use the vault"),
        }),
        stubActiveAgentBackendLayer(),
        Claude.layer({
          binary: join(dir, "claude"),
          remoteControl: remote,
          environment: {
            PATH: process.env.PATH,
            CLAUDE_CONFIG_DIR: dir,
            TEST_CONFIRMATION: confirmation,
          },
        }).pipe(Layer.provide(BunServices.layer)),
      ),
    ),
  )
}

describe.skipIf(process.platform !== "linux")(
  "Claude PR investigation with a coloured CI log",
  () => {
    test.each(["hook", "transcript"])(
      "recognises its prompt from the %s, works past the startup deadline and stays viewable",
      async (confirmation) => {
        await withStartupDeadline(async (expireStartup) => {
          const dir = await mkdtemp(join(tmpdir(), "claude-coloured-log-"))
          const remote = new ClaudeRemoteControl()
          try {
            await writeFile(join(dir, "claude"), fakeClaude, { mode: 0o700 })
            await writeFile(
              join(dir, "settings.json"),
              JSON.stringify({ remoteControlAtStartup: true }),
            )
            const running = Effect.runPromise(
              investigate(dir, remote, confirmation),
            )
            // Report a failure through the assertion below, not as unhandled.
            running.catch(() => {})
            await waitForFile(join(dir, "working"))
            expireStartup()
            await writeFile(join(dir, "release"), "")

            expect((await running)._tag).toBe("checks_triggered")
            expect(remote.sessionUrl("existing")).toBe(
              "https://claude.ai/code/session_test",
            )
            expect(await readFile(join(dir, "submissions"), "utf8")).toBe(
              "existing\n",
            )
            expect(await readFile(join(dir, "prompt"), "utf8")).toContain(
              "<check_log>test 1\ntest 2\ntest 3\ntest 4</check_log>",
            )
          } finally {
            await remote.dispose()
            await rm(dir, { force: true, recursive: true })
          }
        })
      },
      15_000,
    )
  },
)
