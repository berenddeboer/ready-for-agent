/** Real production listener, GraphQL resolvers, SQLite and lifecycle, with fixture step handlers. */
import assert from "node:assert/strict"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { z } from "zod"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { createGraphqlApi } from "@ready-for-agent/graphql-api"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleStepFailedError,
  LifecycleSteps,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { startProductionLifecycle } from "../src/server/production-lifecycle.js"
import { makeRepositoryWebhooks } from "../src/server/repository-webhooks.js"

const question = "Should old profiles inherit the new setting?"
const selections: string[] = []
const resumeAnswers: (string | undefined)[] = []
const resetWorktrees: string[] = []
const executing = Promise.withResolvers<void>()
const proceed = Promise.withResolvers<void>()
const interruptible = Promise.withResolvers<void>()
let holdInstall = true
const steps = Layer.mock(LifecycleSteps, {
  // Passes the bootstrap check without AWS; no remote Step Run is executed.
  requireRemoteCheckout: () => Effect.void,
  createWorktree: (ctx) => {
    if (ctx.issueNumber === 3)
      return Effect.fail(
        new LifecycleStepFailedError({ message: "Fixture failure" }),
      )
    return Effect.promise(async () => {
      executing.resolve()
      await proceed.promise
      selections.push(ctx.model)
      return { worktreePath: "/tmp/mcp-fixture", startingCommitOid: "abc123" }
    })
  },
  installDependencies: () =>
    Effect.suspend(() => {
      if (!holdInstall) return Effect.void
      holdInstall = false
      interruptible.resolve()
      return Effect.never
    }),
  implement: (ctx) => {
    selections.push(ctx.model)
    resumeAnswers.push(ctx.resumeAnswer)
    return Effect.succeed({
      _tag: "decision_needed",
      sessionId: "ses_fixture",
      request: question,
    })
  },
  removeWorktree: ({ workItemId }) =>
    Effect.sync(() => {
      resetWorktrees.push(workItemId)
    }),
})
const runtime = ManagedRuntime.make(
  WorkItemLifecycleLive.pipe(
    Layer.provideMerge(steps),
    Layer.provideMerge(
      stubActiveAgentBackendLayer({
        models: ["default", "first", "second"].map((id) => ({
          id,
          thinkingLevels: ["high"],
        })),
      }),
    ),
    Layer.provideMerge(stubGitHubServiceLayer()),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(DatabaseTest),
    Layer.provideMerge(Layer.mock(DirectoryPicker, {})),
    Layer.provideMerge(Layer.mock(LocalGit, {})),
  ),
)
const storeIssue = (repositoryId: string, issueNumber: number) =>
  DbService.use((db) =>
    db.storeIssue({
      repositoryId,
      issueNumber,
      state: "OPEN",
      title: `Issue ${issueNumber}`,
      body: "",
      url: `https://example.org/${issueNumber}`,
      githubCreatedAt: new Date(),
      issueAuthor: null,
      parent: null,
      parentPosition: null,
      hasChildren: false,
      blockedBy:
        issueNumber === 2
          ? [
              {
                issueNumber: 1,
                nativeId: "1",
                displayId: "1",
                issueUrl: "https://example.org/1",
              },
            ]
          : [],
    }),
  )
const repo = await runtime.runPromise(
  Effect.gen(function* () {
    const db = yield* DbService
    const repo = yield* db.addRepository({
      forge: "github",
      forgeHost: "github.com",
      projectPath: "acme/widgets",
      localPath: "/fixture",
      isBare: false,
    })
    yield* db.updateConfig({
      defaultModel: "retired-model",
      selectedAgentBackend: "opencode",
      reviewModel: null,
      reviewThinkingLevel: null,
      defaultThinkingLevel: null,
      maxConcurrentAgentTurns: 1,
      maxConcurrentWorkItems: 5,
    })
    for (const n of [1, 2, 3]) {
      yield* storeIssue(repo.id, n)
    }
    return repo
  }),
)
const graphqlApi = createGraphqlApi(runtime)
const webhooks = await runtime.runPromise(
  makeRepositoryWebhooks({
    routine: { url: "https://example.org", bearerKey: "secret-fixture" },
  }),
)
const reservation = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(),
})
const port = reservation.port
await reservation.stop(true)
const useDefaultListener = process.argv.includes("--default-listener")
const harness = await startProductionLifecycle({
  environment: {
    ...(useDefaultListener ? {} : { HOST: "127.0.0.2", PORT: String(port) }),
    NO_BROWSER: "1",
  },
  applyMigrations: async () => {},
  createApplication: async () => ({
    context: { graphqlApi, webhookSubscriptions: webhooks.subscriptions },
    dispose: () => runtime.dispose(),
  }),
  argv: [],
  waitForShutdown: false,
})
const endpoint = new URL("/mcp", harness.url)
const queryRepository = async (query: string) => {
  const response = await fetch(new URL("/graphql", endpoint), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables: { repositoryId: repo.id } }),
  })
  return response.json()
}
assert.equal(
  endpoint.href,
  useDefaultListener
    ? "http://127.0.0.1:6056/mcp"
    : `http://127.0.0.2:${port}/mcp`,
)
const client = new Client({ name: "fixture-operator", version: "1" })
const repository = "github.com://acme/widgets"
const call = async (name: string, args: Record<string, unknown>) => {
  const response = await client.callTool({ name, arguments: args })
  assert(!response.isError, JSON.stringify(response.content))
  return z
    .object({
      version: z.literal(1),
      result: z.record(z.string(), z.unknown()),
    })
    .parse(response.structuredContent).result
}
const rejects = async (name: string, args: Record<string, unknown>) =>
  assert.equal((await client.callTool({ name, arguments: args })).isError, true)
const expectToolError = async (
  name: string,
  workItemId: string,
  code: string,
  message: RegExp,
) => {
  const response = await client.callTool({
    name,
    arguments: { workItemId },
  })
  assert.equal(response.isError, true)
  z.object({
    version: z.literal(1),
    result: z.object({
      error: z.object({
        code: z.literal(code),
        message: z.string().regex(message),
      }),
    }),
  }).parse(response.structuredContent)
}
const profile = (buildModel: string) => ({
  agentBackendId: "opencode",
  buildModel,
  reviewSameAsBuild: true,
})
const runNext = (id: string) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const item = yield* lifecycle.getWorkItem(id)
      const next = item.stepRuns.find((r) => r.status === "queued")
      assert(next)
      yield* lifecycle.runStep(next.id)
    }),
  )
try {
  await client.connect(new StreamableHTTPClientTransport(endpoint))
  const { tools } = await client.listTools()
  const authorize = "authorize-ci-gate-bypass"
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    authorize,
    "cancel",
    "cancel-subscription",
    "candidates",
    "intake",
    "interrupt",
    "list-subscriptions",
    "models",
    "pause",
    "resume",
    "retry",
    "set-model",
    "status",
    "subscribe",
    "unpause",
  ])
  assert.deepEqual(
    tools
      .filter((t) => t.annotations?.readOnlyHint)
      .map((t) => t.name)
      .sort(),
    ["candidates", "list-subscriptions", "models", "status"],
  )
  for (const name of [authorize, "pause", "interrupt", "unpause"]) {
    const tool = tools.find((tool) => tool.name === name)
    assert.equal(tool?.annotations?.readOnlyHint, false)
    assert.deepEqual(tool?.inputSchema.required, ["workItemId"])
    assert.deepEqual(Object.keys(tool?.inputSchema.properties ?? {}), [
      "workItemId",
    ])
    assert.equal(tool?.inputSchema.additionalProperties, false)
    assert(tool?.outputSchema)
    await rejects(name, {})
    await rejects(name, { workItemId: "  " })
    await expectToolError(
      name,
      "wi-01AAAAAAAAAAAAAAAAAAAAAAAA",
      "WORK_ITEM_NOT_FOUND",
      /Work Item not found/,
    )
  }
  const filter = {
    repository,
    destination: "routine",
    events: ["work_available"],
  }
  const watch = await call("subscribe", filter)
  assert.deepEqual(await call("subscribe", filter), watch)
  const listed = await call("list-subscriptions", { repository: repo.id })
  const [subscription] = z
    .array(z.object({ id: z.string() }))
    .parse(listed.subscriptions)
  assert.deepEqual(listed, { ...watch, destinations: ["routine"] })
  assert(!JSON.stringify(listed).includes("secret-fixture"))
  assert(subscription)
  assert.deepEqual(
    await call("cancel-subscription", {
      repository,
      subscriptionId: subscription.id,
    }),
    { cancelled: true },
  )
  const resumeTool = tools.find((tool) => tool.name === "resume")
  assert.deepEqual(resumeTool?.inputSchema.required, ["workItemId"])
  assert.deepEqual(
    Object.keys(resumeTool?.inputSchema.properties ?? {}).sort(),
    ["answer", "workItemId"],
  )
  await rejects("resume", { answer: "No target" })
  const intakeTool = tools.find((tool) => tool.name === "intake")
  assert.match(intakeTool?.description ?? "", /remote: true/)
  assert(intakeTool?.inputSchema.properties?.remote)
  assert.deepEqual(intakeTool.inputSchema.required, ["repository"])
  const initial = await call("candidates", { repository: "widgets" })
  const defaultPreflight = await queryRepository(
    "query($repositoryId: ID!) { intakeCandidates(repositoryId: $repositoryId) { candidates { nativeId } } }",
  )
  z.object({
    errors: z.tuple([
      z.object({
        extensions: z.object({ code: z.literal("BUILD_MODEL_NOT_CONFIGURED") }),
      }),
    ]),
  }).parse(defaultPreflight)
  assert.deepEqual(
    z
      .array(
        z.object({
          nativeId: z.string(),
          action: z.string(),
          blockedBy: z.array(z.object({ nativeId: z.string() })),
        }),
      )
      .parse(initial.candidates)
      .at(-1),
    { nativeId: "2", action: "QUEUE", blockedBy: [{ nativeId: "1" }] },
  )
  const models = await call("models", { repository })
  assert.deepEqual(models.defaults, {
    backendId: "opencode",
    selection: {
      model: "retired-model",
      thinkingLevel: null,
      reviewModel: "retired-model",
      reviewThinkingLevel: null,
    },
  })
  for (const [header, value] of [
    ["Host", "wrong.example"],
    ["Origin", "http://wrong.example"],
  ] as const) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        [header]: value,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "intake", arguments: { repository, all: true } },
      }),
    })
    assert.equal(response.status, header === "Host" ? 421 : 403)
  }
  for (const tool of ["intake", "retry"]) {
    await rejects(tool, { repository })
    await rejects(tool, { repository, issue: "1", all: true })
  }
  await rejects("intake", { repository, all: true, profile: profile("first") })
  await rejects("intake", { repository, issue: "2", profile: profile("first") })
  assert.deepEqual((await call("status", {})).workItems, [])
  const [a, b] = await Promise.all(
    ["first", "second"].map((buildModel) =>
      call("intake", { repository, issue: "1", profile: profile(buildModel) }),
    ),
  )
  assert(a && b)
  assert.deepEqual([a.outcome, b.outcome].sort(), [
    "already_started",
    "created",
  ])
  const pinned = a.outcome === "created" ? "first" : "second"
  const id = z.string().parse(a.workItemId)
  // Explicit intake works with a stale default; later default-profile operations need a valid one.
  await runtime.runPromise(
    DbService.use((db) =>
      Effect.gen(function* () {
        const config = yield* db.getConfig
        yield* db.updateConfig({ ...config, defaultModel: "default" })
      }),
    ),
  )
  assert.equal(b.workItemId, id)
  await runtime.runPromise(
    DbService.use((db) =>
      db.addRepository({
        forge: "github",
        forgeHost: "github.com",
        projectPath: "other/widgets",
        localPath: "/other",
        isBare: false,
      }),
    ),
  )
  await rejects("candidates", { repository: "widgets" })
  await rejects("retry", { repository: "other/widgets", workItemId: id })
  await rejects("set-model", {
    repository: "other/widgets",
    workItemId: id,
    profile: { buildModel: "second" },
  })
  assert.deepEqual(await call("intake", { repository, issue: "1" }), {
    outcome: "already_started",
    workItemId: id,
  })
  const queued = await call("intake", { repository, issue: "2" })
  assert.equal(queued.outcome, "created")
  const queuedId = z.string().parse(queued.workItemId)
  const other = { workItemId: queuedId }
  const beforePause = await call("status", other)
  for (const name of ["pause", "interrupt", "unpause"]) {
    await rejects(name, { workItemId: id, all: true })
    await expectToolError(
      name,
      queuedId,
      "WORK_ITEM_WAITING_FOR_BLOCKERS",
      /Waiting for blockers/,
    )
  }
  const target = { workItemId: id }
  const checkPause = async (name: "pause" | "unpause") => {
    const { workItem } = await call(name, target)
    z.object({ id: z.literal(id), paused: z.literal(name === "pause") }).parse(
      workItem,
    )
    assert.deepEqual((await call("status", target)).workItems, [workItem])
    assert.deepEqual(await call("status", other), beforePause)
  }
  const stepStatuses = async () => {
    const item = await runtime.runPromise(
      WorkItemLifecycle.use((lifecycle) => lifecycle.getWorkItem(id)),
    )
    return item.stepRuns.map((run) => run.status)
  }
  const running = runNext(id)
  try {
    await Promise.race([
      executing.promise,
      running.then(() => {
        throw new Error("Step never started")
      }),
    ])
    await checkPause("pause")
    await checkPause("pause")
    assert.deepEqual(await stepStatuses(), ["running"])
    await call("set-model", {
      repository,
      workItemId: id,
      profile: { buildModel: "default", reviewSameAsBuild: true },
    })
  } finally {
    proceed.resolve()
    await running
  }
  assert.equal(selections[0], pinned)
  z.tuple([z.object({ paused: z.literal(true) })]).parse(
    (await call("status", target)).workItems,
  )
  assert.deepEqual(await stepStatuses(), ["succeeded"])
  await expectToolError(
    "interrupt",
    id,
    "INTERRUPT_NOT_ELIGIBLE",
    /no running Step Run/,
  )
  await checkPause("unpause")
  await checkPause("unpause")
  assert.deepEqual(await stepStatuses(), ["succeeded", "queued"])
  const interrupting = runNext(id)
  await interruptible.promise
  await expectToolError(
    "interrupt",
    id,
    "INTERRUPT_NOT_ELIGIBLE",
    /not paused.*Call pause first/,
  )
  assert.deepEqual(await stepStatuses(), ["succeeded", "running"])
  await call("pause", target)
  const interruptedItem = (await call("interrupt", target)).workItem
  z.object({
    id: z.literal(id),
    paused: z.literal(false),
    canRetry: z.literal(true),
    latestStepRunReason: z.object({ code: z.literal("paused") }),
  }).parse(interruptedItem)
  await interrupting
  assert.deepEqual(await stepStatuses(), ["succeeded", "interrupted"])
  assert.deepEqual((await call("status", target)).workItems, [interruptedItem])
  await call("retry", { repository, workItemId: id })
  await runNext(id)
  await runNext(id)
  assert.deepEqual(selections, [pinned, "default"])
  const handoff = z.object({
    id: z.literal(id),
    decisionRequest: z.literal(question),
    state: z.literal("NEEDS_HUMAN"),
    canResume: z.literal(true),
  })
  const parity = await fetch(new URL("/graphql", endpoint), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query:
        "query($id: ID!) { workItem(workItemId: $id) { id decisionRequest state canResume } }",
      variables: { id },
    }),
  })
  const apiHandoff = z
    .object({ data: z.object({ workItem: handoff }) })
    .parse(await parity.json()).data.workItem
  await rejects("unpause", { ...target, answer: "Do not resume" })
  await expectToolError("unpause", id, "WORK_ITEM_TERMINAL", /needs_human/)
  for (const selector of [
    { repository, issue: "1" },
    { workItemId: id },
    { needsHuman: true },
  ]) {
    const [item] = z
      .tuple([handoff])
      .parse((await call("status", selector)).workItems)
    assert.deepEqual(item, apiHandoff)
  }
  const resumeResult = z.object({
    workItem: z.object({
      id: z.literal(id),
      state: z.literal("IMPLEMENT"),
      decisionRequest: z.null(),
      canResume: z.literal(false),
    }),
  })
  const answer = "Keep the old defaults.\n  Document the change."
  resumeResult.parse(await call("resume", { workItemId: id, answer }))
  resumeResult.parse(
    await call("resume", {
      workItemId: id,
      answer: "Do not replace the answer",
    }),
  )
  await runNext(id)
  resumeResult.parse(await call("resume", { workItemId: id }))
  await runNext(id)
  resumeResult.parse(await call("resume", { workItemId: id, answer: " \n " }))
  await runNext(id)
  assert.deepEqual(resumeAnswers, [undefined, answer, undefined, undefined])

  const bulk = await call("intake", { repository, all: true })
  const [third] = z
    .tuple([
      z.object({
        nativeId: z.literal("3"),
        workItem: z.object({ id: z.string() }),
      }),
    ])
    .parse(bulk.results)
  const update = (sql: string, params: string[]) =>
    runtime.runPromise(SqlClient.SqlClient.use((db) => db.unsafe(sql, params)))
  await update(
    "UPDATE work_item SET paused=1, failure_code='needs_human', failure_message='Operator attention' WHERE id=?",
    [id],
  )
  await update(
    "UPDATE step_run SET reason_code='needs_human' WHERE work_item_id=? AND step='implement'",
    [id],
  )
  z.tuple([
    z.object({ decisionRequest: z.null(), canResume: z.literal(false) }),
  ]).parse((await call("status", { workItemId: id })).workItems)
  const changed = await call("set-model", {
    repository,
    workItemId: id,
    profile: {
      reviewSameAsBuild: false,
      reviewModel: "second",
      reviewThinkingLevel: "high",
    },
  })
  z.object({
    paused: z.literal(true),
    executionProfile: z.object({
      reviewModel: z.literal("second"),
      reviewThinkingLevel: z.literal("high"),
    }),
  }).parse(changed.workItem)
  assert.deepEqual((await call("retry", { repository, all: true })).results, [])
  await runNext(third.workItem.id)
  const failedTarget = { workItemId: third.workItem.id }
  const failed = await call("status", failedTarget)
  await call("pause", failedTarget)
  await call("unpause", failedTarget)
  assert.deepEqual(await call("status", failedTarget), failed)
  for (let attempt = 0; attempt < 3; attempt++) {
    z.tuple([
      z.object({ __typename: z.literal("RetryWorkItemsRetried") }),
    ]).parse((await call("retry", { repository, all: true })).results)
    await runNext(third.workItem.id)
  }
  z.tuple([
    z.object({ reason: z.object({ code: z.literal("LIMIT_REACHED") }) }),
  ]).parse((await call("retry", { repository, all: true })).results)
  const checkGate = async (expected: string) => {
    const [entry] = z
      .array(
        z.object({
          ciGate: z.object({
            status: z.string(),
            definitions: z.array(z.unknown()),
          }),
        }),
      )
      .parse((await call("status", { repository })).repositories)
    assert.equal(entry?.ciGate.status, expected)
    return entry.ciGate
  }
  await checkGate("DISABLED")
  await update(
    "INSERT INTO ci_gate_definition (id,repository_id,identity,display_label,kind,created_at,updated_at) VALUES ('def',?,'build','Build','workflow',1,1)",
    [repo.id],
  )
  await checkGate("OPEN")
  await update(
    "INSERT INTO pr_status_check (id,work_item_id,external_id,name,outcome,observed_at,created_at,updated_at) VALUES ('pr-check',?,'build','Build','red',1,1,1)",
    [id],
  )
  await checkGate("OPEN")
  await update(
    "INSERT INTO ci_gate_definition_observation (id,repository_id,definition_identity,observation_error,created_at,updated_at) VALUES ('obs',?,'build','Unavailable',1,1)",
    [repo.id],
  )
  await checkGate("DEGRADED")
  await update(
    "UPDATE ci_gate_definition_observation SET failure_latched=1,latched_run_identity='42',latched_run_html_url='https://example.org/runs/42' WHERE repository_id=?",
    [repo.id],
  )
  const closed = await checkGate("CLOSED")
  z.tuple([
    z.object({
      failingRun: z.object({
        htmlUrl: z.literal("https://example.org/runs/42"),
      }),
    }),
  ]).parse(closed.definitions)
  await runtime.runPromise(storeIssue(repo.id, 4))
  const held = await call("intake", { repository, issue: "4" })
  assert.equal(held.outcome, "created")
  const heldId = z.string().parse(held.workItemId)
  const heldTarget = { workItemId: heldId }
  const beforeAuthorization = await call("status", heldTarget)
  z.tuple([z.object({ status: z.literal("QUEUED") })]).parse(
    beforeAuthorization.workItems,
  )
  const authorizations = (workItemId: string) =>
    runtime.runPromise(
      DbService.use((db) => db.listCiRepairAuthorizations(workItemId)),
    )
  await expectToolError(
    authorize,
    heldId,
    "CI_REPAIR_NOT_AVAILABLE",
    /CI Failure Incident is active and Closed/,
  )
  assert.deepEqual(await call("status", heldTarget), beforeAuthorization)
  assert.deepEqual(await authorizations(heldId), [])

  const incidentId = "cfi-mcp-fixture"
  await update(
    "INSERT INTO ci_failure_incident (id,repository_id,status,opened_at,summary,created_at,updated_at) VALUES (?,?,'open',1,'Build failed',1,1)",
    [incidentId, repo.id],
  )
  await rejects(authorize, { ...heldTarget, all: true })
  assert.deepEqual(await authorizations(heldId), [])
  const authorized = await call(authorize, heldTarget)
  z.object({
    workItemId: z.literal(heldId),
    status: z.literal("QUEUED"),
    activeAuthorization: z.object({
      incidentId: z.literal(incidentId),
      authorizedAt: z.iso.datetime(),
      sourceAction: z.literal("AUTHORIZE_CI_GATE_BYPASS"),
    }),
  }).parse(authorized)
  assert.deepEqual(await call(authorize, heldTarget), authorized)
  assert.deepEqual(
    (await authorizations(heldId)).map(({ incident }) => incident.id),
    [incidentId],
  )
  assert.deepEqual(await authorizations(id), [])
  const pausedTarget = { workItemId: id }
  const beforePausedAuthorization = await call("status", pausedTarget)
  await call(authorize, pausedTarget)
  assert.deepEqual(
    await call("status", pausedTarget),
    beforePausedAuthorization,
  )
  const pausedAuthorizations = await authorizations(id)
  assert.equal(pausedAuthorizations.length, 1)
  await update("UPDATE work_item SET state='complete' WHERE id=?", [id])
  await expectToolError(authorize, id, "WORK_ITEM_TERMINAL", /already complete/)
  assert.deepEqual(await authorizations(id), pausedAuthorizations)
  await expectToolError("cancel", id, "CANCEL_NOT_ELIGIBLE", /COMPLETE/)
  z.tuple([
    z.object({ id: z.literal(id), state: z.literal("COMPLETE") }),
  ]).parse((await call("status", { workItemId: id })).workItems)
  await rejects("set-model", {
    repository,
    workItemId: id,
    profile: { buildModel: "first" },
  })
  await update(
    "UPDATE work_item SET state='failed', failure_code='handler_failed' WHERE id=?",
    [third.workItem.id],
  )
  await update("DELETE FROM issue WHERE repository_id=? AND issue_number=3", [
    repo.id,
  ])
  const ineligible = await client.callTool({
    name: "intake",
    arguments: { repository, issue: "3" },
  })
  assert.equal(ineligible.isError, true)
  z.object({
    result: z.object({
      error: z.object({ code: z.literal("NOT_INTAKE_CANDIDATE") }),
    }),
  }).parse(ineligible.structuredContent)
  const board = await queryRepository(
    "query($repositoryId: ID!) { workItems(repositoryId: $repositoryId) { id } }",
  )
  const boardItems = z
    .object({
      data: z.object({ workItems: z.array(z.object({ id: z.string() })) }),
    })
    .parse(board).data.workItems
  assert(!boardItems.some((item) => item.id === third.workItem.id))
  for (const selector of [
    { workItemId: third.workItem.id },
    { repository },
    {},
  ]) {
    const items = z
      .array(
        z.object({ id: z.string(), state: z.string(), canRetry: z.boolean() }),
      )
      .parse((await call("status", selector)).workItems)
    assert.deepEqual(
      items.find((item) => item.id === third.workItem.id),
      { id: third.workItem.id, state: "FAILED", canRetry: false },
    )
  }
  assert.deepEqual(await call("cancel", { workItemId: queuedId }), {
    outcome: "cancelled",
    workItemId: queuedId,
  })
  await expectToolError(
    "cancel",
    queuedId,
    "WORK_ITEM_NOT_FOUND",
    /already have been cancelled/,
  )
  await expectToolError(
    "cancel",
    "wi-01AAAAAAAAAAAAAAAAAAAAAAAA",
    "WORK_ITEM_NOT_FOUND",
    /use status to find current Work Item IDs/,
  )
  assert.deepEqual(resetWorktrees, [queuedId])

  const getItem = (workItemId: string) =>
    runtime.runPromise(
      WorkItemLifecycle.use((lifecycle) => lifecycle.getWorkItem(workItemId)),
    )
  assert.equal((await getItem(heldId)).remote, false)
  await runtime.runPromise(storeIssue(repo.id, 5))
  const remoteIntake = { repository, issue: "5", remote: true }
  const rejectsRemote = async (
    args: Record<string, unknown>,
    code: string,
    message: RegExp,
  ) => {
    const before = await call("status", {})
    const response = await client.callTool({ name: "intake", arguments: args })
    assert.equal(response.isError, true)
    const { error } = z
      .object({
        result: z.object({
          error: z.object({ code: z.string(), message: z.string() }),
        }),
      })
      .parse(response.structuredContent).result
    assert.equal(error.code, code)
    assert.match(error.message, message)
    assert.deepEqual(await call("status", {}), before)
  }
  await rejectsRemote(
    remoteIntake,
    "REMOTE_EXECUTION_UNAVAILABLE",
    /configure AWS MicroVM execution/,
  )
  await runtime.runPromise(
    DbService.use((db) =>
      Effect.gen(function* () {
        const config = yield* db.getConfig
        yield* db.updateConfig({
          ...config,
          remoteExecution: {
            profile: "fixture",
            region: "ap-southeast-2",
            architecture: "ARM_64",
            memoryMiB: 4096,
            lifetimeSeconds: 28_800,
          },
        })
      }),
    ),
  )
  await rejectsRemote(
    { ...remoteIntake, issue: "2" },
    "ISSUE_BLOCKED",
    /blocked by 1 issue/,
  )
  await rejectsRemote(
    { repository, all: true, remote: true },
    "INVALID_SELECTOR",
    /cannot be combined/,
  )
  await rejectsRemote(
    { ...remoteIntake, profile: profile("first") },
    "INVALID_SELECTOR",
    /cannot be combined/,
  )
  const remoteStarts = await Promise.all([
    call("intake", remoteIntake),
    call("intake", remoteIntake),
  ])
  assert.deepEqual(remoteStarts.map(({ outcome }) => outcome).sort(), [
    "already_started",
    "created",
  ])
  const remoteId = z.string().parse(remoteStarts[0].workItemId)
  assert.equal(remoteStarts[1].workItemId, remoteId)
  assert.deepEqual(await call("intake", remoteIntake), {
    outcome: "already_started",
    workItemId: remoteId,
  })
  const remoteItem = await getItem(remoteId)
  assert.equal(remoteItem.remote, true)
  assert.equal(remoteItem.stepRuns.length, 1)
} finally {
  await client.close()
  await harness.dispose()
}
