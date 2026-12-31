import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import { DatabaseTest, makeFileDatabaseTest } from "@ready-for-agent/db/test"
import {
  DbService,
  DbServiceLive,
  type RepositoryId,
} from "@ready-for-agent/db-service"
import {
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
  GitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  GitLabRequestError,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import { createGraphqlApi } from "@ready-for-agent/graphql-api"
import { IssueReconcilerLive } from "@ready-for-agent/issue-reconciler"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import { QueueService } from "@ready-for-agent/queue-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  SharedCapacityGateLive,
  WorkItemLifecycleLive,
  makeLifecycleStepsLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { ambientGitHubLayer } from "../src/server/ambient-github-layer.js"
import { githubCredentialRecoveryLayer } from "../src/server/github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  GitHubOperationCoordinatorLive,
} from "../src/server/github-operation-coordinator.js"
import { ISSUE_POLL_QUEUE, runJobWorker } from "../src/server/job-worker.js"
import { refreshRepository } from "../src/server/repository-refresh.js"
import { afterEach, expect, test } from "bun:test"

const widgets = {
  forge: "github" as const,
  forgeHost: "github.com",
  projectPath: "acme/widgets",
  localPath: "/repos/widgets",
  isBare: true,
}

const unused = () => Effect.die("Unexpected agent execution")
const harness = async (
  github: Partial<GitHubServiceShape> = {},
  gitlab: Partial<GitLabServiceShape> = {},
  database = DatabaseTest,
  startTime = 0,
) => {
  const provider = await Effect.runPromise(
    GitHubService.pipe(Effect.provide(stubGitHubServiceLayer(github))),
  )
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      WorkItemLifecycleLive,
      IssueReconcilerLive,
      LocalGit.layer,
      DirectoryPicker.layer(),
    ).pipe(
      Layer.provideMerge(makeLifecycleStepsLive()),
      Layer.provideMerge(SharedCapacityGateLive),
      Layer.provideMerge(stubActiveAgentBackendLayer()),
      Layer.provide(
        Layer.succeed(AgentBackend, {
          startTurn: unused,
          continueTurn: unused,
          inspect: unused,
        }),
      ),
      Layer.provideMerge(
        ambientGitHubLayer({
          workspaceRoot: "/workspace",
          resolveToken: async () => "test",
          makeService: () => provider,
        }),
      ),
      Layer.provide(githubCredentialRecoveryLayer(Effect.void)),
      Layer.provideMerge(GitHubOperationCoordinatorLive),
      Layer.provideMerge(stubGitLabServiceLayer(gitlab)),
      Layer.provideMerge(stubLinearServiceLayer()),
      Layer.provideMerge(stubAzureDevOpsServiceLayer()),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(database),
      Layer.provideMerge(BunServices.layer),
      // Set before other layers start repeating work, which would otherwise
      // replay every tick up to the start time.
      Layer.provideMerge(
        Layer.effectDiscard(TestClock.setTime(startTime)).pipe(
          Layer.provideMerge(TestClock.layer()),
        ),
      ),
    ),
  )
  dispose = () => runtime.dispose()
  const db = await runtime.runPromise(DbService)
  const api = createGraphqlApi(runtime)
  const request = async (query: string) =>
    (
      await api.fetch(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
      )
    ).json()
  return {
    runtime,
    db,
    request,
    // Single-shot tests wait for the child that the worker normally owns.
    refresh: (repositoryId: RepositoryId) =>
      runtime.runPromise(
        refreshRepository({
          repositoryId,
          githubOperationOrigin: "polling",
        }).pipe(Effect.awaitAllChildren),
      ),
    advance: (ms: number) => runtime.runPromise(TestClock.adjust(ms)),
    expectCount: async (count: number | null) => {
      expect(
        await request("{ repositories { savedPullRequestCount } }"),
      ).toEqual({
        data: { repositories: [{ savedPullRequestCount: count }] },
      })
    },
  }
}

let dispose: (() => Promise<void>) | undefined
afterEach(async () => {
  await dispose?.()
  dispose = undefined
})

test("GitLab attempts survive restart, retain the last success through errors and recover to zero", async () => {
  const dir = await mkdtemp(join(tmpdir(), "repository-count-"))
  try {
    const database = makeFileDatabaseTest(join(dir, "test.db"))
    let calls = 0
    const gitlab = {
      countOpenNonDraftPullRequests: () => {
        calls++
        return calls === 2
          ? Effect.fail(new GitLabRequestError({ message: "unavailable" }))
          : Effect.succeed(calls === 1 ? 4 : 0)
      },
    }
    const first = await harness({}, gitlab, database)
    const { id } = await first.runtime.runPromise(
      first.db.addRepository({
        ...widgets,
        forge: "gitlab",
        forgeHost: "gitlab.example",
      }),
    )
    await first.expectCount(null)
    expect(calls).toBe(0)
    await first.refresh(id)
    await first.expectCount(4)
    await first.runtime.dispose()

    const next = await harness({}, gitlab, database)
    await next.expectCount(4)
    await next.advance(89_999)
    await next.refresh(id)
    expect(calls).toBe(1)
    await next.advance(1)
    await next.refresh(id)
    await next.expectCount(4)
    await next.advance(89_999)
    await next.refresh(id)
    expect(calls).toBe(2)
    await next.advance(1)
    await next.refresh(id)
    await next.expectCount(0)
    expect(calls).toBe(3)
    await next.runtime.runPromise(next.db.removeRepository(id))
    expect(
      await next.request("{ repositories { savedPullRequestCount } }"),
    ).toEqual({ data: { repositories: [] } })
  } finally {
    await dispose?.()
    dispose = undefined
    await rm(dir, { recursive: true, force: true })
  }
})

test("a refresh gives the count ten seconds from the Clock and saves nothing after that", async () => {
  // Decades before machine time: a machine clock read would change the budget.
  const start = Date.UTC(2000, 0, 1)
  const deadlines: (number | undefined)[] = []
  const started = Promise.withResolvers<void>()
  let interrupted = false
  const { runtime, db, advance, refresh, expectCount } = await harness(
    {},
    {
      countOpenNonDraftPullRequests: (_repository, options) => {
        deadlines.push(options?.refreshDeadlineMs)
        started.resolve()
        return Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true
            }),
          ),
        )
      },
    },
    DatabaseTest,
    start,
  )
  const { id } = await runtime.runPromise(
    db.addRepository({
      ...widgets,
      forge: "gitlab",
      forgeHost: "gitlab.example",
    }),
  )
  const pending = refresh(id)
  await started.promise
  expect(deadlines).toEqual([start + 10_000])
  await advance(9_999)
  expect(interrupted).toBe(false)
  await advance(1)
  await pending
  expect(interrupted).toBe(true)
  await expectCount(null)
})

test.each([0, 1])(
  "healthy GitHub counts finish when Issue polls are %i seconds apart",
  async (gapSeconds) => {
    const issues: string[] = []
    const counts: string[] = []
    const { runtime, db, advance } = await harness({
      listReadyIssues: ({ projectPath }) => {
        issues.push(projectPath)
        return Effect.succeed([])
      },
      countOpenNonDraftPullRequests: ({ projectPath }) => {
        counts.push(projectPath)
        return Effect.sleep("8 seconds").pipe(
          Effect.as(projectPath === widgets.projectPath ? 7 : 5),
        )
      },
    })
    const first = await runtime.runPromise(db.addRepository(widgets))
    const second = await runtime.runPromise(
      db.addRepository({
        ...widgets,
        projectPath: "acme/tools",
        localPath: "/repos/tools",
      }),
    )
    const queue = await runtime.runPromise(QueueService)
    for (const repo of [first, second]) {
      await runtime.runPromise(
        queue.ensureKeyed(
          ISSUE_POLL_QUEUE,
          repo.id,
          { _tag: "refresh-repository", repositoryId: repo.id },
          repo === first ? Duration.zero : Duration.seconds(gapSeconds),
        ),
      )
    }
    const worker = runtime.runFork(
      runJobWorker({
        idlePollInterval: Duration.millis(250),
        samplePollingDelay: Effect.succeed(Duration.seconds(37)),
      }),
    )
    try {
      // Either job can win a tie. The next Issue request waits for the
      // active count even when both polls were already due (ADR 0088).
      await advance(3_000)
      expect(issues).toHaveLength(1)
      expect(counts).toEqual(issues)
      await advance(15_000)
      expect([...issues].sort()).toEqual(["acme/tools", "acme/widgets"])
      expect(counts).toEqual(issues)
      const saved = await runtime.runPromise(db.listRepositories)
      expect(
        saved.find((repo) => repo.id === first.id)?.savedPullRequestCount,
      ).toBe(7)
      expect(
        saved.find((repo) => repo.id === second.id)?.savedPullRequestCount,
      ).toBe(5)
      await advance(31_000)
      expect(issues).toHaveLength(4)
      expect(counts).toHaveLength(2)
    } finally {
      await runtime.runPromise(Fiber.interrupt(worker))
    }
  },
)

test("a pending GitHub count lets GitLab poll and preserves the GitHub retry deadline", async () => {
  const retryAt = 120_000
  const counting = Promise.withResolvers<void>()
  const calls: string[] = []
  const { runtime, db, advance } = await harness(
    {
      listReadyIssues: () => {
        calls.push("github issues")
        return Effect.succeed([])
      },
      countOpenNonDraftPullRequests: () => {
        calls.push("count")
        counting.resolve()
        return Effect.sleep("5 seconds").pipe(
          Effect.andThen(
            Effect.fail(
              new GitHubThrottledError({ retryAt, usedFallback: false }),
            ),
          ),
        )
      },
    },
    {
      listReadyIssues: () => {
        calls.push("gitlab issues")
        return Effect.succeed([])
      },
      countOpenNonDraftPullRequests: () => Effect.succeed(2),
    },
  )
  const github = await runtime.runPromise(db.addRepository(widgets))
  const gitlab = await runtime.runPromise(
    db.addRepository({
      ...widgets,
      forge: "gitlab",
      forgeHost: "gitlab.example",
      localPath: "/repos/other",
    }),
  )
  const queue = await runtime.runPromise(QueueService)
  const sql = await runtime.runPromise(SqlClient.SqlClient)
  const coordinator = await runtime.runPromise(GitHubOperationCoordinator)
  for (const repo of [github, gitlab]) {
    await runtime.runPromise(
      queue.ensureKeyed(
        ISSUE_POLL_QUEUE,
        repo.id,
        { _tag: "refresh-repository", repositoryId: repo.id },
        repo === github ? Duration.zero : Duration.seconds(1),
      ),
    )
  }
  const schedules = () =>
    runtime.runPromise(sql`
    SELECT key, available_at - updated_at AS delay FROM job_queue
    WHERE queue = ${ISSUE_POLL_QUEUE} AND locked_until IS NULL ORDER BY available_at`)
  const worker = runtime.runFork(
    runJobWorker({
      idlePollInterval: Duration.millis(500),
      samplePollingDelay: Effect.succeed(Duration.seconds(37)),
    }),
  )
  try {
    // Start the count before making GitLab due. The idle capacity gate no
    // longer schedules intervening ticks that happened to yield to this child.
    await counting.promise
    await advance(3_000)
    expect(calls).toEqual(["github issues", "count", "gitlab issues"])
    expect(
      (await runtime.runPromise(db.listRepositories)).find(
        (repo) => repo.id === gitlab.id,
      )?.savedPullRequestCount,
    ).toBe(2)
    const expected = [
      { key: github.id, delay: 37_000 },
      { key: gitlab.id, delay: 37_000 },
    ]
    expect(await schedules()).toEqual(expected)
    expect(coordinator.throttleStatus()).toBeNull()
    await advance(4_000)
    // ADR 0050 closes GitHub admission; ADR 0084 keeps failure backoff separate.
    expect(coordinator.throttleStatus()).toEqual({ retryAt })
    expect(await schedules()).toEqual(expected)
    // Run the next scheduled attempts. The GitHub poll must honor the
    // provider deadline without using the 60-second failure backoff.
    await advance(35_000)
    expect(calls).toEqual([
      "github issues",
      "count",
      "gitlab issues",
      "gitlab issues",
    ])
    expect(
      await runtime.runPromise(sql`
      SELECT available_at, job_attempts FROM job_queue
      WHERE queue = ${ISSUE_POLL_QUEUE} AND key = ${github.id}
    `),
    ).toEqual([{ available_at: retryAt, job_attempts: 0 }])
  } finally {
    await runtime.runPromise(Fiber.interrupt(worker))
  }
})

test("the count deadline releases GitHub even when SQLite blocks the authentication write", async () => {
  const started = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<number>()
  const { runtime, db, advance, refresh, expectCount } = await harness({
    countOpenNonDraftPullRequests: () =>
      Effect.promise(() => {
        started.resolve()
        return reply.promise
      }),
  })
  const { id } = await runtime.runPromise(db.addRepository(widgets))
  const sql = await runtime.runPromise(SqlClient.SqlClient)
  const coordinator = await runtime.runPromise(GitHubOperationCoordinator)
  const pending = refresh(id)
  await started.promise
  const locked = await runtime.runPromise(Deferred.make<void>())
  const release = await runtime.runPromise(Deferred.make<void>())
  const transaction = runtime.runPromise(
    sql.withTransaction(
      Deferred.succeed(locked, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      ),
    ),
  )
  try {
    await runtime.runPromise(Deferred.await(locked))
    reply.resolve(7)
    await advance(1000)
    let admitted = false
    runtime.runFork(
      coordinator.execute({
        origin: "operator",
        operation: Effect.sync(() => {
          admitted = true
        }),
      }),
    )
    await advance(8_000)
    expect(admitted).toBe(false)
    await advance(1_000)
    expect(admitted).toBe(true)
  } finally {
    await runtime.runPromise(Deferred.succeed(release, undefined))
    await transaction
    await pending
  }
  await expectCount(null)
})

test("GitHub retries share the deadline, release the coordinator and preserve the last success", async () => {
  const started = Promise.withResolvers<void>()
  let calls = 0
  const { runtime, db, advance, refresh, expectCount } = await harness({
    countOpenNonDraftPullRequests: () => {
      calls++
      if (calls === 1) return Effect.succeed(6)
      if (calls === 2) {
        started.resolve()
        return Effect.sleep("7 seconds").pipe(
          Effect.andThen(
            Effect.fail(
              new GitHubRequestError({
                message: "Unauthorized",
                statusCode: 401,
              }),
            ),
          ),
        )
      }
      if (calls === 3) return Effect.never
      return Effect.fail(
        new GitHubThrottledError({
          retryAt: 240_000,
          usedFallback: false,
        }),
      )
    },
  })
  const { id } = await runtime.runPromise(db.addRepository(widgets))
  await refresh(id)
  await advance(90_000)
  const pending = refresh(id)
  await started.promise
  await advance(7_000)
  await advance(3_000)
  await pending
  await expectCount(6)
  // The next Issue traversal has to acquire the same GitHub permit.
  await refresh(id)
  expect(calls).toBe(3)
  await advance(80_000)
  await refresh(id)
  expect(calls).toBe(4)
  await expectCount(6)
  const rows = await runtime.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql`SELECT pull_request_count_observed_at, pull_request_count_attempted_at FROM repository`,
    ),
  )
  expect(rows).toEqual([
    {
      pull_request_count_observed_at: 0,
      pull_request_count_attempted_at: 180_000,
    },
  ])
})

const reference = (number: number) => ({
  number,
  nativeId: String(number),
  displayId: String(number),
  url: `https://github.com/acme/widgets/issues/${number}`,
})

test("Issue and CI Gate work finish before counting; local reads, start and queue finish while GitHub is pending", async () => {
  const started = Promise.withResolvers<void>()
  const count = Promise.withResolvers<number>()
  const calls: string[] = []
  const { runtime, db, refresh, request, expectCount } = await harness({
    listReadyIssues: () => {
      calls.push("issues")
      return Effect.succeed(
        [1, 2].map((number) => ({
          ...reference(number),
          title: `Issue ${number}`,
          body: "Ready",
          state: "OPEN" as const,
          author: "test-operator",
          createdAt: new Date(),
          parent: null,
          parentPosition: null,
          hasChildren: false,
          hierarchySupported: true,
          blockedBy: number === 2 ? [reference(1)] : [],
          closingPullRequests: [],
        })),
      )
    },
    observeCiGate: () => {
      calls.push("CI")
      return Effect.succeed({
        defaultBranch: "main",
        observations: [{ identity: "1", kind: "observed" as const, runs: [] }],
      })
    },
    countOpenNonDraftPullRequests: () =>
      Effect.promise(() => {
        calls.push("count")
        started.resolve()
        return count.promise
      }),
  })
  const repo = await runtime.runPromise(db.addRepository(widgets))
  const { id } = await runtime.runPromise(
    db.updateRepositorySettings({
      ...repo,
      repositoryId: repo.id,
      defaultModel: "opencode/deepseek-v4-flash-free",
      selectedCiGateDefinitions: [
        {
          identity: "1",
          displayLabel: "CI",
          kind: "workflow",
          diagnosticMetadata: null,
        },
      ],
    }),
  )
  const pending = refresh(id)
  await started.promise
  try {
    expect(calls).toEqual(["issues", "CI", "count"])
    await expectCount(null)
    expect(
      await request(`{ issues(repositoryId: "${id}") { nativeId } }`),
    ).toEqual({
      data: {
        issues: expect.arrayContaining([{ nativeId: "1" }, { nativeId: "2" }]),
      },
    })
    for (const [action, nativeId] of [
      ["implementNow", "1"],
      ["queue", "2"],
    ]) {
      expect(
        await request(
          `mutation { ${action}(repositoryId:"${id}", nativeId:"${nativeId}") { id } }`,
        ),
      ).toEqual({
        data: { [action]: { id: expect.any(String) } },
      })
    }
    const board = await request("{ kanbanStatus { lanes { count } } }")
    expect(
      board.data.kanbanStatus.lanes.reduce(
        (sum: number, lane: { count: number }) => sum + lane.count,
        0,
      ),
    ).toBe(2)
    expect(calls).toHaveLength(3)
  } finally {
    count.resolve(3)
    await pending
  }
  await expectCount(3)
})
