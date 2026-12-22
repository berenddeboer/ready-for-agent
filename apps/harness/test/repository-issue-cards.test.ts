import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { DbService } from "@ready-for-agent/db-service"
import { createClient } from "@ready-for-agent/graphql-client"
import { WorkItemLifecycle } from "@ready-for-agent/work-item-lifecycle"
import {
  issuesQuery,
  repositoryIssueCardsQuery,
  workItemFields,
} from "../src/home-page-content.js"
import { refreshRepository } from "../src/server/repository-refresh.js"
import { issueCardFixture } from "./repository-issue-cards-fixture.js"
import { expect, spyOn, test } from "bun:test"

test("Repos reads unfinished attempts and the latest per Issue, independent of archive size", {
  timeout: 30_000,
}, async () => {
  const { runtime, repositoryId, fetch: request } = await issueCardFixture()
  const fetch = spyOn(globalThis, "fetch").mockImplementation(request)
  const cards = repositoryIssueCardsQuery(repositoryId)
  const graphql = createClient({ url: "http://localhost/graphql" })
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  const previousRead = async () => {
    const issues = await issuesQuery(repositoryId).queryFn()
    const history = await graphql.query({
      workItems: { __args: { repositoryId }, ...workItemFields },
    })
    return {
      rows: history.workItems.length,
      bytes: bytes({ data: { issues } }) + bytes({ data: history }),
    }
  }
  try {
    const before = await cards.queryFn()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(before.issues).toHaveLength(5)
    expect(before.issues.map((issue) => issue.issueNumber)).not.toContain(5)
    expect(before.workItems.map((item) => item.id)).toEqual([
      "shipped",
      "human",
      "retry",
      "later",
      "finished",
    ])
    expect(before.workItems[0]).toMatchObject({
      id: "shipped",
      issueSource: { tracker: "github", nativeId: "1" },
    })
    expect(before.workItems[1]).toMatchObject({
      status: "NEEDS_HUMAN",
      sessionId: "session-3",
    })
    expect(before.workItems[2]).toMatchObject({ canRetry: true })
    // Compare the two previous response bodies with the single card response.
    const small = await previousRead()
    expect(small.rows).toBe(9)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`WITH RECURSIVE archive(n) AS (
          VALUES(100) UNION ALL SELECT n + 1 FROM archive WHERE n < 1841
        ) INSERT INTO work_item
        (id, repository_id, issue_number, issue_tracker, issue_native_id, state,
         pull_request_number, state_ready_at, created_at, updated_at)
        SELECT 'archive-' || n, ${repositoryId}, n, 'github', CAST(n AS TEXT),
               'complete', n, n, n, n FROM archive`
        const db = yield* DbService
        expect(
          yield* db.countBlockingUnfinishedForRepository(repositoryId),
        ).toBe(2)
      }),
    )
    fetch.mockClear()
    const after = await cards.queryFn()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(after).toEqual(before)
    const large = await previousRead()
    expect(large.rows).toBe(1751)
    expect(large.bytes).toBeGreaterThan(small.bytes * 100)
    const cardBytes = bytes({ data: { repositoryIssueCards: after } })
    expect(cardBytes).toBe(bytes({ data: { repositoryIssueCards: before } }))
    expect(cardBytes).toBeLessThan(large.bytes / 100)

    const archive = await graphql.query({
      completedWorkItems: {
        __args: { page: 2, pageSize: 10 },
        items: { id: true },
        totalCount: true,
      },
      workItem: { __args: { workItemId: "archive-100" }, id: true },
    })
    expect(archive.completedWorkItems.items).toHaveLength(10)
    expect(archive.completedWorkItems.totalCount).toBe(1747)
    expect(archive.workItem.id).toBe("archive-100")

    // Decoding either superseded or unrelated history would now fail.
    await runtime.runPromise(
      SqlClient.SqlClient.use(
        (sql) =>
          sql`UPDATE work_item SET issue_number = NULL, pull_request_number = NULL WHERE id IN ('old', 'archive-100')`,
      ),
    )
    expect(await cards.queryFn()).toEqual(before)
    // Both Refresh passes must also skip finished attempts.
    await runtime.runPromise(
      refreshRepository({ repositoryId, githubOperationOrigin: "operator" }),
    )
    expect(await cards.queryFn()).toEqual({ issues: [], workItems: [] })
  } finally {
    fetch.mockRestore()
    await runtime.dispose()
  }
})

test("tied legacy and current attempts keep unfinished work and put the latest row last", async () => {
  const { runtime, repositoryId, fetch: request } = await issueCardFixture()
  const fetch = spyOn(globalThis, "fetch").mockImplementation(request)
  try {
    await runtime.runPromise(
      SqlClient.SqlClient.use(
        (sql) => sql`INSERT INTO work_item
          (id, repository_id, issue_number, issue_tracker, issue_native_id,
           state, state_ready_at, created_at, updated_at)
          VALUES
          ('legacy-open', ${repositoryId}, 2, NULL, NULL, 'needs_human', 6, 6, 6),
          ('legacy-done', ${repositoryId}, 2, 'github', '', 'complete', 6, 6, 6),
          ('current', ${repositoryId}, 2, 'github', '2', 'complete', 6, 6, 6)`,
      ),
    )
    const { workItems } =
      await repositoryIssueCardsQuery(repositoryId).queryFn()
    const attempts = workItems.filter((item) => item.issueNumber === 2)
    expect(attempts.map((item) => item.id)).toEqual(["legacy-open", "current"])
    expect(attempts.map((item) => item.issueSource?.nativeId)).toEqual([
      "2",
      "2",
    ])
  } finally {
    fetch.mockRestore()
    await runtime.dispose()
  }
})

test("fresh cards reflect a queued blocked Issue and restore eligibility after Reset", async () => {
  const { runtime, repositoryId, fetch: request } = await issueCardFixture()
  const fetch = spyOn(globalThis, "fetch").mockImplementation(request)
  try {
    const cards = repositoryIssueCardsQuery(repositoryId)
    const before = await cards.queryFn()
    const held = await runtime.runPromise(
      WorkItemLifecycle.use((lifecycle) => lifecycle.queue(repositoryId, "2")),
    )
    const queued = await cards.queryFn()
    expect(queued.workItems.find((item) => item.id === held.id)).toMatchObject({
      status: "WAITING_FOR_BLOCKERS",
      statusMessage: "Queued — waiting for #1",
    })
    await runtime.runPromise(
      WorkItemLifecycle.use((lifecycle) => lifecycle.reset(held.id)),
    )
    expect(await cards.queryFn()).toEqual(before)
  } finally {
    fetch.mockRestore()
    await runtime.dispose()
  }
})
