import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { persistedIssueIdentity } from "@ready-for-agent/lifecycle-model"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  JOBS_COMPLETED_WINDOW_MS,
  KANBAN_FAILED_LIMIT,
  LifecycleSteps,
  type LifecycleStepsShape,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  type WorkItemRecord,
  isJobsCompletedWorkItemState,
  isJobsFailedWorkItem,
  isJobsWorkingWorkItem,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

const NOW = Date.parse("2026-08-12T12:00:00.000Z")
const WINDOW_START = NOW - JOBS_COMPLETED_WINDOW_MS

const unused = () => Effect.die("Lifecycle steps are not run by these tests")
const unusedSteps: LifecycleStepsShape = {
  createWorktree: unused,
  installDependencies: unused,
  implement: unused,
  assessChanges: unused,
  preCommit: unused,
  review: unused,
  commit: unused,
  createPr: unused,
  watchPrStatusChecks: unused,
  resolvePrMergeConflict: unused,
  investigatePrStatusChecks: unused,
  markPrReadyForReview: unused,
  decidePrMerge: unused,
  mergePr: unused,
  closeIssue: unused,
  localCleanup: unused,
  removeWorktree: unused,
}

type Query = { readonly sql: string; readonly params: readonly unknown[] }

/** Runs a test on a real database, recording the SQL each read sends. */
const runTest = <A, E>(
  test: (
    queries: Query[],
  ) => Effect.Effect<A, E, WorkItemLifecycle | DbService | SqlClient.SqlClient>,
) => {
  const queries: Query[] = []
  const RecordingDatabase = Layer.effect(
    SqlClient.SqlClient,
    Effect.map(
      SqlClient.SqlClient,
      (client) =>
        new Proxy(client, {
          get: (target, property, receiver) =>
            property === "unsafe"
              ? (sql: string, params: readonly unknown[] = []) => {
                  queries.push({ sql, params })
                  return target.unsafe(sql, params)
                }
              : Reflect.get(target, property, receiver),
        }),
    ),
  ).pipe(Layer.provide(DatabaseTest))
  const layer = WorkItemLifecycleLive.pipe(
    Layer.provideMerge(stubActiveAgentBackendLayer()),
    Layer.provideMerge(stubGitHubServiceLayer()),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(
      Layer.succeed(LifecycleSteps, LifecycleSteps.of(unusedSteps)),
    ),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(RecordingDatabase),
  )
  return Effect.runPromise(
    TestClock.setTime(NOW).pipe(
      Effect.andThen(Effect.suspend(() => test(queries))),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  )
}

const seedRepository = (id: string, projectPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(
      `INSERT INTO repository (
         id, forge, forge_host, project_path, local_path, is_bare, paused,
         issues_reconciled_at, created_at, updated_at
       ) VALUES (?, 'github', 'github.com', ?, ?, 1, 0, NULL, ?, ?)`,
      [id, projectPath, `/tmp/${id}`, NOW, NOW],
    )
  })

const seedIssue = (
  repositoryId: string,
  issueNumber: number,
  isBacklog = false,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe(
      `INSERT INTO issue (
         id, repository_id, issue_number, issue_native_id, issue_display_id,
         title, body, url, state, github_created_at, is_backlog, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'Issue', '', ?, 'OPEN', ?, ?, ?, ?)`,
      [
        `issue-${repositoryId.slice(-1)}${String(issueNumber).padStart(25, "0")}`,
        repositoryId,
        issueNumber,
        String(issueNumber),
        String(issueNumber),
        `https://github.com/acme/${repositoryId}/issues/${issueNumber}`,
        NOW,
        isBacklog ? 1 : 0,
        NOW,
        NOW,
      ],
    )
  })

const seedWorkItem = (input: {
  readonly id: string
  readonly repositoryId: string
  /** Null seeds a CI Repair, which has no Issue. */
  readonly issueNumber: number | null
  readonly state: string
  readonly failureCode?: string
  readonly createdAt?: number
  readonly stateReadyAt?: number
  readonly stepRuns?: number
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const createdAt = input.createdAt ?? NOW
    const stateReadyAt = input.stateReadyAt ?? createdAt
    yield* sql.unsafe(
      `INSERT INTO work_item (
         id, repository_id, origin, issue_number, issue_native_id,
         issue_title, state, state_ready_at, failure_code, created_at,
         updated_at
       ) VALUES (?, ?, ?, ?, ?, 'Work', ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.repositoryId,
        input.issueNumber === null ? "ci_repair" : "issue",
        input.issueNumber,
        // Failures use the legacy form, which has only an Issue number.
        input.issueNumber === null || input.state === "failed"
          ? null
          : String(input.issueNumber),
        input.state,
        stateReadyAt,
        input.failureCode ?? null,
        createdAt,
        stateReadyAt,
      ],
    )
    for (let index = 0; index < (input.stepRuns ?? 0); index += 1) {
      // Ids descend and queued_at repeats, so only rowid keeps the run order.
      const stepRunId = `srun-${input.id}-${99 - index}`
      yield* sql.unsafe(
        `INSERT INTO step_run (
           id, work_item_id, step, status, queued_at, started_at, finished_at,
           created_at, updated_at
         ) VALUES (?, ?, 'investigate_pr_status_checks', 'succeeded',
           ?, ?, ?, ?, ?)`,
        [
          stepRunId,
          input.id,
          createdAt + Math.floor(index / 2),
          createdAt + index,
          createdAt + index + 5,
          createdAt,
          createdAt,
        ],
      )
      yield* sql.unsafe(
        `INSERT INTO pr_status_check (
           id, work_item_id, external_id, name, outcome, handled_at,
           handled_by_step_run_id, observed_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'ci', ?, ?, ?, ?, ?, ?)`,
        [
          `psc-${stepRunId}`,
          input.id,
          stepRunId,
          index % 2 === 0 ? "red" : "green",
          index === 0 ? null : createdAt,
          index === 0 ? null : stepRunId,
          createdAt,
          createdAt,
          createdAt,
        ],
      )
    }
  })

/**
 * The selection the Pipeline made before BER-190: load every Repository's
 * whole history, then apply Issue relevance and the global windows.
 */
const selectFromWholeHistory = Effect.gen(function* () {
  const db = yield* DbService
  const lifecycle = yield* WorkItemLifecycle
  const all: WorkItemRecord[] = []
  for (const repository of yield* db.listRepositories) {
    const issues = yield* db.listIssues(repository.id, {
      includeBacklog: true,
    })
    const relevant = new Set(
      issues.map((issue) => persistedIssueIdentity(issue).nativeId),
    )
    for (const item of yield* lifecycle.listWorkItemsForRepository(
      repository.id,
    )) {
      if (
        item.origin !== "issue" ||
        !isJobsFailedWorkItem(item) ||
        relevant.has(item.issueSource.nativeId)
      ) {
        all.push(item)
      }
    }
  }
  return [
    ...all.filter(isJobsWorkingWorkItem),
    ...all
      .filter(isJobsFailedWorkItem)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, KANBAN_FAILED_LIMIT),
    ...all.filter(
      (item) =>
        isJobsCompletedWorkItemState(item.state) &&
        item.stateReadyAt.getTime() >= WINDOW_START,
    ),
  ]
})

/** The stable sorts the lanes apply, so ties expose the input order. */
const inLaneOrder = (items: readonly WorkItemRecord[]) => ({
  merged: items
    .filter((item) => isJobsCompletedWorkItemState(item.state))
    .sort((a, b) => b.stateReadyAt.getTime() - a.stateReadyAt.getTime()),
  others: items
    .filter((item) => !isJobsCompletedWorkItemState(item.state))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
})

const REPO_1 = `repo-${"1".padStart(26, "0")}`
const REPO_2 = `repo-${"2".padStart(26, "0")}`
const REPO_3 = `repo-${"3".padStart(26, "0")}`

// Id order differs from the path order that decides ties between Repositories.
const REPOSITORIES = [
  [REPO_1, "acme/Zulu"],
  [REPO_2, "acme/alpha"],
  [REPO_3, "acme/Mike"],
] as const

const seedMixedHistory = Effect.gen(function* () {
  for (const [repositoryId, projectPath] of REPOSITORIES) {
    yield* seedRepository(repositoryId, projectPath)
    const seed = (
      name: string,
      issueNumber: number | null,
      rest: Omit<
        Parameters<typeof seedWorkItem>[0],
        "id" | "repositoryId" | "issueNumber"
      >,
    ) =>
      seedWorkItem({
        id: `wi-${repositoryId}-${name}`,
        repositoryId,
        issueNumber,
        stepRuns: 4,
        ...rest,
      })
    // Old unfinished, needs-human and retryable work stays without an Issue.
    const old = NOW - 90 * JOBS_COMPLETED_WINDOW_MS
    yield* seed("implement", 1, { state: "implement", createdAt: old })
    yield* seed("human", 2, { state: "needs_human", createdAt: old })
    yield* seed("retryable", 3, {
      state: "failed",
      failureCode: "pr_status_checks_unresolved",
      createdAt: old,
    })
    // Ten tied failures per Repository: the limit of 15 cuts through a tie.
    for (let index = 0; index < 10; index += 1) {
      yield* seedIssue(repositoryId, 100 + index, index % 2 === 0)
      yield* seed(`failed-${index}`, 100 + index, {
        state: "failed",
        ...(index % 2 === 0 ? { failureCode: "agent_failed" } : {}),
        createdAt: NOW - Math.floor(index / 4) * 1_000,
      })
    }
    // Newer than every relevant failure, but its Issue is gone.
    yield* seed("irrelevant", 200, { state: "failed", createdAt: NOW + 1 })
    yield* seed("ci-repair", null, { state: "failed", createdAt: NOW })
    for (const [index, stateReadyAt] of [
      NOW,
      NOW,
      WINDOW_START + 1,
      WINDOW_START,
      WINDOW_START - 1,
      old,
    ].entries()) {
      yield* seed(`done-${index}`, 300 + index, {
        state: index % 2 === 0 ? "complete" : "abandoned",
        createdAt: old,
        stateReadyAt,
      })
    }
  }
})

describe("listKanbanWorkItems", () => {
  it("matches the selection made from the whole history, including ties", () =>
    runTest(() =>
      Effect.gen(function* () {
        yield* seedMixedHistory
        const lifecycle = yield* WorkItemLifecycle
        const expected = yield* selectFromWholeHistory
        const actual = yield* lifecycle.listKanbanWorkItems()

        // Whole records: timing, retry state, handoffs and Step Run order.
        expect(inLaneOrder(actual)).toEqual(inLaneOrder(expected))
        const ids = actual.map((item) => item.id as string)
        expect(ids.filter((id) => id.includes("done"))).toHaveLength(3 * 4)
        expect(ids.filter((id) => /-(failed|ci-repair)/.test(id))).toHaveLength(
          KANBAN_FAILED_LIMIT,
        )
        expect(ids.some((id) => id.includes("irrelevant"))).toBe(false)
        expect(
          actual[0]?.stepRuns.map((run) => run.id.slice(-2) as string),
        ).toEqual(["99", "98", "97", "96"])
      }),
    ))

  it("filters one Repository after the global failure limit", () =>
    runTest(() =>
      Effect.gen(function* () {
        yield* seedMixedHistory
        const lifecycle = yield* WorkItemLifecycle
        const all = yield* lifecycle.listKanbanWorkItems()
        for (const [repositoryId] of REPOSITORIES) {
          expect(yield* lifecycle.listKanbanWorkItems(repositoryId)).toEqual(
            all.filter((item) => item.repositoryId === repositoryId),
          )
        }
      }),
    ))

  it("loads Step Runs for visible work only, without a temporary sort", () =>
    runTest((queries) =>
      Effect.gen(function* () {
        yield* seedMixedHistory
        const sql = yield* SqlClient.SqlClient
        const lifecycle = yield* WorkItemLifecycle
        const read = Effect.gen(function* () {
          queries.length = 0
          const items = yield* lifecycle.listKanbanWorkItems()
          const loads = queries.filter(({ sql }) =>
            /FROM step_run\s+WHERE work_item_id IN/.test(sql),
          )
          let rows = 0
          let plan = ""
          for (const load of loads) {
            rows += (yield* sql.unsafe(load.sql, load.params)).length
            const steps = yield* sql.unsafe<{ detail: string }>(
              `EXPLAIN QUERY PLAN ${load.sql}`,
              load.params,
            )
            plan += steps.map((step) => step.detail).join("\n")
          }
          return { items, loads: loads.length, rows, plan }
        })

        const before = yield* read
        expect(before.loads).toBe(1)
        expect(before.rows).toBe(before.items.length * 4)
        expect(before.plan).toContain("step_run_work_item_id_queued_at_idx")
        expect(before.plan).not.toContain("TEMP B-TREE")

        for (let index = 0; index < 100; index += 1) {
          yield* seedWorkItem({
            id: `wi-history-${index}`,
            repositoryId: REPO_1,
            issueNumber: 1_000 + index,
            state: "complete",
            stateReadyAt: WINDOW_START - 1 - index,
            stepRuns: 10,
          })
        }
        const after = yield* read
        expect(after.rows).toBe(before.rows)
        expect(after.items).toEqual(before.items)

        // The history itself stays available to explicit reads.
        const history = yield* lifecycle.listWorkItemsForIssue(REPO_1, "1000")
        expect(history[0]?.stepRuns).toHaveLength(10)
      }),
    ))
})
