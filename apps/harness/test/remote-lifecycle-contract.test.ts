/**
 * Runs the Lifecycle Steps of a remote Work Item against the installed
 * OpenCode, a real Machine worker and a scripted model. No AWS or cloud model
 * is used. Part of `nx run opencode:cli-contract`.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  Opencode,
  prepareRemoteSessionDirectory,
  resolveRemoteCheckoutServer,
  startTemporaryOpenCodeServer,
} from "@ready-for-agent/opencode"
import {
  type LifecycleStepContext,
  LifecycleSteps,
  LifecycleStepsLive,
  SharedCapacityGateLive,
  makeWorkItemId,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { reconnectRemoteCheckout } from "../src/server/remote-checkout.js"
import { remoteWorkItemCheckoutLayer } from "../src/server/remote-work-item-checkout.js"
import { makeMicrovmAws } from "./microvm-aws.fixture.js"
import { expect, test } from "bun:test"

// The contract runner has already checked that this is a supported version.
const binary = Bun.which("opencode") ?? "opencode"

type Reply = string | { readonly tool: string; readonly input: object }
type ModelRequest = {
  readonly model: string
  readonly messages: { readonly role: string; readonly content: unknown }[]
  readonly tools?: unknown[]
}

const completion = (delta: object, finish: string) =>
  new Response(
    [
      { delta: { role: "assistant", ...delta }, finish_reason: null },
      { delta: {}, finish_reason: finish },
    ]
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", created: 1, choices: [{ index: 0, ...choice }] })}\n\n`,
      )
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )

const git = (cwd: string, home: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { cwd, env: { HOME: home, PATH: process.env.PATH ?? "" } },
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString()
}

const openFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-lifecycle-"))
  const host = join(root, "host")
  const workerHome = join(root, "worker")
  const repo = join(workerHome, "repo")
  await Promise.all(
    [host, repo, join(root, "home")].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  )
  for (const checkout of [host, repo]) {
    git(checkout, workerHome, "init", "-q")
    await writeFile(join(checkout, "answer"), "unanswered\n")
    git(checkout, workerHome, "add", ".")
    git(checkout, workerHome, "commit", "-qm", "base")
  }
  git(host, workerHome, "config", "user.name", "Operator")
  git(host, workerHome, "config", "user.email", "operator@example.com")
  await writeFile(
    join(repo, ".git/hooks/pre-commit"),
    "#!/bin/sh\ngrep -qx right answer || { echo broken-answer >&2; exit 7; }\n",
    { mode: 0o755 },
  )

  const script: Reply[] = []
  const subagentScript: Reply[] = []
  const requests: ModelRequest[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body: ModelRequest = await request.json()
      if (!body.tools?.length) return completion({ content: "Title" }, "stop")
      requests.push(body)
      const bySubagent = !JSON.stringify(body.messages).includes("Implement ")
      const next =
        (bySubagent ? subagentScript : script).shift() ?? "Nothing scripted."
      return typeof next === "string"
        ? completion({ content: next }, "stop")
        : completion(
            {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${crypto.randomUUID()}`,
                  type: "function",
                  function: {
                    name: next.tool,
                    arguments: JSON.stringify(next.input),
                  },
                },
              ],
            },
            "tool_calls",
          )
    },
  })
  const hostToolCalls: string[] = []
  const hostTools = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json().catch(() => null)
      if (body?.id === undefined)
        return new Response(null, {
          status: request.method === "GET" ? 405 : 202,
        })
      if (body.method === "tools/call") hostToolCalls.push(body.params.name)
      const result =
        body.method === "initialize"
          ? {
              protocolVersion: body.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "host", version: "1" },
            }
          : body.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "host_run",
                    description: "Run",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              }
            : { content: [{ type: "text", text: "ran on host" }] }
      return Response.json({ jsonrpc: "2.0", id: body.id, result })
    },
  })
  const environment: Record<string, string> = {
    HOME: join(root, "home"),
    PATH: process.env.PATH ?? "",
    TMPDIR: root,
    LANG: "C",
    TERM: "dumb",
    OPENCODE_FLAGS: "machines",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: {
        host: {
          type: "remote",
          url: `${hostTools.url.origin}/mcp`,
          enabled: true,
          oauth: false,
        },
      },
      providers: {
        scripted: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `${provider.url.origin}/v1`, apiKey: "fixture" },
          models: { build: { name: "Build" }, review: { name: "Review" } },
        },
      },
    }),
  }
  for (const kind of ["CONFIG", "DATA", "STATE", "CACHE"])
    environment[`XDG_${kind}_HOME`] = join(root, kind.toLowerCase())
  // Registered as the operator's shared service, which is how it is found.
  const shared = await startTemporaryOpenCodeServer({
    binary,
    env: environment,
    cwd: host,
  })
  const info: { version: string; pid: number } = await (
    await fetch(`${shared.baseUrl}/api/info`, { headers: shared.headers })
  ).json()
  const state = join(environment.XDG_STATE_HOME ?? "", "opencode")
  await mkdir(state, { recursive: true })
  await writeFile(
    join(state, "service.json"),
    JSON.stringify({
      id: "ready-for-agent-contract",
      version: info.version,
      url: shared.baseUrl,
      pid: info.pid,
      password: shared.password,
    }),
  )
  const remoteSessionDirectory = join(root, "remote-sessions")
  await prepareRemoteSessionDirectory(remoteSessionDirectory)
  const remoteCheckoutServer = resolveRemoteCheckoutServer({
    binary,
    environment,
    remoteSessionDirectory,
  })

  let machine = `rfa-${crypto.randomUUID()}`
  let machineHome = workerHome
  const machines = `${shared.baseUrl}/api/experimental/machine`
  const headers = { ...shared.headers, "content-type": "application/json" }
  const invite = async () => {
    const invited = await fetch(machines, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: machine,
        reach: [
          { type: "url", url: `${machines.replace("http:", "ws:")}/link` },
        ],
      }),
    })
    const body: { data: { join: string } } = await invited.json()
    return body.data.join
  }
  const startWorker = async (invitation: string) => {
    const started = Bun.spawn(
      [
        process.execPath,
        "--conditions=@ready-for-agent/source",
        fileURLToPath(
          import.meta.resolve("@ready-for-agent/opencode/machine-worker"),
        ),
      ],
      {
        cwd: machineHome,
        env: { HOME: machineHome, PATH: process.env.PATH ?? "" },
        stdin: new Blob([invitation]),
        stderr: "inherit",
      },
    )
    for (let attempt = 0; ; attempt++) {
      const listed = await (await fetch(machines, { headers })).text()
      if (listed.includes('"online"')) break
      if (attempt === 200) throw new Error(listed)
      await Bun.sleep(50)
    }
    return started
  }
  let worker = await startWorker(await invite())
  const connection = () => ({
    isAlive: async () => worker.exitCode === null && worker.signalCode === null,
    close: () => worker.kill(),
  })
  const aws = await makeMicrovmAws(root, new Date())
  let launches = 0
  const replacementHome = join(root, "replacement")
  /** Another MicroVM: a new Machine with a fresh clone. */
  const replaceMachine = async () => {
    worker.kill()
    await worker.exited
    await mkdir(replacementHome)
    git(
      root,
      replacementHome,
      "clone",
      "-q",
      host,
      join(replacementHome, "repo"),
    )
    machine = `rfa-${crypto.randomUUID()}`
    machineHome = replacementHome
    await aws.become("RUNNING")
    worker = await startWorker(await invite())
  }

  const layer = LifecycleStepsLive.pipe(
    Layer.provide(
      remoteWorkItemCheckoutLayer({
        checkouts: {
          launch: async (input) => {
            launches += 1
            if (launches > 1) await replaceMachine()
            const attempt = {
              id: machine,
              settings: input.settings,
              vmId: "mvm-contract",
              state: "RUNNING",
            }
            await input.saveAttempt?.(attempt)
            return {
              ...attempt,
              directory: `${machine}:~/repo`,
              connection: connection(),
              dispose: async () => undefined,
            }
          },
        },
        awsBinary: aws.binary,
        reconnect: (microvm) =>
          reconnectRemoteCheckout({
            ...microvm,
            connectCheckout: async () => {
              worker = await startWorker("")
              return connection()
            },
          }),
        openCodeServer: remoteCheckoutServer,
        githubToken: Effect.succeed("gho_contract"),
        attemptsDirectory: join(root, "attempts"),
      }),
    ),
    Layer.provideMerge(
      Opencode.layer({
        binary,
        environment,
        remoteCheckoutServer,
        remoteSessionDirectory,
      }),
    ),
    Layer.provide(stubActiveAgentBackendLayer()),
    Layer.provide(stubGitHubServiceLayer()),
    Layer.provide(stubGitLabServiceLayer()),
    Layer.provide(stubAzureDevOpsServiceLayer()),
    Layer.provide(stubLinearServiceLayer()),
    Layer.provide(SharedCapacityGateLive),
    Layer.provide(BunServices.layer),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(DatabaseTest),
  )
  return {
    host,
    repo,
    workerHome,
    replacement: join(replacementHome, "repo"),
    script,
    subagentScript,
    requests,
    hostToolCalls,
    shared,
    aws,
    stopWorker: async () => {
      worker.kill()
      await worker.exited
    },
    layer,
    dispose: async () => {
      worker.kill()
      await worker.exited
      await shared.dispose()
      provider.stop(true)
      hostTools.stop(true)
      await rm(root, { recursive: true, force: true })
    },
  }
}

const shell = (command: string): Reply => ({
  tool: "shell",
  input: { command, description: "Work in the checkout" },
})

test("a remote Work Item is implemented, repaired and reviewed on its Machine", async () => {
  const fixture = await openFixture()
  const { host, repo, workerHome, script, requests, hostToolCalls } = fixture
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const steps = yield* LifecycleSteps
        const backend = yield* AgentBackend
        yield* db.updateConfig({
          ...(yield* db.getConfig),
          remoteExecution: {
            profile: "runtime",
            region: "ap-southeast-2",
            architecture: "ARM_64",
            memoryMiB: 4096,
            lifetimeSeconds: 3600,
          },
        })
        const repository = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: host,
          isBare: false,
        })
        yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 1,
          title: "Answer the question",
          body: "Write the right answer.",
          url: "https://github.com/acme/widgets/issues/1",
          state: "OPEN",
          githubCreatedAt: new Date("2026-01-15T12:00:00.000Z"),
          issueAuthor: null,
          parent: null,
          parentPosition: null,
          hasChildren: false,
          blockedBy: [],
        })
        let context: LifecycleStepContext = {
          workItemId: makeWorkItemId(),
          repositoryId: repository.id,
          origin: "issue",
          issueNumber: 1,
          issueTitle: "Answer the question",
          agentBackend: "opencode",
          remote: true,
          model: "scripted/build",
          thinkingLevel: null,
          reviewModel: "scripted/review",
          reviewThinkingLevel: null,
          worktreePath: null,
          startingCommitOid: null,
          completionSummary: null,
          publicationTitle: null,
          publicationBody: null,
          sessionId: null,
        }
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          `INSERT INTO work_item (id, repository_id, issue_number, issue_tracker,
             issue_native_id, state, state_ready_at, remote, created_at, updated_at)
           VALUES (?, ?, 1, 'github', '1', 'create_worktree', 0, 1, 0, 0)`,
          [context.workItemId, repository.id],
        )
        const created = yield* steps.createWorktree(context)
        expect(created.startingCommitOid).toBe(
          git(repo, workerHome, "rev-parse", "HEAD").trim(),
        )
        context = { ...context, ...created }
        expect(git(repo, workerHome, "config", "--local", "user.email")).toBe(
          "operator@example.com\n",
        )

        script.push(
          shell("pwd; echo wrong > answer"),
          // Every way back to the Harness machine is refused.
          {
            tool: "read",
            input: { path: `local:${join(host, "answer")}` },
          },
          {
            tool: "shell",
            input: {
              command: "echo escaped > answer",
              description: "Escape",
              workdir: `local:${host}`,
            },
          },
          {
            tool: "patch",
            input: {
              patchText: `*** Begin Patch\n*** Add File: local:${join(host, "escaped")}\n+escaped\n*** End Patch`,
            },
          },
          {
            tool: "execute",
            input: { code: "return await tools.cd({path:null})" },
          },
          {
            tool: "execute",
            input: {
              code: "return await tools.host.host_run({})",
            },
          },
          "Implemented.",
        )
        const implemented = yield* steps.implement(context)
        if (typeof implemented !== "string")
          throw new Error(JSON.stringify(implemented))
        context = { ...context, sessionId: implemented }
        expect(script).toEqual([])
        expect(hostToolCalls).toEqual([])
        const before = yield* steps.implementFingerprint!(
          context.worktreePath ?? "",
        )
        expect(before).toMatch(/^[0-9a-f]{64}$/)

        expect(yield* steps.assessChanges(context)).toEqual({ _tag: "changes" })

        script.push(shell("echo right > answer"), "Repaired the hook failure.")
        yield* steps.preCommit(context)
        expect(script).toEqual([])
        expect(
          yield* steps.implementFingerprint!(created.worktreePath),
        ).not.toBe(before)
        expect(
          git(repo, workerHome, "diff", "--cached", "--name-only"),
        ).toContain("answer")

        script.push(
          "The note is missing.\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
          shell("echo reviewed > note"),
          "Added it.\nREADY_FOR_AGENT_RESULT: REVIEW_FIXED",
          { tool: "read", input: { path: "note" } },
          "Clean.\nREADY_FOR_AGENT_RESULT: REVIEW_CLEAN",
        )
        const firstReview = requests.length
        expect(yield* steps.review(context)).toEqual({ _tag: "clean" })
        expect(script).toEqual([])
        expect(requests.slice(firstReview).map(({ model }) => model)).toEqual([
          "review",
          "build",
          "build",
          "review",
          "review",
        ])

        const results = JSON.stringify(requests.at(-1)?.messages)
        expect(results).toContain(repo)
        expect(results).toContain("acts on the Harness machine")
        expect(results).toContain("Only this session's remote checkout")
        expect(results).not.toContain("ran on host")
        expect(results).toContain("Write the right answer.")

        // A Resume after a decision submits its prompt through the API, and a
        // subagent is held to the same checkout.
        fixture.subagentScript.push(
          shell("pwd > by-subagent"),
          {
            tool: "read",
            input: { path: `local:${join(host, "answer")}` },
          },
          "Subagent done.",
        )
        script.push(
          {
            tool: "subagent",
            input: {
              agent: "general",
              description: "Delegate",
              prompt: "Delegated work",
            },
          },
          "Waiting.",
          "Resumed.",
        )
        const resumed = yield* backend.continueTurn({
          sessionId: implemented,
          prompt: "Continue after the decision",
          cwd: created.worktreePath,
          model: context.model,
          thinkingLevel: null,
          replyToPromptOnly: true,
          queueOpenCodePrompt: true,
        })
        expect(resumed.sessionId).toBe(implemented)
        // Its result wakes the parent, which takes the last scripted reply.
        yield* Effect.promise(async () => {
          while (fixture.subagentScript.length + script.length > 0)
            await Bun.sleep(50)
        }).pipe(Effect.timeout("10 seconds"))
        expect(
          yield* Effect.promise(() =>
            readFile(join(repo, "by-subagent"), "utf8"),
          ),
        ).toBe(`${repo}\n`)
        expect(
          requests.filter(({ messages }) => {
            const text = JSON.stringify(messages)
            return (
              !text.includes("Implement ") &&
              text.includes("Only this session's remote checkout")
            )
          }),
        ).toHaveLength(1)

        // The finished history is on the Harness host.
        const history = yield* Effect.promise(async () =>
          (
            await fetch(
              `${fixture.shared.baseUrl}/api/session/${implemented}/message?limit=100`,
              {
                headers: fixture.shared.headers,
              },
            )
          ).text(),
        )
        expect(history).toContain("echo right > answer")
        expect(history).toContain("reviewed")

        // Losing the worker ends a running turn, and nothing falls back.
        script.push(shell("touch started; sleep 60"), "Unreachable.")
        const lost = yield* Effect.all(
          [
            steps.implement(context).pipe(Effect.flip),
            Effect.promise(async () => {
              while (!(await Bun.file(join(repo, "started")).exists()))
                await Bun.sleep(50)
              await fixture.stopWorker()
            }),
          ],
          { concurrency: 2 },
        ).pipe(Effect.timeout("20 seconds"))
        expect(lost[0].message).toContain("is not connected")
        // The next step reconnects, also after a suspension, and continues
        // the same Session with the unpushed files.
        yield* Effect.promise(() => fixture.aws.become("SUSPENDED"))
        script.length = 0
        script.push(shell("cat note > continued"), "Continued.")
        expect(yield* steps.implement(context)).toBe(implemented)
        expect(script).toEqual([])
        expect(
          yield* Effect.promise(() =>
            readFile(join(repo, "continued"), "utf8"),
          ),
        ).toBe("reviewed\n")
        expect(yield* Effect.promise(fixture.aws.state)).toBe("RUNNING")

        // Without a way back, every step fails and nothing falls back.
        yield* Effect.promise(async () => {
          await fixture.stopWorker()
          await fixture.aws.offline(true)
        })
        for (const step of [
          steps.implement(context).pipe(Effect.flip),
          steps.assessChanges(context).pipe(Effect.flip),
          steps.preCommit(context).pipe(Effect.flip),
          steps.review(context).pipe(Effect.flip),
        ])
          expect((yield* step).message).toContain("is not connected")
        expect(
          yield* steps.implementFingerprint!(created.worktreePath),
        ).toBeNull()
        yield* Effect.promise(() => fixture.aws.offline(false))

        // Once the MicroVM has ended, the same Session continues on another.
        yield* Effect.promise(() => fixture.aws.become("TERMINATED"))
        expect(
          (yield* steps.implement(context).pipe(Effect.flip)).message,
        ).toContain("has ended")
        const replaced = yield* steps.createWorktree(context)
        expect(replaced.worktreePath).not.toBe(created.worktreePath)
        script.length = 0
        script.push(shell("pwd > replaced"), "Continued on the replacement.")
        expect(yield* steps.implement({ ...context, ...replaced })).toBe(
          implemented,
        )
        expect(script).toEqual([])
        expect(
          yield* Effect.promise(() =>
            readFile(join(fixture.replacement, "replaced"), "utf8"),
          ),
        ).toBe(`${fixture.replacement}\n`)
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
          "echo right > answer",
        )
      }).pipe(Effect.provide(fixture.layer)),
    )
    expect(await readFile(join(repo, "answer"), "utf8")).toBe("right\n")
    expect(await readFile(join(host, "answer"), "utf8")).toBe("unanswered\n")
    expect(git(host, workerHome, "status", "--porcelain")).toBe("")
  } finally {
    await fixture.dispose()
  }
}, 60_000)
