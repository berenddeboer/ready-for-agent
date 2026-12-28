import { Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { createGraphqlApi } from "@ready-for-agent/graphql-api"
import { IssueReconcilerLive } from "@ready-for-agent/issue-reconciler"
import { disabledKeymaxxerLayer } from "@ready-for-agent/keymaxxer-service"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleSteps,
  RemoteExecutionUnavailableError,
  WorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"

// Real migrated SQLite, lifecycle and GraphQL. No worker consumes the jobs.
export const issueCardFixture = async ({ experimental = false } = {}) => {
  /** Why the scripted checkout cannot run remotely, and how often it was asked. */
  const remote: { problem: string | null; checks: number } = {
    problem: null,
    checks: 0,
  }
  const runtime = ManagedRuntime.make(
    Layer.merge(WorkItemLifecycleLive, IssueReconcilerLive).pipe(
      Layer.provideMerge(
        Layer.mock(LifecycleSteps, {
          localCleanup: () => Effect.void,
          removeWorktree: () => Effect.void,
          requireRemoteCheckout: () =>
            Effect.suspend(() => {
              remote.checks += 1
              return remote.problem === null
                ? Effect.void
                : Effect.fail(
                    new RemoteExecutionUnavailableError({
                      message: remote.problem,
                    }),
                  )
            }),
        }),
      ),
      Layer.provideMerge(
        stubActiveAgentBackendLayer({
          models: [
            { id: "opencode/deepseek-v4-flash-free", thinkingLevels: ["low"] },
          ],
        }),
      ),
      Layer.provideMerge(
        stubGitHubServiceLayer({
          listReadyIssues: () => Effect.succeed([]),
        }),
      ),
      Layer.provideMerge(stubGitLabServiceLayer()),
      Layer.provideMerge(stubAzureDevOpsServiceLayer()),
      Layer.provideMerge(stubLinearServiceLayer()),
      Layer.provideMerge(disabledKeymaxxerLayer),
      Layer.provideMerge(Layer.mock(LocalGit, {})),
      Layer.provideMerge(Layer.mock(DirectoryPicker, {})),
      Layer.provideMerge(DbServiceLive),
      Layer.provideMerge(SqliteQueueServiceLive),
      Layer.provideMerge(DatabaseTest),
    ),
  )
  const api = createGraphqlApi(runtime, { experimental })
  const repositoryId = await runtime.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService
      const sql = yield* SqlClient.SqlClient
      const config = yield* db.getConfig
      yield* db.updateConfig({
        ...config,
        selectedAgentBackend: "opencode",
        defaultModel: "opencode/deepseek-v4-flash-free",
        defaultThinkingLevel: "low",
      })
      const add = (name: string) =>
        db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: `acme/${name}`,
          localPath: `/repos/acme/${name}.git`,
          isBare: true,
        })
      const { id } = yield* add("widgets")
      const other = yield* add("other")
      const reference = (n: number) => ({
        issueNumber: n,
        nativeId: String(n),
        displayId: String(n),
        issueUrl: `https://github.com/acme/widgets/issues/${n}`,
      })
      for (const n of [10, 1, 2, 3, 4, 5]) {
        yield* db.storeIssue({
          repositoryId: id,
          issueNumber: n,
          title: `Issue ${n}`,
          body: "",
          url: reference(n).issueUrl,
          state: "OPEN",
          githubCreatedAt: new Date(0),
          issueAuthor: null,
          hasChildren: n === 10,
          parent: n === 10 || n === 4 ? null : reference(10),
          parentPosition: null,
          blockedBy: n === 2 ? [reference(1)] : [],
          ...(n === 5 ? { isBacklog: true as const } : {}),
        })
      }
      // Reopened #1 has a tie: the later row uses the legacy empty native ID.
      // #3 and #4 have unfinished work older than finished attempts.
      yield* sql`INSERT INTO work_item
        (id, repository_id, issue_number, issue_tracker, issue_native_id, state,
         failure_code, session_id, state_ready_at, created_at, updated_at)
        VALUES
        ('old', ${id}, 1, 'github', '1', 'abandoned', NULL, NULL, 1, 1, 1),
        ('shipped', ${id}, 1, 'github', '', 'complete', NULL, NULL, 1, 1, 1),
        ('human', ${id}, 3, NULL, NULL, 'needs_human', NULL, 'session-3', 1, 1, 1),
        ('later', ${id}, 3, 'github', '3', 'complete', NULL, 'latest-session', 2, 2, 2),
        ('retry', ${id}, 4, 'github', '4', 'failed', 'pr_status_checks_unresolved', NULL, 1, 1, 1),
        ('finished', ${id}, 4, 'github', '4', 'abandoned', NULL, NULL, 2, 2, 2),
        ('backlog', ${id}, 5, 'github', '5', 'complete', NULL, NULL, 3, 3, 3),
        ('other-tracker', ${id}, 1, 'linear', '1', 'failed', NULL, NULL, 4, 4, 4),
        ('other-native', ${id}, 2, 'github', 'other', 'implement', NULL, NULL, 4, 4, 4),
        ('other-repo', ${other.id}, 1, 'github', '1', 'implement', NULL, NULL, 5, 5, 5)`
      return id
    }),
  )
  return {
    runtime,
    remote,
    repositoryId,
    fetch: Object.assign(
      async (_url: RequestInfo | URL, init?: RequestInit) =>
        api.fetch(new Request("http://localhost/graphql", init)),
      { preconnect: fetch.preconnect },
    ),
  }
}
