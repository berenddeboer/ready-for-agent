import { Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import {
  ActiveAgentBackend,
  type AgentBackendId,
  type AgentBackendRuntimeStatus,
  missingSessionTelemetry,
  toAgentBackendStatus,
} from "@ready-for-agent/agent-backend"
import { AzureDevOpsService } from "@ready-for-agent/azure-devops-service"
import { DatabaseTest } from "@ready-for-agent/db/test"
import {
  DbService,
  DbServiceLive,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import type { CiGateObservation } from "@ready-for-agent/forge-contract"
import {
  GitHubService,
  type GitHubServiceShape,
} from "@ready-for-agent/github-service"
import { GitLabService } from "@ready-for-agent/gitlab-service"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import {
  LinearService,
  defaultLinearServiceShape,
} from "@ready-for-agent/linear-service"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleSteps,
  type LifecycleStepsShape,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { createGraphqlApi, observeRepositoryCiGate } from "../src/index.js"
import { afterEach, describe, expect, test } from "bun:test"

const unused = () => Effect.die("not used")

const catalog = [
  {
    identity: "161335",
    displayLabel: "CI",
    kind: "workflow",
    diagnosticMetadata: ".github/workflows/ci.yml",
  },
] as const

const observedRun = (input: {
  readonly runIdentity: string
  readonly rawConclusion: string | null
  readonly rawStatus?: string
}): CiGateObservation["observations"][number] extends infer Observation
  ? Observation extends { readonly kind: "observed" }
    ? Observation["runs"][number]
    : never
  : never => ({
  runIdentity: input.runIdentity,
  htmlUrl: `https://github.com/acme/widgets/actions/runs/${input.runIdentity.split(":")[0] ?? input.runIdentity}`,
  headSha: `sha-${input.runIdentity}`,
  headRef: "main",
  event: "push",
  createdAt: new Date("2026-09-07T12:00:00.000Z"),
  updatedAt: new Date("2026-09-07T12:05:00.000Z"),
  startedAt: new Date("2026-09-07T12:00:01.000Z"),
  rawStatus: input.rawStatus ?? "completed",
  rawConclusion: input.rawConclusion,
})

const readyRuntime = (): AgentBackendRuntimeStatus => ({
  backend: { id: "opencode" as AgentBackendId, label: "OpenCode" },
  kind: "ready",
  reason: null,
  models: [
    { id: "opencode/deepseek-v4-flash-free", thinkingLevels: ["low", "high"] },
  ],
  provider: null,
  warnings: [],
})

const successfulSteps: LifecycleStepsShape = {
  createWorktree: () =>
    Effect.succeed({
      worktreePath: "/tmp/worktrees/acme-widgets-42",
      startingCommitOid: "abc123",
    }),
  installDependencies: () => Effect.void,
  implement: () => Effect.succeed("ses_test_implement_session"),
  assessChanges: () => Effect.succeed({ _tag: "changes" }),
  preCommit: () => Effect.void,
  review: () => Effect.succeed({ _tag: "clean" as const }),
  commit: () =>
    Effect.succeed({
      _tag: "committed" as const,
      completion: "native" as const,
      publicationTitle: "feat: test",
      publicationBody: "Why\n\nCloses #1",
    }),
  createPr: () =>
    Effect.succeed({
      pullRequestNumber: 101,
      completion: "native" as const,
      publicationTitle: "feat: test",
      publicationBody: "Why\n\nCloses #1",
    }),
  watchPrStatusChecks: () =>
    Effect.succeed({
      _tag: "succeeded",
      createdAt: new Date(0),
      headSha: "settled-head",
      headPushedAt: new Date(0),
      isDraft: false,
    }),
  resolvePrMergeConflict: () => Effect.succeed({ _tag: "processed" }),
  investigatePrStatusChecks: () =>
    Effect.succeed({ _tag: "processed", handledCheckIds: [] }),
  markPrReadyForReview: () => Effect.succeed({ completion: "native" as const }),
  decidePrMerge: () => Effect.succeed({ _tag: "clanker_merge" }),
  mergePr: () => Effect.succeed({ _tag: "merged" }),
  closeIssue: () => Effect.void,
  localCleanup: () => Effect.void,
  removeWorktree: () => Effect.void,
}

const graphqlRequest = (body: unknown) =>
  new Request("http://127.0.0.1:6056/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

describe("Ordinary work during CI failure", () => {
  let observe: GitHubServiceShape["observeCiGate"] = () =>
    Effect.succeed({ defaultBranch: "main", observations: [] })

  const githubLayer = Layer.succeed(GitHubService, {
    getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
    getOpenPullRequestNumber: () => Effect.succeed(1),
    findOpenPullRequestNumber: () => Effect.succeed(1),
    closeOpenPullRequestsAndDeleteBranch: () => Effect.void,
    createDraftPullRequest: () => Effect.succeed(1),
    updateOpenDraftPullRequestCopy: () => Effect.succeed(1),
    countOpenNonDraftPullRequests: () => Effect.succeed(0),
    getPullRequestCheckStatus: () =>
      Effect.succeed({
        _tag: "succeeded",
        terminalChecks: [],
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
      }),
    getPrStatusCheckDiagnostics: () => Effect.succeed([]),
    observeAutomatedReviewEvidence: () =>
      Effect.succeed({
        _tag: "ambiguous" as const,
        reason: "unused",
      }),
    getPullRequestLifecycleStatus: () => Effect.succeed({ _tag: "open" }),
    markPullRequestReadyForReview: () => Effect.void,
    mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
    rerunWorkflowRun: () => Effect.void,
    uploadUserAttachment: () =>
      Effect.succeed(
        "https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001",
      ),
    ensureIssueCompletedWithSummary: () => Effect.void,
    listCiGateCatalog: () => Effect.succeed([...catalog]),
    observeCiGate: (repository, input, options) =>
      observe(repository, input, options),
    listReadyIssues: () => Effect.succeed([]),
    observeSpecs: () => Effect.succeed([]),
    publishSpecFollowUps: () => Effect.die("not used"),
  } satisfies GitHubServiceShape)

  const runtimeLayer = Layer.mergeAll(
    WorkItemLifecycleLive.pipe(
      Layer.provideMerge(
        stubActiveAgentBackendLayer({
          models: [
            {
              id: "opencode/deepseek-v4-flash-free",
              thinkingLevels: ["low", "high"],
            },
          ],
        }),
      ),
      Layer.provideMerge(githubLayer),
      Layer.provideMerge(
        Layer.succeed(GitLabService, {
          verifyProject: (repository) => Effect.succeed(repository),
          getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
          listReadyIssues: () => Effect.succeed([]),
          hasAmbientCredentials: () => Effect.succeed(true),
          getOpenPullRequestNumber: () => Effect.succeed(1),
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: () => Effect.succeed(1),
          updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
          countOpenNonDraftPullRequests: () => Effect.succeed(0),
          getPullRequestCheckStatus: unused,
          getPrStatusCheckDiagnostics: () => Effect.succeed([]),
          markPullRequestReadyForReview: () => Effect.void,
          getPullRequestLifecycleStatus: () =>
            Effect.succeed({ _tag: "open" as const }),
          mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
          ensureIssueCompletedWithSummary: () => Effect.void,
          closeOpenPullRequestsForBranch: () => Effect.void,
          deleteBranch: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(AzureDevOpsService, {
          verifyProject: (repository) => Effect.succeed(repository),
          getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
          listReadyIssues: () => Effect.succeed([]),
          hasAmbientCredentials: () => Effect.succeed(true),
          getOpenPullRequestNumber: () => Effect.succeed(1),
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: () => Effect.succeed(1),
          ensurePullRequestLinkedToIssue: () => Effect.void,
          updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
          countOpenNonDraftPullRequests: () => Effect.succeed(0),
          getPullRequestCheckStatus: unused,
          getPrStatusCheckDiagnostics: () => Effect.succeed([]),
          markPullRequestReadyForReview: () => Effect.void,
          getPullRequestLifecycleStatus: () =>
            Effect.succeed({ _tag: "open" as const }),
          mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
          ensureIssueCompletedWithSummary: () => Effect.void,
          closeOpenPullRequestsForBranch: () => Effect.void,
          deleteBranch: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(LifecycleSteps, LifecycleSteps.of(successfulSteps)),
      ),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(DatabaseTest),
      Layer.provideMerge(
        Layer.succeed(LinearService, defaultLinearServiceShape),
      ),
    ),
    githubLayer,
    Layer.succeed(KeymaxxerService, {
      initialize: Effect.void,
      findSecret: () => Effect.succeed(null),
      findSecrets: (inputs) => Effect.succeed(inputs.map(() => null)),
      hasSecret: () => Effect.succeed(false),
      addSecret: () => Effect.succeed(true),
      runWithSecrets: () => Effect.die("not used"),
    }),
    Layer.succeed(ActiveAgentBackend, {
      listStatuses: Effect.succeed([readyRuntime()]),
      getBackendStatus: () => Effect.succeed(readyRuntime()),
      getStatus: Effect.succeed(toAgentBackendStatus(readyRuntime())),
      setSelectedOrInUse: () => Effect.succeed([readyRuntime()]),
      recheck: () => Effect.succeed(readyRuntime()),
      requireAgentTurnsAllowed: () => Effect.void,
      activate: () => Effect.succeed(readyRuntime()),
      drop: () => Effect.void,
      preview: () => Effect.succeed(readyRuntime()),
      refreshCatalog: () => Effect.succeed(readyRuntime()),
      withConfigCoordination: (effect) => effect,
      getRegistration: () =>
        Effect.succeed({
          descriptor: { id: "opencode", label: "OpenCode" },
          capabilities: [],
        }),
      getActiveRegistration: Effect.succeed({
        descriptor: { id: "opencode", label: "OpenCode" },
        capabilities: [],
      }),
      startTurn: unused,
      continueTurn: unused,
      inspectBackend: unused,
      getSessionTelemetry: (input) =>
        Effect.succeed(
          missingSessionTelemetry(input.sessionId ?? "", {
            id: "opencode",
            label: "OpenCode",
          }),
        ),
      getAgentTurnTail: () =>
        Effect.succeed({
          availability: "unsupported" as const,
          backend: { id: "opencode", label: "OpenCode" },
          items: [],
          jumpHint: false,
        }),
    }),
    Layer.succeed(LinearService, defaultLinearServiceShape),
    Layer.succeed(LocalGit, {
      inspect: (path) =>
        Effect.succeed({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: path,
          isBare: true,
          paused: true as const,
        }),
    }),
    Layer.succeed(DirectoryPicker, {
      available: Effect.succeed(false),
      pick: Effect.succeed(null),
    }),
  )

  let runtime = ManagedRuntime.make(runtimeLayer)

  afterEach(async () => {
    await runtime.dispose()
    observe = () => Effect.succeed({ defaultBranch: "main", observations: [] })
    runtime = ManagedRuntime.make(runtimeLayer)
  })

  const closeGate = (repository: RepositoryRecord) => {
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "observed" as const,
            runs: [
              observedRun({
                runIdentity: "100:1",
                rawConclusion: "failure",
              }),
            ],
          },
        ],
      })
    return runtime.runPromise(
      Effect.gen(function* () {
        yield* observeRepositoryCiGate({
          repository,
          origin: "operator",
        })
      }),
    )
  }

  const seedRepository = (issueNumber: number) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const config = yield* db.getConfig
        yield* db.updateConfig({
          selectedAgentBackend: "opencode",
          defaultModel: "opencode/deepseek-v4-flash-free",
          defaultThinkingLevel: "low",
          reviewModel: config.reviewModel,
          reviewThinkingLevel: config.reviewThinkingLevel,
          maxConcurrentAgentTurns: config.maxConcurrentAgentTurns,
          maxConcurrentWorkItems: config.maxConcurrentWorkItems,
        })
        const repository = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: `/repos/acme/widgets-${String(Date.now())}.git`,
          isBare: true,
        })
        yield* db.updateRepositorySettings({
          repositoryId: repository.id,
          paused: true,
          defaultModel: "opencode/deepseek-v4-flash-free",
          defaultThinkingLevel: "low",
          reviewModel: null,
          reviewThinkingLevel: null,
          mergePolicy: "classify",
          includeAllIssueAuthors: false,
          waitForReadyForReviewChecks: true,
          selectedCiGateDefinitions: [...catalog],
        })
        const issue = yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber,
          title: "Implement feature",
          body: "Issue body",
          url: `https://github.com/acme/widgets/issues/${issueNumber}`,
          state: "OPEN",
          githubCreatedAt: new Date("2026-01-15T12:00:00.000Z"),
          issueAuthor: null,
          parent: null,
          parentPosition: null,
          hasChildren: false,
          blockedBy: [],
        })
        return { repository, issue }
      }),
    )

  const workItemQuery = (repositoryId: string) => ({
    query: `query WorkItems($repositoryId: ID!) {
      workItems(repositoryId: $repositoryId) {
        id
        state
        status
        statusLabel
        statusMessage
        canRetry
        executionProfile { buildModel }
        mergePolicy
      }
      kanbanStatus(repositoryId: $repositoryId) {
        lanes {
          id
          workItems {
            workItem { id status statusLabel statusMessage }
          }
        }
      }
    }`,
    variables: { repositoryId },
  })

  test("keeps a CI repair visibly waiting through polls, cooldown, and readmission", async () => {
    const { repository } = await seedRepository(78)
    await closeGate(repository)
    const workItemId = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const repair = yield* lifecycle.startCiRepair(repository.id)
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          `UPDATE work_item SET state = 'implement', ci_repair_retry = ?
           WHERE id = ?`,
          [
            JSON.stringify({
              runId: 100,
              attempt: 1,
              requestedAt: Date.now(),
              phase: { kind: "waiting" },
            }),
            repair.id,
          ],
        )
        yield* sql.unsafe(
          `UPDATE step_run SET step = 'implement', status = 'succeeded',
             finished_at = queued_at WHERE work_item_id = ?`,
          [repair.id],
        )
        yield* sql.unsafe(
          `INSERT INTO step_run (id, work_item_id, step, status, queued_at, created_at, updated_at)
           VALUES ('srun-ci-repair-poll', ?, 'implement', 'queued', ?, ?, ?)`,
          [repair.id, Date.now() + 1_000, Date.now(), Date.now()],
        )
        return repair.id
      }),
    )
    const api = createGraphqlApi(runtime)
    const readDashboard = async () => {
      const response = await api.fetch(
        graphqlRequest({
          query: `query ($repositoryId: ID!) {
            kanbanStatus(repositoryId: $repositoryId) {
              lanes { id workItems { workItem {
                status statusLabel statusMessage postponedUntil
                lifecycleLabels { phase status label }
              } } }
            }
          }`,
          variables: { repositoryId: repository.id },
        }),
      )
      return response.json()
    }
    const waiting = {
      status: "WAITING_FOR_CI_TO_FINISH",
      statusLabel: "Waiting for CI to finish",
      statusMessage:
        "Failed jobs will be retried when the remaining jobs finish.",
      postponedUntil: null,
      lifecycleLabels: [
        {
          phase: "IMPLEMENT",
          status: "WAITING_FOR_CI_TO_FINISH",
          label: "Build: Waiting for CI to finish",
        },
      ],
    }
    const inBuildLane = (workItem: object) => ({
      data: {
        kanbanStatus: {
          lanes: expect.arrayContaining([
            { id: "BUILD", workItems: [{ workItem }] },
          ]),
        },
      },
    })
    expect(await readDashboard()).toEqual(
      inBuildLane({
        status: "QUEUED",
        statusLabel: "Queued",
        statusMessage: null,
        postponedUntil: null,
        lifecycleLabels: [
          { phase: "IMPLEMENT", status: "QUEUED", label: "Build: Queued" },
        ],
      }),
    )
    // Older retries can have a confirmed wait recorded only in step history.
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          "UPDATE step_run SET reason_message = ? WHERE work_item_id = ? AND status = 'succeeded'",
          [
            "GitHub run 100:1 has not finished; waiting for sibling jobs before retrying.",
            workItemId,
          ],
        )
      }),
    )
    expect(await readDashboard()).toEqual(inBuildLane(waiting))
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          "UPDATE step_run SET status = 'running', started_at = queued_at WHERE id = 'srun-ci-repair-poll'",
        )
      }),
    )
    expect(await readDashboard()).toEqual(inBuildLane(waiting))

    const cooldownUntil = Date.now() + 60_000
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          `UPDATE step_run SET status = 'postponed', finished_at = started_at,
             postponed_until = ? WHERE id = 'srun-ci-repair-poll'`,
          [cooldownUntil],
        )
      }),
    )
    expect(await readDashboard()).toEqual(inBuildLane(waiting))

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          `INSERT INTO step_run (id, work_item_id, step, status, queued_at, created_at, updated_at)
           VALUES ('srun-ci-repair-wake', ?, 'implement', 'queued', ?, ?, ?)`,
          [workItemId, cooldownUntil, cooldownUntil, cooldownUntil],
        )
      }),
    )
    expect(await readDashboard()).toEqual(inBuildLane(waiting))

    const running = {
      status: "RUNNING",
      statusLabel: "Running",
      statusMessage: null,
      postponedUntil: null,
      lifecycleLabels: [
        {
          phase: "IMPLEMENT",
          label: "Build: Postponed (1 prior attempt)",
          status: "POSTPONED",
        },
        { phase: "IMPLEMENT", status: "RUNNING", label: "Build: Running" },
      ],
    }
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        // An older worker recorded a change before dispatch after the sibling wait.
        const changedAt = cooldownUntil - 1
        yield* sql.unsafe(
          `INSERT INTO step_run (id, work_item_id, step, status, queued_at, started_at,
             finished_at, created_at, updated_at, reason_message)
           VALUES ('srun-ci-repair-changed', ?, 'implement', 'succeeded', ?, ?, ?, ?, ?, ?)`,
          [
            workItemId,
            changedAt,
            changedAt,
            changedAt,
            changedAt,
            changedAt,
            "GitHub changed run 100:1 before retry dispatch; re-observing.",
          ],
        )
        yield* sql.unsafe(
          "UPDATE step_run SET status = 'running', started_at = queued_at WHERE id = 'srun-ci-repair-wake'",
        )
      }),
    )
    expect(await readDashboard()).toEqual(inBuildLane(running))

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          "UPDATE work_item SET ci_repair_retry = json_set(ci_repair_retry, '$.phase.kind', 'accepted') WHERE id = ?",
          [workItemId],
        )
      }),
    )
    expect(await readDashboard()).toEqual(inBuildLane(running))
    const readRetry = async () => {
      const response = await api.fetch(
        graphqlRequest({
          query: `query {
            repositories { ciGate { activeRepair { retry {
              runId originalAttempt phase waitingForOriginalRun replacementAttempt
            } } } }
          }`,
        }),
      )
      return response.json()
    }
    const retryProjection = (
      phase: string,
      replacementAttempt: number | null,
    ) => ({
      data: {
        repositories: [
          {
            ciGate: {
              activeRepair: {
                retry: {
                  runId: "100",
                  originalAttempt: 1,
                  phase,
                  replacementAttempt,
                  waitingForOriginalRun: false,
                },
              },
            },
          },
        ],
      },
    })
    expect(await readRetry()).toEqual(retryProjection("accepted", null))

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          "UPDATE work_item SET ci_repair_retry = json_set(ci_repair_retry, '$.phase', json(?)) WHERE id = ?",
          [
            JSON.stringify({ kind: "waiting", originalRunFinished: true }),
            workItemId,
          ],
        )
        yield* sql.unsafe(
          `UPDATE step_run SET status = 'succeeded', finished_at = started_at,
             reason_message = ? WHERE id = 'srun-ci-repair-wake'`,
          [
            "Adopted replacement attempt 3 of GitHub run 100; waiting for it to finish.",
          ],
        )
        yield* sql.unsafe(
          `INSERT INTO step_run (id, work_item_id, step, status, queued_at, created_at, updated_at)
           VALUES ('srun-ci-repair-adopted-poll', ?, 'implement', 'queued', ?, ?, ?)`,
          [workItemId, cooldownUntil + 1_000, cooldownUntil, cooldownUntil],
        )
      }),
    )
    expect(await readRetry()).toEqual(retryProjection("waiting", 3))
  })

  test("starts Implement Now in Queue", async () => {
    const setup = await seedRepository(42)
    await closeGate(setup.repository)

    const created = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        return yield* lifecycle.implementNow(
          setup.repository.id,
          setup.issue.nativeId,
        )
      }),
    )
    expect(created.waitingForCiRepair).toBe(false)
    expect(created.stepRuns).toHaveLength(1)

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest(workItemQuery(setup.repository.id)),
    )
    const payload = (await response.json()) as {
      data: {
        workItems: ReadonlyArray<{
          id: string
          state: string
          status: string
          statusLabel: string
          statusMessage: string | null
          canRetry: boolean
        }>
        kanbanStatus: {
          lanes: ReadonlyArray<{
            id: string
            workItems: ReadonlyArray<{
              workItem: { id: string; status: string }
            }>
          }>
        }
      }
    }
    const item = payload.data.workItems.find((item) => item.id === created.id)
    expect(item).toMatchObject({
      state: "CREATE_WORKTREE",
      status: "QUEUED",
      canRetry: false,
    })
    const queueLane = payload.data.kanbanStatus.lanes.find(
      (lane) => lane.id === "QUEUE",
    )
    expect(
      queueLane?.workItems.some((entry) => entry.workItem.id === created.id),
    ).toBe(true)
    const prLane = payload.data.kanbanStatus.lanes.find(
      (lane) => lane.id === "PR",
    )
    expect(
      prLane?.workItems.some((entry) => entry.workItem.id === created.id),
    ).toBe(false)
  })

  test("starts Implement With in Queue with its profile and Merge Policy", async () => {
    const setup = await seedRepository(43)
    await closeGate(setup.repository)

    const created = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const items = yield* lifecycle.implementWith(
          setup.repository.id,
          setup.issue.nativeId,
          {
            agentBackendId: "opencode",
            buildModel: "opencode/deepseek-v4-flash-free",
            buildThinkingLevel: "high",
            reviewSameAsBuild: true,
            reviewModel: null,
            reviewThinkingLevel: null,
          },
          { mergePolicy: "always" },
        )
        return items[0]
      }),
    )
    expect(created?.waitingForCiRepair).toBe(false)
    expect(created?.mergeMode).toBe("always")
    expect(created?.executionProfile?.build.model).toBe(
      "opencode/deepseek-v4-flash-free",
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest(workItemQuery(setup.repository.id)),
    )
    const payload = (await response.json()) as {
      data: {
        workItems: ReadonlyArray<{
          id: string
          status: string
          mergePolicy: string | null
          executionProfile: { buildModel: string } | null
        }>
        kanbanStatus: {
          lanes: ReadonlyArray<{
            id: string
            workItems: ReadonlyArray<{ workItem: { id: string } }>
          }>
        }
      }
    }
    const item = payload.data.workItems.find((item) => item.id === created?.id)
    expect(item?.status).toBe("QUEUED")
    expect(item?.mergePolicy).toBe("ALWAYS")
    expect(item?.executionProfile?.buildModel).toBe(
      "opencode/deepseek-v4-flash-free",
    )
    const queueLane = payload.data.kanbanStatus.lanes.find(
      (lane) => lane.id === "QUEUE",
    )
    expect(
      queueLane?.workItems.some((entry) => entry.workItem.id === created?.id),
    ).toBe(true)
  })

  test("Repository Intake starts ordinary Work Items", async () => {
    const setup = await seedRepository(44)
    await closeGate(setup.repository)

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation Intake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            results {
              __typename
              ... on RepositoryIntakeCreated {
                issueNumber
                action
                workItem {
                  id
                  state
                  status
                  statusLabel
                  statusMessage
                }
              }
            }
          }
        }`,
        variables: { repositoryId: setup.repository.id },
      }),
    )
    const payload = (await response.json()) as {
      data: {
        startRepositoryIntake: {
          results: ReadonlyArray<{
            __typename: string
            issueNumber: number
            action: string
            workItem: {
              id: string
              state: string
              status: string
              statusLabel: string
              statusMessage: string | null
            }
          }>
        }
      }
    }
    expect(payload.data.startRepositoryIntake.results).toHaveLength(1)
    const result = payload.data.startRepositoryIntake.results[0]
    expect(result).toMatchObject({
      __typename: "RepositoryIntakeCreated",
      issueNumber: 44,
      action: "IMPLEMENT_NOW",
      workItem: {
        state: "CREATE_WORKTREE",
        status: "QUEUED",
      },
    })
  })

  const refreshGate = (repository: RepositoryRecord) =>
    runtime.runPromise(
      Effect.gen(function* () {
        yield* observeRepositoryCiGate({
          repository,
          origin: "polling",
        })
      }),
    )

  /** Bring a Work Item to its merge while the gate is Closed. */
  const holdAtMerge = (workItemId: string) =>
    Effect.gen(function* () {
      const lifecycle = yield* WorkItemLifecycle
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe("DELETE FROM step_run WHERE work_item_id = ?", [
        workItemId,
      ])
      yield* sql.unsafe(
        `UPDATE work_item SET state = 'merge_pr', waiting_for_ci_repair = 1
         WHERE id = ?`,
        [workItemId],
      )
      return yield* lifecycle.getWorkItem(workItemId)
    })

  test("releases Waiting for CI Repair after a success newer than the failure while a later run is still pending", async () => {
    const setup = await seedRepository(45)
    await closeGate(setup.repository)
    const created = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const workItem = yield* lifecycle.implementNow(
          setup.repository.id,
          setup.issue.nativeId,
        )
        return yield* holdAtMerge(workItem.id)
      }),
    )
    expect(created.waitingForCiRepair).toBe(true)

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "observed" as const,
            runs: [
              observedRun({
                runIdentity: "300:1",
                rawConclusion: null,
                rawStatus: "queued",
              }),
              observedRun({
                runIdentity: "100:1",
                rawConclusion: "failure",
              }),
            ],
          },
        ],
      })
    await refreshGate(setup.repository)
    expect(
      (
        await runtime.runPromise(
          Effect.gen(function* () {
            const lifecycle = yield* WorkItemLifecycle
            return yield* lifecycle.getWorkItem(created.id)
          }),
        )
      ).waitingForCiRepair,
    ).toBe(true)

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "observed" as const,
            runs: [
              observedRun({
                runIdentity: "300:1",
                rawConclusion: null,
                rawStatus: "queued",
              }),
              observedRun({
                runIdentity: "200:1",
                rawConclusion: "success",
              }),
              observedRun({
                runIdentity: "100:1",
                rawConclusion: "failure",
              }),
            ],
          },
        ],
      })
    await refreshGate(setup.repository)
    const recovered = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        return yield* lifecycle.getWorkItem(created.id)
      }),
    )
    expect(recovered.waitingForCiRepair).toBe(false)
    expect(recovered.state).toBe("merge_pr")
  })

  test("keeps Pause after recovery behind a pending run and does not start the Work Item", async () => {
    const setup = await seedRepository(46)
    await closeGate(setup.repository)
    const created = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const held = yield* lifecycle.implementNow(
          setup.repository.id,
          setup.issue.nativeId,
        )
        yield* holdAtMerge(held.id)
        return yield* lifecycle.pause(held.id)
      }),
    )
    expect(created.paused).toBe(true)
    expect(created.waitingForCiRepair).toBe(true)

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "observed" as const,
            runs: [
              observedRun({
                runIdentity: "300:1",
                rawConclusion: null,
                rawStatus: "queued",
              }),
              observedRun({
                runIdentity: "200:1",
                rawConclusion: "success",
              }),
              observedRun({
                runIdentity: "100:1",
                rawConclusion: "failure",
              }),
            ],
          },
        ],
      })
    await refreshGate(setup.repository)
    const afterWake = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        return yield* lifecycle.getWorkItem(created.id)
      }),
    )
    expect(afterWake.paused).toBe(true)
    expect(afterWake.waitingForCiRepair).toBe(false)
    expect(afterWake.stepRuns).toHaveLength(0)
  })

  test("recovered work is queued as soon as the gate reopens", async () => {
    const setup = await seedRepository(47)
    const secondIssue = await runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        return yield* db.storeIssue({
          repositoryId: setup.repository.id,
          issueNumber: 48,
          title: "Held behind CI",
          body: "Issue body",
          url: "https://github.com/acme/widgets/issues/48",
          state: "OPEN",
          githubCreatedAt: new Date("2026-01-15T12:00:00.000Z"),
          issueAuthor: null,
          parent: null,
          parentPosition: null,
          hasChildren: false,
          blockedBy: [],
        })
      }),
    )
    await closeGate(setup.repository)
    const held = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const workItem = yield* lifecycle.implementNow(
          setup.repository.id,
          secondIssue.nativeId,
        )
        return yield* holdAtMerge(workItem.id)
      }),
    )
    expect(held.waitingForCiRepair).toBe(true)

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "observed" as const,
            runs: [
              observedRun({
                runIdentity: "300:1",
                rawConclusion: null,
                rawStatus: "queued",
              }),
              observedRun({
                runIdentity: "200:1",
                rawConclusion: "success",
              }),
              observedRun({
                runIdentity: "100:1",
                rawConclusion: "failure",
              }),
            ],
          },
        ],
      })
    await refreshGate(setup.repository)
    const recovered = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        return yield* lifecycle.getWorkItem(held.id)
      }),
    )
    expect(recovered.waitingForCiRepair).toBe(false)
    expect(recovered.stepRuns).toHaveLength(1)
  })
})
