import { Effect, Fiber, Layer, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import {
  DatabaseError,
  DbService,
  DbServiceLive,
  GuaranteedMinAgentTurnsExceedsCapError,
  InvalidConfigInputError,
  InvalidIssueInputError,
  InvalidRepositoryInputError,
  InvalidRepositorySettingsError,
  LocalPathInUseError,
  RepositoryAlreadyExistsError,
  RepositoryHasRunningStepError,
  RepositoryIdentityChangeBlockedError,
  RepositoryNotFoundError,
  type UpdateRepositorySettingsInput,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

describe("DbService", () => {
  const TestLayer = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))

  type TestRequirements = Layer.Layer.Success<typeof TestLayer>

  const runTest = <A, E>(
    test: Effect.Effect<A, E, TestRequirements>,
  ): Promise<A> => Effect.runPromise(Effect.provide(test, TestLayer))

  const sampleInput = {
    forge: "github",
    forgeHost: "github.com",
    projectPath: "acme/widgets",
    localPath: "/repos/acme/widgets.git",
    isBare: true,
  }

  const sampleIssueFields = {
    body: "Issue body",
    url: "https://github.com/acme/widgets/issues/42",
    state: "OPEN" as const,
    issueAuthor: null,
    parent: null,
    parentPosition: null,
    hasChildren: false,
    blockedBy: [],
  }

  const linearWorkflowSelection = {
    teamId: "team-eng",
    teamKey: "ENG",
    teamName: "Engineering",
    inProgressStateId: "progress",
    inProgressStateName: "In Progress",
    doneStateId: "done",
    doneStateName: "Done",
  }

  const settingsInput = (
    repositoryId: string,
    extra: Partial<UpdateRepositorySettingsInput> = {},
  ): UpdateRepositorySettingsInput => ({
    repositoryId,
    paused: true,
    defaultModel: null,
    defaultThinkingLevel: null,
    reviewModel: null,
    reviewThinkingLevel: null,
    mergePolicy: "off",
    includeAllIssueAuthors: false,
    waitForReadyForReviewChecks: true,
    ...extra,
  })

  const insertWorkItem = (
    sql: SqlClient.SqlClient,
    input: {
      readonly id: string
      readonly repositoryId: string
      readonly issueNumber: number
      readonly state?: string
      readonly agentBackend?: string
      readonly explicitProfile?: {
        readonly buildModel: string
        readonly buildThinkingLevel: string | null
        readonly reviewSameAsBuild?: boolean
        readonly reviewModel?: string | null
        readonly reviewThinkingLevel?: string | null
      }
    },
  ) => {
    const now = Date.now()
    const state = input.state ?? "implement"
    const agentBackend = input.agentBackend ?? "opencode"
    const profile = input.explicitProfile
    const nativeId = String(input.issueNumber)
    if (profile === undefined) {
      return sql.unsafe(
        `INSERT INTO work_item (
           id, repository_id, issue_number, issue_native_id, issue_display_id,
           state, state_ready_at, agent_backend, worktree_path, session_id,
           failure_code, failure_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
        [
          input.id,
          input.repositoryId,
          input.issueNumber,
          nativeId,
          nativeId,
          state,
          now,
          agentBackend,
          now,
          now,
        ],
      )
    }
    const sameAsBuild = profile.reviewSameAsBuild !== false
    return sql.unsafe(
      `INSERT INTO work_item (
         id, repository_id, issue_number, issue_native_id, issue_display_id,
         state, state_ready_at, agent_backend, execution_profile_present,
         execution_profile_build_model, execution_profile_build_thinking_level,
         execution_profile_review_same_as_build,
         execution_profile_review_model, execution_profile_review_thinking_level,
         worktree_path, session_id, failure_code, failure_message,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      [
        input.id,
        input.repositoryId,
        input.issueNumber,
        nativeId,
        nativeId,
        state,
        now,
        agentBackend,
        profile.buildModel,
        profile.buildThinkingLevel,
        sameAsBuild ? 1 : 0,
        sameAsBuild ? null : (profile.reviewModel ?? null),
        sameAsBuild ? null : (profile.reviewThinkingLevel ?? null),
        now,
        now,
      ],
    )
  }

  const readWorkItemProfile = (sql: SqlClient.SqlClient, id: string) =>
    sql.unsafe(
      `SELECT agent_backend AS agentBackend,
              execution_profile_present AS executionProfilePresent,
              execution_profile_build_model AS buildModel,
              execution_profile_build_thinking_level AS buildThinkingLevel,
              execution_profile_review_same_as_build AS reviewSameAsBuild,
              execution_profile_review_model AS reviewModel,
              execution_profile_review_thinking_level AS reviewThinkingLevel
       FROM work_item WHERE id = ?`,
      [id],
    )

  describe("config", () => {
    it("preserves remote settings on omitted updates and clears them on null", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const initial = yield* db.getConfig
          expect(initial.remoteExecution).toBeUndefined()
          const remoteExecution = {
            profile: "dev",
            region: "ap-southeast-2",
            architecture: "ARM_64",
            memoryMiB: 4096,
            lifetimeSeconds: 28800,
          } as const
          yield* db.updateConfig({ ...initial, remoteExecution })
          expect((yield* db.getConfig).remoteExecution).toEqual(remoteExecution)
          yield* db.updateConfig(initial)
          expect((yield* db.getConfig).remoteExecution).toEqual(remoteExecution)
          yield* db.updateConfig({ ...initial, remoteExecution: null })
          expect((yield* db.getConfig).remoteExecution).toBeUndefined()
        }),
      ))

    it("leaves invalid remote settings inactive and preserves them on unrelated saves", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const initial = yield* db.getConfig
          yield* sql.unsafe(
            "UPDATE config SET remote_execution = 'invalid' WHERE id = 'default'",
          )
          expect((yield* db.getConfig).remoteExecution).toBeUndefined()
          yield* db.updateConfig(initial)
          expect(
            yield* sql.unsafe(
              "SELECT remote_execution FROM config WHERE id = 'default'",
            ),
          ).toEqual([{ remote_execution: "invalid" }])
        }),
      ))

    it("returns null build model on empty DB and persists updates", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          expect(yield* db.getConfig).toEqual({
            selectedAgentBackend: "opencode",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })

          expect(
            yield* db.updateConfig({
              selectedAgentBackend: "opencode",
              defaultModel: "  anthropic/claude-sonnet-4-5  ",
              defaultThinkingLevel: "  high  ",
              reviewModel: "  anthropic/claude-opus-4-6  ",
              reviewThinkingLevel: "  max  ",
              maxConcurrentAgentTurns: 4,
              maxConcurrentWorkItems: 5,
            }),
          ).toEqual({
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            maxConcurrentAgentTurns: 4,
            maxConcurrentWorkItems: 5,
          })
          expect(yield* db.getConfig).toEqual({
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            maxConcurrentAgentTurns: 4,
            maxConcurrentWorkItems: 5,
          })
        }),
      ))

    it("accepts Grok Build as a selectable Agent Backend", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          expect(
            yield* db.updateConfig({
              selectedAgentBackend: "grok",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 2,
              maxConcurrentWorkItems: 5,
            }),
          ).toMatchObject({ selectedAgentBackend: "grok" })
        }),
      ))

    it("remembers harness and repository model prefs per Agent Backend", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: "openai/gpt-5.6-terra",
            reviewThinkingLevel: "max",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          const repository = yield* db.addRepository(sampleInput)
          yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: false,
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: "openai/gpt-5.6-terra",
            reviewThinkingLevel: "max",
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const switched = yield* db.updateConfig({
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          expect(switched).toEqual({
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          expect(yield* db.getBackendModelPrefs("opencode")).toEqual({
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: "openai/gpt-5.6-terra",
            reviewThinkingLevel: "max",
          })
          expect(yield* db.getBackendModelPrefs("grok")).toEqual({
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          })

          // Repository flat columns project the Active backend's prefs (empty for grok).
          const reposAfterSwitch = yield* db.listRepositories
          expect(reposAfterSwitch).toHaveLength(1)
          expect(reposAfterSwitch[0]).toMatchObject({
            id: repository.id,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          })

          // Switching back restores OpenCode harness prefs and repository projection.
          const restored = yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: "openai/gpt-5.6-terra",
            reviewThinkingLevel: "max",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          expect(restored).toMatchObject({
            selectedAgentBackend: "opencode",
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
          })
          const reposRestored = yield* db.listRepositories
          expect(reposRestored[0]).toMatchObject({
            id: repository.id,
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: "openai/gpt-5.6-terra",
            reviewThinkingLevel: "max",
          })
        }),
      ))

    it("rejects Agent Backend change while a Needs Human Work Item exists", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               worktree_path, session_id, failure_code, failure_message,
               created_at, updated_at
             ) VALUES (?, ?, 42, 'needs_human', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-needs-human-backend", repository.id, now, now, now],
          )

          const error = yield* Effect.flip(
            db.updateConfig({
              selectedAgentBackend: "grok",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 2,
              maxConcurrentWorkItems: 5,
            }),
          )
          expect(error).toMatchObject({
            _tag: "AgentBackendChangeBlockedError",
            unfinishedWorkItemCount: 1,
            scope: "global",
          })
        }),
      ))

    it("allows default Agent Backend change when only explicit-override Repositories have unfinished Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const inheriting = yield* db.addRepository(sampleInput)
          const overridden = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          yield* db.updateRepositorySettings({
            repositoryId: overridden.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          const now = Date.now()
          // Unfinished only on the explicit-override repository.
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               worktree_path, session_id, failure_code, failure_message,
               created_at, updated_at
             ) VALUES (?, ?, 1, 'implement', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-override-only", overridden.id, now, now, now],
          )
          // Terminal WIP on inheriting repo must not block.
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               worktree_path, session_id, failure_code, failure_message,
               created_at, updated_at
             ) VALUES (?, ?, 2, 'complete', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-inheriting-done", inheriting.id, now, now, now],
          )

          const switched = yield* db.updateConfig({
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          expect(switched.selectedAgentBackend).toBe("grok")
          // Fleet total still counts the unfinished override WI.
          expect(yield* db.countUnfinishedWorkItems).toBe(1)
        }),
      ))

    it("blocks default Agent Backend change only for unfinished Work Items on inheriting Repositories", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const inheriting = yield* db.addRepository(sampleInput)
          const overridden = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          yield* db.updateRepositorySettings({
            repositoryId: overridden.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               agent_backend, worktree_path, session_id, failure_code,
               failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'needs_human', ?, 'opencode', NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-inheriting-block", inheriting.id, now, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               agent_backend, worktree_path, session_id, failure_code,
               failure_message, created_at, updated_at
             ) VALUES (?, ?, 2, 'implement', ?, 'grok', NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-override-wip", overridden.id, now, now, now],
          )

          const error = yield* Effect.flip(
            db.updateConfig({
              selectedAgentBackend: "grok",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 2,
              maxConcurrentWorkItems: 5,
            }),
          )
          // Blocking count is inheriting only (1), not fleet total (2).
          expect(error).toMatchObject({
            _tag: "AgentBackendChangeBlockedError",
            unfinishedWorkItemCount: 1,
            scope: "global",
          })
          expect(yield* db.countUnfinishedWorkItems).toBe(2)
          expect(yield* db.countBlockingUnfinishedForGlobalDefault).toBe(1)
          expect(
            yield* db.countBlockingUnfinishedForRepository(overridden.id),
          ).toBe(1)
          // Harness default (opencode) ∪ repository override (grok). Captures
          // match those same ids in this fixture.
          expect(yield* db.listSelectedOrInUseBackendIds).toEqual([
            "opencode",
            "grok",
          ])
        }),
      ))

    it("allows default Agent Backend change when only explicit-profile Work Items are unfinished on inheriting Repositories", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const inheriting = yield* db.addRepository(sampleInput)
          yield* insertWorkItem(sql, {
            id: "wi-explicit-inheriting",
            repositoryId: inheriting.id,
            issueNumber: 7,
            agentBackend: "grok",
            explicitProfile: {
              buildModel: "grok-code",
              buildThinkingLevel: "high",
            },
          })

          expect(yield* db.countUnfinishedWorkItems).toBe(1)
          expect(yield* db.countBlockingUnfinishedForGlobalDefault).toBe(0)
          expect(
            yield* db.countBlockingUnfinishedForRepository(inheriting.id),
          ).toBe(0)

          const switched = yield* db.updateConfig({
            selectedAgentBackend: "claude",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          expect(switched.selectedAgentBackend).toBe("claude")
          expect(yield* db.countUnfinishedWorkItems).toBe(1)
          const profile = (yield* readWorkItemProfile(
            sql,
            "wi-explicit-inheriting",
          ))[0]
          expect(profile).toMatchObject({
            agentBackend: "grok",
            executionProfilePresent: 1,
            buildModel: "grok-code",
            buildThinkingLevel: "high",
            reviewSameAsBuild: 1,
            reviewModel: null,
            reviewThinkingLevel: null,
          })
          expect(yield* db.listSelectedOrInUseBackendIds).toEqual([
            "claude",
            "grok",
          ])
        }),
      ))

    it("blocks default Agent Backend change only for ordinary inheriting Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const inheriting = yield* db.addRepository(sampleInput)
          const overridden = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          yield* db.updateRepositorySettings({
            repositoryId: overridden.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          yield* insertWorkItem(sql, {
            id: "wi-ordinary-inheriting",
            repositoryId: inheriting.id,
            issueNumber: 1,
            state: "needs_human",
            agentBackend: "opencode",
          })
          yield* insertWorkItem(sql, {
            id: "wi-explicit-inheriting",
            repositoryId: inheriting.id,
            issueNumber: 2,
            agentBackend: "claude",
            explicitProfile: {
              buildModel: "claude-opus",
              buildThinkingLevel: null,
            },
          })
          yield* insertWorkItem(sql, {
            id: "wi-ordinary-override",
            repositoryId: overridden.id,
            issueNumber: 3,
            agentBackend: "grok",
          })

          const error = yield* Effect.flip(
            db.updateConfig({
              selectedAgentBackend: "grok",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 2,
              maxConcurrentWorkItems: 5,
            }),
          )
          expect(error).toMatchObject({
            _tag: "AgentBackendChangeBlockedError",
            unfinishedWorkItemCount: 1,
            scope: "global",
          })
          expect(yield* db.countUnfinishedWorkItems).toBe(3)
          expect(yield* db.countBlockingUnfinishedForGlobalDefault).toBe(1)
          expect(
            yield* db.countBlockingUnfinishedForRepository(inheriting.id),
          ).toBe(1)
          expect(
            yield* db.countBlockingUnfinishedForRepository(overridden.id),
          ).toBe(1)
        }),
      ))

    it("includes unfinished Work Item captured backends that are not selected", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          // Config default remains opencode; no repository overrides.
          const repository = yield* db.addRepository(sampleInput)
          const now = Date.now()
          // Capture-only: unfinished WI on grok while nothing selects grok.
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               agent_backend, worktree_path, session_id, failure_code,
               failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'implement', ?, 'grok', NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-capture-only-grok", repository.id, now, now, now],
          )
          // Harness default first, then remaining sorted.
          expect(yield* db.listSelectedOrInUseBackendIds).toEqual([
            "opencode",
            "grok",
          ])
        }),
      ))

    it("orders listSelectedOrInUse with harness default first when default is not opencode", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          yield* db.updateConfig({
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          const repository = yield* db.addRepository(sampleInput)
          const now = Date.now()
          // Unfinished capture keeps opencode selected-or-in-use.
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               agent_backend, worktree_path, session_id, failure_code,
               failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'implement', ?, 'opencode', NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-capture-opencode", repository.id, now, now, now],
          )
          expect(yield* db.listSelectedOrInUseBackendIds).toEqual([
            "grok",
            "opencode",
          ])
        }),
      ))

    it("rejects unknown Agent Backend ids", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const error = yield* Effect.flip(
            db.updateConfig({
              selectedAgentBackend: "not-a-backend",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 2,
              maxConcurrentWorkItems: 5,
            }),
          )
          expect(error).toBeInstanceOf(InvalidConfigInputError)
          expect(error).toMatchObject({ field: "selectedAgentBackend" })
        }),
      ))

    it("rejects a whitespace-only selectedAgentBackend", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const error = yield* Effect.flip(
            db.updateConfig({
              selectedAgentBackend: "  ",
              defaultModel: "anthropic/claude-sonnet-4-5",
              defaultThinkingLevel: "high",
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 2,
              maxConcurrentWorkItems: 5,
            }),
          )
          expect(error).toBeInstanceOf(InvalidConfigInputError)
          expect(error).toMatchObject({ field: "selectedAgentBackend" })
        }),
      ))

    it("accepts a same-backend update with defaultModel null (inherit)", () =>
      // Issue #33: getConfig can return defaultModel: null as a valid resting
      // state ("no explicit override"), so updateConfig must accept writing
      // that same state back when selectedAgentBackend is unchanged, without
      // requiring an unrelated concrete model value.
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })

          const updated = yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: null,
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 6,
            maxConcurrentWorkItems: 5,
          })
          expect(updated).toMatchObject({
            selectedAgentBackend: "opencode",
            defaultModel: null,
            maxConcurrentAgentTurns: 6,
          })
          expect(yield* db.getConfig).toMatchObject({
            selectedAgentBackend: "opencode",
            defaultModel: null,
            maxConcurrentAgentTurns: 6,
          })
        }),
      ))

    it("treats a whitespace-only defaultModel the same as null on a same-backend update", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const updated = yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: " ",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          expect(updated.defaultModel).toBeNull()
        }),
      ))

    it("rejects non-positive max concurrent OpenCode sessions", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          for (const value of [0, -1, 1.5, Number.NaN]) {
            const error = yield* Effect.flip(
              db.updateConfig({
                selectedAgentBackend: "opencode",
                defaultModel: "anthropic/claude-sonnet-4-5",
                defaultThinkingLevel: "high",
                reviewModel: null,
                reviewThinkingLevel: null,
                maxConcurrentAgentTurns: value,
                maxConcurrentWorkItems: 5,
              }),
            )
            expect(error).toBeInstanceOf(InvalidConfigInputError)
            expect(error).toMatchObject({
              field: "maxConcurrentAgentTurns",
            })
          }
        }),
      ))

    it("rejects non-positive max concurrent Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          for (const value of [0, -1, 1.5, Number.NaN]) {
            const error = yield* Effect.flip(
              db.updateConfig({
                selectedAgentBackend: "opencode",
                defaultModel: "anthropic/claude-sonnet-4-5",
                defaultThinkingLevel: "high",
                reviewModel: null,
                reviewThinkingLevel: null,
                maxConcurrentAgentTurns: 2,
                maxConcurrentWorkItems: value,
              }),
            )
            expect(error).toBeInstanceOf(InvalidConfigInputError)
            expect(error).toMatchObject({
              field: "maxConcurrentWorkItems",
            })
          }
        }),
      ))

    it("rejects lowering maxConcurrentAgentTurns below the sum of Repository guarantees", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repoA = yield* db.addRepository(sampleInput)
          const repoB = yield* db.addRepository({
            ...sampleInput,
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
          })
          yield* db.updateRepositorySettings({
            repositoryId: repoA.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 1,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          yield* db.updateRepositorySettings({
            repositoryId: repoB.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 1,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const error = yield* Effect.flip(
            db.updateConfig({
              selectedAgentBackend: "opencode",
              defaultModel: "anthropic/claude-sonnet-4-5",
              defaultThinkingLevel: "high",
              reviewModel: null,
              reviewThinkingLevel: null,
              maxConcurrentAgentTurns: 1,
              maxConcurrentWorkItems: 5,
            }),
          )
          expect(error).toBeInstanceOf(GuaranteedMinAgentTurnsExceedsCapError)
          expect(error).toMatchObject({
            maxConcurrentAgentTurns: 1,
            sumOfGuaranteedMinConcurrentAgentTurns: 2,
          })

          // The rejected write did not persist.
          expect((yield* db.getConfig).maxConcurrentAgentTurns).toBe(2)
        }),
      ))

    it("allows lowering maxConcurrentAgentTurns down to exactly the sum of Repository guarantees", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 1,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const updated = yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 1,
            maxConcurrentWorkItems: 5,
          })
          expect(updated.maxConcurrentAgentTurns).toBe(1)
        }),
      ))
  })

  describe("addRepository", () => {
    it("publishes successful membership changes", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const changes = yield* db.repositoryChanges.pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          )
          yield* Effect.yieldNow

          const repository = yield* db.addRepository(sampleInput)
          yield* db.removeRepository(repository.id)

          expect(yield* Fiber.join(changes)).toEqual([undefined, undefined])
        }),
      ))

    it("inserts a repository paused with a repo- prefixed id", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)

          expect(repo.id.startsWith("repo-")).toBe(true)
          expect(repo.forge).toBe("github")
          expect(repo.issueTracker).toBe("github")
          expect(repo.forgeHost).toBe("github.com")
          expect(repo.projectPath).toBe("acme/widgets")
          expect(repo.localPath).toBe("/repos/acme/widgets.git")
          expect(repo.isBare).toBe(true)
          expect(repo.paused).toBe(true)
          expect(repo.selectedAgentBackend).toBeNull()
          expect(repo.defaultModel).toBeNull()
          expect(repo.defaultThinkingLevel).toBeNull()
          expect(repo.reviewModel).toBeNull()
          expect(repo.reviewThinkingLevel).toBeNull()
          expect(repo.mergePolicy).toBe("off")
          expect(repo.guaranteedMinConcurrentAgentTurns).toBeNull()
          expect(repo.includeAllIssueAuthors).toBe(false)
          expect(repo.waitForReadyForReviewChecks).toBe(true)
          expect(repo.automaticCiRepair).toBe(false)
          expect(repo.issuesReconciledAt).toBeNull()
        }),
      ))

    it("selects each hosting Forge as the default Issue Tracker", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const gitlab = yield* db.addRepository({
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            localPath: "/repos/gitlab/oauth_client",
            isBare: true,
          })
          const azure = yield* db.addRepository({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/azure/widgets",
            isBare: true,
          })

          expect(gitlab.issueTracker).toBe("gitlab")
          expect(azure.issueTracker).toBe("azure-devops")
          expect(gitlab.linearProjectId).toBeNull()
          expect(azure.linearWorkflowStatuses).toEqual([])
        }),
      ))

    it("trims input fields", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "  acme/widgets  ",
            localPath: "  /repos/acme/widgets.git  ",
            isBare: false,
          })

          expect(repo.projectPath).toBe("acme/widgets")
          expect(repo.localPath).toBe("/repos/acme/widgets.git")
          expect(repo.isBare).toBe(false)
          expect(repo.paused).toBe(true)
        }),
      ))

    it("rejects empty fields", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const error = yield* Effect.flip(
            db.addRepository({
              ...sampleInput,
              projectPath: "   ",
            }),
          )

          expect(error).toBeInstanceOf(InvalidRepositoryInputError)
          if (error instanceof InvalidRepositoryInputError) {
            expect(error.field).toBe("projectPath")
          }
        }),
      ))

    it("fails when github identity already exists (case-insensitive)", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.addRepository(sampleInput)

          const error = yield* Effect.flip(
            db.addRepository({
              ...sampleInput,
              forge: "github",
              forgeHost: "github.com",
              projectPath: "Acme/Widgets",
              localPath: "/other/path",
            }),
          )

          expect(error).toBeInstanceOf(RepositoryAlreadyExistsError)
        }),
      ))

    it("fails when local path is already in use", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.addRepository(sampleInput)

          const error = yield* Effect.flip(
            db.addRepository({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "other/repo",
              localPath: sampleInput.localPath,
              isBare: true,
            }),
          )

          expect(error).toBeInstanceOf(LocalPathInUseError)
        }),
      ))

    it("preserves display casing of Project Path", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "AcmeCorp/MyWidgets",
            localPath: "/repos/AcmeCorp/MyWidgets",
            isBare: false,
          })

          expect(repo.projectPath).toBe("AcmeCorp/MyWidgets")
        }),
      ))
  })

  describe("updateRepositorySettings", () => {
    it("corrects Forge identity when no Work Item exists", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository({
            ...sampleInput,
            forge: "gitlab",
            forgeHost: "git.drupal.org",
            projectPath: "project/oauth_client",
          })

          const updated = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            forge: "gitlab",
            forgeHost: "  git.drupalcode.org  ",
            projectPath: "  project/oauth_client  ",
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          expect(updated).toMatchObject({
            forge: "gitlab",
            issueTracker: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
          })
        }),
      ))

    it("follows the hosting Forge default Issue Tracker when identity is corrected", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.issueTracker).toBe("github")

          const updated = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          expect(updated.forge).toBe("gitlab")
          expect(updated.issueTracker).toBe("gitlab")
        }),
      ))

    it("lists the Issues of Work Items that are still active", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repo = yield* db.addRepository(sampleInput)
          const states = [
            "watch_pr_status_checks",
            "implement",
            "needs_human",
            "local_cleanup",
            "complete",
            "failed",
            "abandoned",
          ]
          for (const [index, state] of states.entries()) {
            yield* insertWorkItem(sql, {
              id: `wi-${state}`,
              repositoryId: repo.id,
              issueNumber: index + 1,
              state,
            })
          }

          expect(yield* db.listActiveWorkItemIssueNumbers(repo.id)).toEqual([
            1, 2,
          ])
        }),
      ))

    it("rejects Forge identity correction when any Work Item exists", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repo = yield* db.addRepository(sampleInput)
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               worktree_path, session_id, failure_code, failure_message,
               created_at, updated_at
             ) VALUES (?, ?, 1, 'complete', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-terminal-still-freezes-identity", repo.id, now, now, now],
          )

          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: repo.id,
              forge: "gitlab",
              forgeHost: "gitlab.example",
              projectPath: "group/widgets",
              paused: true,
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )

          expect(error).toBeInstanceOf(RepositoryIdentityChangeBlockedError)
          expect(error).toMatchObject({
            repositoryId: repo.id,
            workItemCount: 1,
          })
        }),
      ))

    it("allows Project Path display casing correction when a Work Item exists", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repo = yield* db.addRepository({
            ...sampleInput,
            projectPath: "Acme/Widgets",
          })
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               worktree_path, session_id, failure_code, failure_message,
               created_at, updated_at
             ) VALUES (?, ?, 1, 'complete', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            [
              "wi-display-casing-does-not-freeze-identity",
              repo.id,
              now,
              now,
              now,
            ],
          )

          const updated = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            forge: repo.forge,
            forgeHost: repo.forgeHost,
            projectPath: "acme/widgets",
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          expect(updated.projectPath).toBe("acme/widgets")
        }),
      ))

    it("updates pause, model override, merge policy, include-all authors, and ready-check wait", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.waitForReadyForReviewChecks).toBe(true)

          const updated = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: false,
            defaultModel: "  anthropic/claude-sonnet-4-5  ",
            defaultThinkingLevel: "  high  ",
            reviewModel: "  anthropic/claude-opus-4-6  ",
            reviewThinkingLevel: "  max  ",
            mergePolicy: "classify",
            includeAllIssueAuthors: true,
            waitForReadyForReviewChecks: false,
          })

          expect(updated).toEqual({
            ...repo,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            mergePolicy: "classify",
            includeAllIssueAuthors: true,
            waitForReadyForReviewChecks: false,
          })
          expect(yield* db.listRepositories).toEqual([updated])
        }),
      ))

    it("keeps automatic CI repair when omitted and allows every Forge to enable it", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.automaticCiRepair).toBe(false)

          const enabled = yield* db.updateRepositorySettings(
            settingsInput(repo.id, { automaticCiRepair: true, paused: false }),
          )
          expect(enabled.automaticCiRepair).toBe(true)

          const preserved = yield* db.updateRepositorySettings(
            settingsInput(repo.id, { paused: false }),
          )
          expect(preserved.automaticCiRepair).toBe(true)

          const gitlab = yield* db.addRepository({
            forge: "gitlab",
            forgeHost: "gitlab.com",
            projectPath: "acme/widgets",
            localPath: "/repos/gitlab/widgets.git",
            isBare: true,
          })
          const gitlabEnabled = yield* db.updateRepositorySettings(
            settingsInput(gitlab.id, { automaticCiRepair: true }),
          )
          expect(gitlabEnabled.automaticCiRepair).toBe(true)
          expect(
            (yield* db.listRepositories).find((item) => item.id === gitlab.id)
              ?.automaticCiRepair,
          ).toBe(true)

          const azure = yield* db.addRepository({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/azure/widgets.git",
            isBare: true,
          })
          const azureEnabled = yield* db.updateRepositorySettings(
            settingsInput(azure.id, { automaticCiRepair: true }),
          )
          expect(azureEnabled.automaticCiRepair).toBe(true)

          const moved = yield* db.updateRepositorySettings(
            settingsInput(repo.id, { forge: "gitlab", paused: false }),
          )
          expect(moved.forge).toBe("gitlab")
          expect(moved.automaticCiRepair).toBe(true)

          const cleared = yield* db.updateRepositorySettings(
            settingsInput(repo.id, {
              automaticCiRepair: false,
              paused: false,
            }),
          )
          expect(cleared.automaticCiRepair).toBe(false)
        }),
      ))

    it("persists Merge Policy always and new Repositories default to off", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.mergePolicy).toBe("off")

          const always = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: repo.paused,
            defaultModel: repo.defaultModel,
            defaultThinkingLevel: repo.defaultThinkingLevel,
            reviewModel: repo.reviewModel,
            reviewThinkingLevel: repo.reviewThinkingLevel,
            mergePolicy: "always",
            includeAllIssueAuthors: repo.includeAllIssueAuthors,
            waitForReadyForReviewChecks: repo.waitForReadyForReviewChecks,
          })
          expect(always.mergePolicy).toBe("always")
          expect((yield* db.listRepositories)[0]?.mergePolicy).toBe("always")
        }),
      ))

    it("sets and clears a Repository Agent Backend override (null inherits default)", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.selectedAgentBackend).toBeNull()

          const withOverride = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            selectedAgentBackend: "  grok  ",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(withOverride.selectedAgentBackend).toBe("grok")
          expect(withOverride.defaultModel).toBe("grok-code")

          const cleared = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(cleared.selectedAgentBackend).toBeNull()

          // Omitting selectedAgentBackend leaves the override unchanged.
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          const preserved = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: false,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(preserved.selectedAgentBackend).toBe("grok")
          expect(preserved.paused).toBe(false)
        }),
      ))

    it("sets and clears a Repository guaranteed-minimum Agent Turns floor (null is fully fair-share)", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.guaranteedMinConcurrentAgentTurns).toBeNull()

          const withGuarantee = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 1,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(withGuarantee.guaranteedMinConcurrentAgentTurns).toBe(1)

          const cleared = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(cleared.guaranteedMinConcurrentAgentTurns).toBeNull()

          // Omitting the field leaves the stored guarantee unchanged.
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 2,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          const preserved = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: false,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(preserved.guaranteedMinConcurrentAgentTurns).toBe(2)
        }),
      ))

    it("rejects a negative guaranteed-minimum Agent Turns floor", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: repo.id,
              paused: true,
              guaranteedMinConcurrentAgentTurns: -1,
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )
          expect(error).toBeInstanceOf(InvalidRepositorySettingsError)
          expect(error).toMatchObject({
            field: "guaranteedMinConcurrentAgentTurns",
          })
        }),
      ))

    it("rejects raising a Repository's guarantee when the sum would exceed maxConcurrentAgentTurns", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          // Harness default maxConcurrentAgentTurns is 2 (fresh config row).
          const repoA = yield* db.addRepository(sampleInput)
          const repoB = yield* db.addRepository({
            ...sampleInput,
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
          })
          yield* db.updateRepositorySettings({
            repositoryId: repoA.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 2,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: repoB.id,
              paused: true,
              guaranteedMinConcurrentAgentTurns: 1,
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )
          expect(error).toBeInstanceOf(GuaranteedMinAgentTurnsExceedsCapError)
          expect(error).toMatchObject({
            maxConcurrentAgentTurns: 2,
            sumOfGuaranteedMinConcurrentAgentTurns: 3,
          })

          // The rejected write did not persist.
          expect(
            (yield* db.listRepositories).find((r) => r.id === repoB.id)
              ?.guaranteedMinConcurrentAgentTurns,
          ).toBeNull()
        }),
      ))

    it("allows lowering a Repository's own guarantee even at the cap", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 2,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          const lowered = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            guaranteedMinConcurrentAgentTurns: 1,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(lowered.guaranteedMinConcurrentAgentTurns).toBe(1)
        }),
      ))

    it("rejects unknown Repository Agent Backend ids", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: repo.id,
              paused: true,
              selectedAgentBackend: "not-a-backend",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )
          expect(error).toMatchObject({
            _tag: "InvalidRepositorySettingsError",
            field: "selectedAgentBackend",
          })
        }),
      ))

    it("blocks Repository Agent Backend override change while unfinished Work Items exist on that Repository only", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const blocked = yield* db.addRepository(sampleInput)
          const other = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          const now = Date.now()
          // Unfinished only on the target repository (Needs Human counts).
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               paused, waiting_since, worktree_path, session_id, failure_code,
               failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'needs_human', ?, 0, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-blocked-repo", blocked.id, now, now, now],
          )
          // Terminal work on the other repository must not affect the gate.
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at,
               worktree_path, session_id, failure_code, failure_message,
               created_at, updated_at
             ) VALUES (?, ?, 2, 'complete', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-other-repo-done", other.id, now, now, now],
          )

          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: blocked.id,
              paused: true,
              selectedAgentBackend: "grok",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )
          expect(error).toMatchObject({
            _tag: "AgentBackendChangeBlockedError",
            unfinishedWorkItemCount: 1,
            scope: "repository",
            repositoryId: blocked.id,
          })

          // Idle other repository can still change its override.
          const otherUpdated = yield* db.updateRepositorySettings({
            repositoryId: other.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(otherUpdated.selectedAgentBackend).toBe("grok")

          // Same-value override write is not a change and stays allowed.
          const sameOverride = yield* db.updateRepositorySettings({
            repositoryId: blocked.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(sameOverride.paused).toBe(false)
          expect(sameOverride.selectedAgentBackend).toBeNull()
        }),
      ))

    it("allows Repository Agent Backend override change when only explicit-profile Work Items are unfinished", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          yield* insertWorkItem(sql, {
            id: "wi-explicit-repo",
            repositoryId: repository.id,
            issueNumber: 9,
            agentBackend: "grok",
            explicitProfile: {
              buildModel: "grok-code",
              buildThinkingLevel: "high",
              reviewSameAsBuild: false,
              reviewModel: "grok-review",
              reviewThinkingLevel: "max",
            },
          })

          expect(yield* db.countUnfinishedWorkItems).toBe(1)
          expect(
            yield* db.countBlockingUnfinishedForRepository(repository.id),
          ).toBe(0)

          const updated = yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: true,
            selectedAgentBackend: "claude",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(updated.selectedAgentBackend).toBe("claude")
          const profile = (yield* readWorkItemProfile(
            sql,
            "wi-explicit-repo",
          ))[0]
          expect(profile).toMatchObject({
            agentBackend: "grok",
            executionProfilePresent: 1,
            buildModel: "grok-code",
            buildThinkingLevel: "high",
            reviewSameAsBuild: 0,
            reviewModel: "grok-review",
            reviewThinkingLevel: "max",
          })
          expect(yield* db.listSelectedOrInUseBackendIds).toEqual([
            "opencode",
            "claude",
            "grok",
          ])
        }),
      ))

    it("blocks Repository Agent Backend override change only for ordinary unfinished Work Items", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          yield* insertWorkItem(sql, {
            id: "wi-ordinary-repo",
            repositoryId: repository.id,
            issueNumber: 1,
            state: "needs_human",
            agentBackend: "opencode",
          })
          yield* insertWorkItem(sql, {
            id: "wi-explicit-repo",
            repositoryId: repository.id,
            issueNumber: 2,
            agentBackend: "grok",
            explicitProfile: {
              buildModel: "grok-code",
              buildThinkingLevel: null,
            },
          })

          expect(yield* db.countUnfinishedWorkItems).toBe(2)
          expect(
            yield* db.countBlockingUnfinishedForRepository(repository.id),
          ).toBe(1)

          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: repository.id,
              paused: true,
              selectedAgentBackend: "claude",
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )
          expect(error).toMatchObject({
            _tag: "AgentBackendChangeBlockedError",
            unfinishedWorkItemCount: 1,
            scope: "repository",
            repositoryId: repository.id,
          })
        }),
      ))

    it("keys Repository model prefs by effective Agent Backend without clobbering the other backend", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          const repo = yield* db.addRepository(sampleInput)

          // Inheriting: write prefs for harness default (opencode).
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            defaultModel: "openai/opencode-model",
            defaultThinkingLevel: "high",
            reviewModel: "openai/opencode-review",
            reviewThinkingLevel: "max",
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          // Override to grok: write prefs for effective grok.
          const grokSettings = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(grokSettings.selectedAgentBackend).toBe("grok")
          expect(grokSettings.defaultModel).toBe("grok-code")
          expect(grokSettings.defaultThinkingLevel).toBeNull()

          const prefsJson = (yield* sql.unsafe(
            `SELECT backend_model_prefs AS backendModelPrefs FROM repository WHERE id = ?`,
            [repo.id],
          )) as readonly { readonly backendModelPrefs: string }[]
          const prefs = JSON.parse(prefsJson[0]?.backendModelPrefs ?? "{}") as {
            opencode?: {
              defaultModel: string | null
              defaultThinkingLevel: string | null
              reviewModel: string | null
              reviewThinkingLevel: string | null
            }
            grok?: {
              defaultModel: string | null
              defaultThinkingLevel: string | null
              reviewModel: string | null
              reviewThinkingLevel: string | null
            }
          }
          expect(prefs.opencode).toEqual({
            defaultModel: "openai/opencode-model",
            defaultThinkingLevel: "high",
            reviewModel: "openai/opencode-review",
            reviewThinkingLevel: "max",
          })
          expect(prefs.grok).toEqual({
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          })

          // Clear override (inherit opencode): flat columns write to opencode
          // entry; grok map entry remains.
          const inherited = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            selectedAgentBackend: null,
            defaultModel: "openai/opencode-model-v2",
            defaultThinkingLevel: "low",
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(inherited.selectedAgentBackend).toBeNull()
          expect(inherited.defaultModel).toBe("openai/opencode-model-v2")
          expect(inherited.defaultThinkingLevel).toBe("low")

          const prefsAfter = JSON.parse(
            (
              (yield* sql.unsafe(
                `SELECT backend_model_prefs AS backendModelPrefs FROM repository WHERE id = ?`,
                [repo.id],
              )) as readonly { readonly backendModelPrefs: string }[]
            )[0]?.backendModelPrefs ?? "{}",
          ) as typeof prefs
          expect(prefsAfter.opencode?.defaultModel).toBe(
            "openai/opencode-model-v2",
          )
          expect(prefsAfter.grok).toEqual({
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          })
          expect(
            yield* db.getRepositoryBackendModelPrefs(repo.id, "opencode"),
          ).toEqual({
            defaultModel: "openai/opencode-model-v2",
            defaultThinkingLevel: "low",
            reviewModel: null,
            reviewThinkingLevel: null,
          })
          expect(
            yield* db.getRepositoryBackendModelPrefs(repo.id, "grok"),
          ).toEqual({
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          })
          expect(
            yield* db.getRepositoryBackendModelPrefs(repo.id, "claude"),
          ).toEqual({
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          })
        }),
      ))

    it("does not re-project flat model columns for explicit-override Repositories when harness default changes", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: "openai/gpt-5.6-terra",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })
          const inheriting = yield* db.addRepository(sampleInput)
          const overridden = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          yield* db.updateRepositorySettings({
            repositoryId: inheriting.id,
            paused: true,
            defaultModel: "openai/opencode-repo",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          yield* db.updateRepositorySettings({
            repositoryId: overridden.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          yield* db.updateConfig({
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          })

          const repos = yield* db.listRepositories
          const byId = new Map(repos.map((r) => [r.id, r]))
          // Inheriting repo projects empty-ish grok prefs from its map (no grok entry).
          expect(byId.get(inheriting.id)).toMatchObject({
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
          })
          // Override repo keeps its grok flat projection.
          expect(byId.get(overridden.id)).toMatchObject({
            selectedAgentBackend: "grok",
            defaultModel: "grok-code",
            defaultThinkingLevel: null,
          })
        }),
      ))

    it("clears model overrides with empty values", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const cleared = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            defaultModel: " ",
            defaultThinkingLevel: null,
            reviewModel: " ",
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          expect(cleared.defaultModel).toBeNull()
          expect(cleared.defaultThinkingLevel).toBeNull()
          expect(cleared.reviewModel).toBeNull()
          expect(cleared.reviewThinkingLevel).toBeNull()
        }),
      ))

    it("rejects unknown repositories", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const error = yield* Effect.flip(
            db.updateRepositorySettings({
              repositoryId: "repo-01J00000000000000000000000",
              paused: false,
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "off",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            }),
          )
          expect(error).toBeInstanceOf(RepositoryNotFoundError)
        }),
      ))

    it("starts new Repositories with no CI Gate Definitions", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(yield* db.listCiGateDefinitions(repo.id)).toEqual([])
        }),
      ))

    it("persists selected CI Gate Definitions and keeps last-known metadata when omitted", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const settings = {
            repositoryId: repo.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off" as const,
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          }
          yield* db.updateRepositorySettings({
            ...settings,
            selectedCiGateDefinitions: [
              {
                identity: "161335",
                displayLabel: "CI",
                kind: "workflow",
                diagnosticMetadata: ".github/workflows/ci.yml",
              },
              {
                identity: "269289",
                displayLabel: "Linter",
                kind: "workflow",
                diagnosticMetadata: ".github/workflows/linter.yml",
              },
            ],
          })
          expect(yield* db.listCiGateDefinitions(repo.id)).toEqual([
            {
              identity: "161335",
              displayLabel: "CI",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/ci.yml",
            },
            {
              identity: "269289",
              displayLabel: "Linter",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/linter.yml",
            },
          ])

          yield* db.updateRepositorySettings({
            ...settings,
            paused: false,
          })
          expect((yield* db.listRepositories)[0]?.paused).toBe(false)
          expect(yield* db.listCiGateDefinitions(repo.id)).toEqual([
            {
              identity: "161335",
              displayLabel: "CI",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/ci.yml",
            },
            {
              identity: "269289",
              displayLabel: "Linter",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/linter.yml",
            },
          ])

          yield* db.updateRepositorySettings({
            ...settings,
            paused: false,
            selectedCiGateDefinitions: [],
          })
          expect(yield* db.listCiGateDefinitions(repo.id)).toEqual([])
        }),
      ))

    it("maps one Linear project and team workflow statuses on a GitHub Repository", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          expect(repo.issueTracker).toBe("github")
          expect(repo.linearProjectId).toBeNull()

          const updated = yield* db.updateRepositorySettings(
            settingsInput(repo.id, {
              issueTracker: "linear",
              linearProjectId: "proj-1",
              linearProjectName: "Widgets",
              linearWorkflowStatuses: [linearWorkflowSelection],
            }),
          )

          expect(updated.forge).toBe("github")
          expect(updated.issueTracker).toBe("linear")
          expect(updated.linearProjectId).toBe("proj-1")
          expect(updated.linearProjectName).toBe("Widgets")
          expect(updated.linearWorkflowStatuses).toEqual([
            linearWorkflowSelection,
          ])
        }),
      ))

    it("rejects Linear on a non-GitHub Repository", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const gitlab = yield* db.addRepository({
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            localPath: "/repos/gitlab/oauth_client",
            isBare: true,
          })

          const error = yield* Effect.flip(
            db.updateRepositorySettings(
              settingsInput(gitlab.id, {
                issueTracker: "linear",
                linearProjectId: "proj-1",
                linearProjectName: "Widgets",
                linearWorkflowStatuses: [linearWorkflowSelection],
              }),
            ),
          )

          expect(error).toBeInstanceOf(InvalidRepositorySettingsError)
          expect(error).toMatchObject({ field: "issueTracker" })
        }),
      ))

    it("rejects Linear without a mapped project or team statuses", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)

          const missingProject = yield* Effect.flip(
            db.updateRepositorySettings(
              settingsInput(repo.id, {
                issueTracker: "linear",
                linearProjectId: "  ",
                linearWorkflowStatuses: [linearWorkflowSelection],
              }),
            ),
          )
          expect(missingProject).toBeInstanceOf(InvalidRepositorySettingsError)
          expect(missingProject).toMatchObject({ field: "linearProjectId" })

          const missingStatuses = yield* Effect.flip(
            db.updateRepositorySettings(
              settingsInput(repo.id, {
                issueTracker: "linear",
                linearProjectId: "proj-1",
                linearProjectName: "Widgets",
                linearWorkflowStatuses: [],
              }),
            ),
          )
          expect(missingStatuses).toBeInstanceOf(InvalidRepositorySettingsError)
          expect(missingStatuses).toMatchObject({
            field: "linearWorkflowStatuses",
          })
        }),
      ))

    it("rejects mapping the same Linear project to two Repositories", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const first = yield* db.addRepository(sampleInput)
          const second = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          yield* db.updateRepositorySettings(
            settingsInput(first.id, {
              issueTracker: "linear",
              linearProjectId: "proj-1",
              linearProjectName: "Widgets",
              linearWorkflowStatuses: [linearWorkflowSelection],
            }),
          )

          const error = yield* Effect.flip(
            db.updateRepositorySettings(
              settingsInput(second.id, {
                issueTracker: "linear",
                linearProjectId: "proj-1",
                linearProjectName: "Widgets",
                linearWorkflowStatuses: [linearWorkflowSelection],
              }),
            ),
          )

          expect(error).toBeInstanceOf(InvalidRepositorySettingsError)
          expect(error).toMatchObject({ field: "linearProjectId" })
        }),
      ))

    it("releases a Linear project mapping when switching back to GitHub", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const first = yield* db.addRepository(sampleInput)
          const second = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/other",
            localPath: "/repos/acme/other.git",
            isBare: true,
          })
          yield* db.updateRepositorySettings(
            settingsInput(first.id, {
              issueTracker: "linear",
              linearProjectId: "proj-1",
              linearProjectName: "Widgets",
              linearWorkflowStatuses: [linearWorkflowSelection],
            }),
          )

          const cleared = yield* db.updateRepositorySettings(
            settingsInput(first.id, {
              issueTracker: "github",
            }),
          )
          expect(cleared.issueTracker).toBe("github")
          expect(cleared.linearProjectId).toBeNull()
          expect(cleared.linearProjectName).toBeNull()
          expect(cleared.linearWorkflowStatuses).toEqual([])

          const remapped = yield* db.updateRepositorySettings(
            settingsInput(second.id, {
              issueTracker: "linear",
              linearProjectId: "proj-1",
              linearProjectName: "Widgets",
              linearWorkflowStatuses: [linearWorkflowSelection],
            }),
          )
          expect(remapped.linearProjectId).toBe("proj-1")
        }),
      ))
  })

  describe("pauseRepository and unpauseRepository", () => {
    it("unpauses a Repository without changing other settings", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: true,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            mergePolicy: "classify",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const unpaused = yield* db.unpauseRepository(repo.id)

          expect(unpaused).toEqual({
            ...repo,
            paused: false,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            mergePolicy: "classify",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })
          expect(yield* db.listRepositories).toEqual([unpaused])
        }),
      ))

    it("pauses a Repository without changing other settings", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const configured = yield* db.updateRepositorySettings({
            repositoryId: repo.id,
            paused: false,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "anthropic/claude-opus-4-6",
            reviewThinkingLevel: "max",
            mergePolicy: "classify",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          })

          const paused = yield* db.pauseRepository(repo.id)

          expect(paused).toEqual({
            ...configured,
            paused: true,
          })
          expect(yield* db.listRepositories).toEqual([paused])
        }),
      ))

    it("is idempotent when already paused or unpaused", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)

          const stillPaused = yield* db.pauseRepository(repo.id)
          expect(stillPaused.paused).toBe(true)

          const unpaused = yield* db.unpauseRepository(repo.id)
          const stillUnpaused = yield* db.unpauseRepository(repo.id)
          expect(stillUnpaused).toEqual(unpaused)
          expect(stillUnpaused.paused).toBe(false)
        }),
      ))

    it("rejects unknown repositories", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const missingId = "repo-01J00000000000000000000000"

          const pauseError = yield* Effect.flip(db.pauseRepository(missingId))
          expect(pauseError).toBeInstanceOf(RepositoryNotFoundError)

          const unpauseError = yield* Effect.flip(
            db.unpauseRepository(missingId),
          )
          expect(unpauseError).toBeInstanceOf(RepositoryNotFoundError)
        }),
      ))

    it("publishes repository changes", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const changes = yield* db.repositoryChanges.pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          )
          yield* Effect.yieldNow

          yield* db.unpauseRepository(repo.id)
          yield* db.pauseRepository(repo.id)

          expect(yield* Fiber.join(changes)).toEqual([undefined, undefined])
        }),
      ))
  })

  describe("Pipeline revision", () => {
    /** Whether the Pipeline is told of a change made by `action`. */
    const advances = <A, E, R>(action: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const db = yield* DbService
        const before = yield* db.pipelineRevision
        yield* action
        return (yield* db.pipelineRevision) > before
      })

    const ciGateObservation = (
      failureLatched: boolean,
      observedAt: number,
    ) => ({
      identity: "ci",
      lastObservedAt: new Date(observedAt),
      lastRunIdentity: String(observedAt),
      lastRunHtmlUrl: null,
      lastHeadSha: null,
      lastHeadRef: null,
      lastEvent: null,
      lastRawStatus: "completed",
      lastRawConclusion: failureLatched ? "failure" : "success",
      lastRunCreatedAt: null,
      lastRunUpdatedAt: null,
      failureLatched,
      latchedRunIdentity: null,
      latchedRunHtmlUrl: null,
      observationError: null,
      observationErrorKind: null,
    })

    it("ignores freshness, credentials, PR counts and unchanged Issues", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const refreshed = yield* db.issueChanges.pipe(
            Stream.take(2),
            Stream.runCollect,
            Effect.forkChild,
          )
          yield* Effect.yieldNow
          expect(
            yield* advances(
              Effect.gen(function* () {
                yield* db.markIssuesReconciled(repo.id, new Date())
                yield* db.notifyIssuesChanged(repo.id)
                yield* db.notifyIssuesChanged(repo.id)
                yield* db.saveRepositoryCredential(repo, true)
                yield* db.recordGitHubAuthentication("failed")
                yield* db.notifyRepositoriesChanged
                const attempt = yield* db.beginPullRequestCount(repo)
                if (attempt === null) throw new Error("no attempt")
                yield* db.savePullRequestCount(attempt, 3)
              }),
            ),
          ).toBe(false)
          // Repos still hears about every refresh.
          expect(yield* Fiber.join(refreshed)).toEqual([repo.id, repo.id])
        }),
      ))

    it("announces Issue changes once, with the next notification", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const notify = db.notifyIssuesChanged(repo.id)
          const store = db.storeIssue({
            repositoryId: repo.id,
            issueNumber: 42,
            title: "Changed",
            ...sampleIssueFields,
            githubCreatedAt: new Date(0),
          })
          // A reconciliation that fails after this never notifies.
          expect(yield* advances(store)).toBe(false)
          expect(yield* advances(notify)).toBe(true)
          expect(yield* advances(notify)).toBe(false)

          yield* db.deleteIssue(repo.id, 42)
          expect(yield* advances(notify)).toBe(true)
          yield* store
          yield* db.deleteIssueByNativeId(repo.id, "github", "42")
          expect(yield* advances(notify)).toBe(true)
        }),
      ))

    it("follows Work Items, settings and what cards show of the CI Gate", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repo = yield* db.addRepository(sampleInput)
          const observe = (failureLatched: boolean, observedAt: number) =>
            advances(
              db.commitCiGateSnapshot({
                repositoryId: repo.id,
                defaultBranch: "main",
                lastObservedAt: new Date(observedAt),
                observations: [ciGateObservation(failureLatched, observedAt)],
                incidentsToUpsert: [],
              }),
            )
          expect(yield* advances(db.notifyWorkItemsChanged(repo.id))).toBe(true)
          expect(
            yield* advances(
              db.updateRepositorySettings(settingsInput(repo.id)),
            ),
          ).toBe(true)
          expect(yield* observe(false, 1)).toBe(false)
          expect(yield* observe(false, 2)).toBe(false)
          expect(yield* observe(true, 3)).toBe(true)
          expect(yield* observe(true, 4)).toBe(false)
          expect(yield* observe(false, 5)).toBe(true)
        }),
      ))
  })

  describe("saved PR counts", () => {
    it("rejects the earlier count after a project round trip in one clock tick", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const original = yield* db.addRepository(sampleInput)
          const first = yield* db.beginPullRequestCount(original)
          yield* db.updateRepositorySettings(
            settingsInput(original.id, { projectPath: "acme/other" }),
          )
          const restored = yield* db.updateRepositorySettings(
            settingsInput(original.id, { projectPath: original.projectPath }),
          )
          const second = yield* db.beginPullRequestCount(restored)
          if (!first || !second) throw new Error("Expected two due counts")
          expect(first.attemptedAt).toBe(second.attemptedAt)
          yield* db.savePullRequestCount(second, 7)
          yield* db.savePullRequestCount(first, 123)
          expect((yield* db.listRepositories)[0]?.savedPullRequestCount).toBe(7)
        }).pipe(Effect.provide(TestClock.layer())),
      ))

    it("announces changes only, but advances the observation time on every success", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          let changes = 0
          yield* db.repositoryChanges.pipe(
            Stream.runForEach(() =>
              Effect.sync(() => {
                changes++
              }),
            ),
            Effect.forkChild,
          )
          yield* Effect.yieldNow
          const stale = yield* db.beginPullRequestCount(repository)
          if (!stale) throw new Error("Expected an initial attempt")
          yield* TestClock.adjust(90_000)
          for (const [count, expected] of [
            [0, 1],
            [0, 1],
            [2, 2],
          ] as const) {
            const attempt = yield* db.beginPullRequestCount(repository)
            if (!attempt) throw new Error("Expected a due count")
            // A late result between reservation and save must neither
            // change the displayed value nor publish an extra notification.
            const before = changes
            yield* db.savePullRequestCount(stale, 123)
            yield* Effect.yieldNow
            expect(changes).toBe(before)
            expect((yield* db.listRepositories)[0]?.savedPullRequestCount).toBe(
              attempt.previousCount,
            )
            yield* TestClock.adjust(100)
            yield* db.savePullRequestCount(attempt, count)
            yield* Effect.yieldNow
            expect(changes).toBe(expected)
            expect(
              yield* sql`SELECT pull_request_count_observed_at FROM repository`,
            ).toEqual([
              { pull_request_count_observed_at: attempt.attemptedAt + 100 },
            ])
            yield* TestClock.adjust(89_900)
          }
        }).pipe(Effect.provide(TestClock.layer())),
      ))

    it("clears the count and rejects old results when Forge, host or project changes", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          let repository = yield* db.addRepository(sampleInput)
          for (const change of [
            { projectPath: "acme/gadgets" },
            { forgeHost: "git.example.com" },
            { forge: "gitlab" as const },
          ]) {
            const saved = yield* db.beginPullRequestCount(repository)
            if (!saved) throw new Error("Expected an immediately due count")
            yield* db.savePullRequestCount(saved, 8)
            const edited = yield* db.updateRepositorySettings(
              settingsInput(repository.id, { includeAllIssueAuthors: true }),
            )
            expect(edited.savedPullRequestCount).toBe(8)
            expect(yield* db.beginPullRequestCount(edited)).toBeNull()
            yield* TestClock.adjust(90_000)
            const pending = yield* db.beginPullRequestCount(repository)
            if (!pending) throw new Error("Expected a due count")
            repository = yield* db.updateRepositorySettings(
              settingsInput(repository.id, change),
            )
            expect(repository.savedPullRequestCount).toBeNull()
            yield* db.savePullRequestCount(pending, 5)
            expect(
              (yield* db.listRepositories)[0]?.savedPullRequestCount,
            ).toBeNull()
          }
          const removed = yield* db.beginPullRequestCount(repository)
          if (!removed) throw new Error("Expected a due count")
          yield* db.removeRepository(repository.id)
          yield* db.savePullRequestCount(removed, 3)
          expect(yield* db.listRepositories).toEqual([])
        }).pipe(Effect.provide(TestClock.layer())),
      ))
  })

  describe("saved credential details", () => {
    it("clears details and rejects old results when the project changes or is removed", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          let repository = yield* db.addRepository(sampleInput)
          expect(repository.credentialConfigured).toBeNull()
          for (const change of [
            { projectPath: "acme/gadgets" },
            { forgeHost: "git.example.com" },
            { forge: "gitlab" as const },
          ]) {
            yield* db.saveRepositoryCredential(repository, true)
            const edited = yield* db.updateRepositorySettings(
              settingsInput(repository.id, { includeAllIssueAuthors: true }),
            )
            expect(edited.credentialConfigured).toBe(true)
            const previous = repository
            repository = yield* db.updateRepositorySettings(
              settingsInput(repository.id, change),
            )
            yield* db.saveRepositoryCredential(previous, true)
            const [saved] = yield* db.listRepositories
            expect(saved?.credentialConfigured).toBeNull()
          }
          yield* db.removeRepository(repository.id)
          yield* db.saveRepositoryCredential(repository, true)
          expect(yield* db.listRepositories).toEqual([])
        }),
      ))
  })

  it("reads the records an older Harness saved for its Keymaxxer secrets", () =>
    runTest(
      Effect.gen(function* () {
        const db = yield* DbService
        const sql = yield* SqlClient.SqlClient
        const { id } = yield* db.addRepository(sampleInput)
        yield* sql`UPDATE repository SET credential_configured = 1,
          credential_secret_name = 'GITHUB_TOKEN_ACME_WIDGETS' WHERE id = ${id}`
        yield* sql`INSERT INTO github_authentication_failure (credential)
          VALUES ('acme/widgets')`

        const repositories = yield* db.listRepositories
        expect(repositories.map((repository) => repository.id)).toEqual([id])
        expect(JSON.stringify(repositories)).not.toContain("GITHUB_TOKEN")
        // A failed Keymaxxer token says nothing about the GitHub CLI login.
        expect(yield* db.listGitHubAuthenticationFailures).toEqual([])
        yield* db.recordGitHubAuthentication("failed")
        expect(yield* db.listGitHubAuthenticationFailures).toEqual([
          { forgeHost: "github.com", projectPath: "acme/widgets" },
        ])
      }),
    ))

  describe("listRepositories", () => {
    it("returns an empty list when none exist", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          expect(yield* db.listRepositories).toEqual([])
        }),
      ))

    it("returns repositories ordered by owner then name", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const zebra = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "zebra/tools",
            localPath: "/repos/zebra/tools.git",
            isBare: true,
          })
          const acmeWidgets = yield* db.addRepository(sampleInput)
          const acmeApi = yield* db.addRepository({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/api",
            localPath: "/repos/acme/api.git",
            isBare: false,
          })

          expect(yield* db.listRepositories).toEqual([
            acmeApi,
            acmeWidgets,
            zebra,
          ])
        }),
      ))
  })

  describe("removeRepository", () => {
    it("removes the repository, its issues, and issue dependencies", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Remove with repository",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
            issueAuthor: null,
            blockedBy: [
              {
                issueNumber: 7,
                issueUrl: "https://github.com/acme/widgets/issues/7",
              },
            ],
          })

          yield* db.removeRepository(repository.id)

          expect(yield* db.listRepositories).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM issue")).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM issue_dependency")).toEqual(
            [],
          )
        }),
      ))

    it("fails when the repository does not exist", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const error = yield* Effect.flip(db.removeRepository("repo-missing"))

          expect(error).toBeInstanceOf(RepositoryNotFoundError)
        }),
      ))

    it("rejects removal when a Step Run is Running", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          const now = Date.now()

          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 42, 'create_worktree',
               ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-running-remove-test", repository.id, now, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'create_worktree', 'running', 'qjob-1', ?, ?, NULL, NULL, NULL, ?, ?)`,
            [
              "srun-running-remove-test",
              "wi-running-remove-test",
              now,
              now,
              now,
              now,
            ],
          )

          const error = yield* Effect.flip(db.removeRepository(repository.id))
          expect(error).toBeInstanceOf(RepositoryHasRunningStepError)
          expect(yield* db.listRepositories).toHaveLength(1)
          expect(yield* sql.unsafe("SELECT id FROM work_item")).toHaveLength(1)
        }),
      ))

    it("deletes lifecycle history and queued jobs when no Step Run is Running", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* db.addRepository(sampleInput)
          const now = Date.now()

          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 42, 'create_worktree',
               ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["wi-queued-remove-test", repository.id, now, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'create_worktree', 'queued', 'qjob-queued-remove', ?, NULL, NULL, NULL, NULL, ?, ?)`,
            ["srun-queued-remove-test", "wi-queued-remove-test", now, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO job_queue (
               id, queue, job_payload, job_attempts, job_retry_limit,
               available_at, locked_until, created_at, updated_at
             ) VALUES (?, 'jobs', '{}', 0, 1, ?, NULL, ?, ?)`,
            ["qjob-queued-remove", now, now, now],
          )

          yield* db.removeRepository(repository.id)

          expect(yield* db.listRepositories).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM work_item")).toEqual([])
          expect(yield* sql.unsafe("SELECT id FROM step_run")).toEqual([])
          expect(
            yield* sql.unsafe(
              "SELECT id FROM job_queue WHERE id = 'qjob-queued-remove'",
            ),
          ).toEqual([])
        }),
      ))
  })

  describe("issues", () => {
    const addTestRepository = (db: DbService) => db.addRepository(sampleInput)

    it("stores an issue with an issue-prefixed id", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const githubCreatedAt = new Date("2026-07-01T12:00:00.000Z")
          const issue = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "  Preserve title spacing  ",
            ...sampleIssueFields,
            githubCreatedAt,
          })

          expect(issue.id.startsWith("issue-")).toBe(true)
          expect(issue.repositoryId).toBe(repository.id)
          expect(issue.issueNumber).toBe(42)
          expect(issue.issueTracker).toBe("github")
          expect(issue.nativeId).toBe("42")
          expect(issue.displayId).toBe("42")
          expect(issue.title).toBe("  Preserve title spacing  ")
          expect(issue.body).toBe("Issue body")
          expect(issue.url).toBe("https://github.com/acme/widgets/issues/42")
          expect(issue.state).toBe("OPEN")
          expect(issue.githubCreatedAt).toEqual(githubCreatedAt)
          expect(issue.issueAuthor).toBeNull()
          expect(issue.parent).toBeNull()
        }),
      ))

    it("derives source identity from the Repository Issue Tracker and issue number", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const gitlab = yield* db.addRepository({
            ...sampleInput,
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            localPath: "/repos/gitlab/oauth.git",
          })
          const derived = yield* db.storeIssue({
            repositoryId: gitlab.id,
            issueNumber: 7,
            title: "GitLab issue",
            ...sampleIssueFields,
            url: "https://git.drupalcode.org/project/oauth_client/-/issues/7",
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
          })
          expect(derived.issueTracker).toBe("gitlab")
          expect(derived.nativeId).toBe("7")
          expect(derived.displayId).toBe("7")

          const explicit = yield* db.storeIssue({
            repositoryId: gitlab.id,
            issueNumber: 8,
            issueTracker: "gitlab",
            nativeId: "iid-8",
            displayId: "oauth#8",
            title: "Explicit identity",
            ...sampleIssueFields,
            url: "https://git.drupalcode.org/project/oauth_client/-/issues/8",
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
          })
          expect(explicit.issueTracker).toBe("gitlab")
          expect(explicit.nativeId).toBe("iid-8")
          expect(explicit.displayId).toBe("oauth#8")
          expect((yield* db.listIssues(gitlab.id))[1]).toEqual(explicit)
        }),
      ))

    it("persists and lists Issue Author including null", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const withAuthor = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Authored issue",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
            issueAuthor: "  OctoCat  ",
          })
          expect(withAuthor.issueAuthor).toBe("OctoCat")
          expect(yield* db.listIssues(repository.id)).toEqual([withAuthor])

          const cleared = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Authored issue",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
            issueAuthor: null,
          })
          expect(cleared.issueAuthor).toBeNull()
          expect(yield* db.listIssues(repository.id)).toEqual([cleared])
        }),
      ))

    it("updates an existing issue for the same repository and GitHub number", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const first = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Original title",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
            issueAuthor: null,
          })
          const updated = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Updated title",
            ...sampleIssueFields,
            body: "Updated body",
            state: "CLOSED",
            githubCreatedAt: new Date("2026-07-02T12:00:00.000Z"),
            issueAuthor: null,
          })

          expect(updated.id).toBe(first.id)
          expect(updated.title).toBe("Updated title")
          expect(updated.body).toBe("Updated body")
          expect(updated.state).toBe("CLOSED")
          expect(updated.githubCreatedAt).toEqual(
            new Date("2026-07-02T12:00:00.000Z"),
          )
          expect(yield* db.listIssues(repository.id)).toHaveLength(1)
        }),
      ))

    it("replaces and lists an issue's blocking dependencies", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const baseInput = {
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Blocked issue",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
          }
          yield* db.storeIssue({
            ...baseInput,
            blockedBy: [
              {
                issueNumber: 9,
                issueUrl: "https://github.com/other/project/issues/9",
              },
              {
                issueNumber: 3,
                issueUrl: "https://github.com/acme/widgets/issues/3",
              },
            ],
          })

          const stored = yield* db.storeIssue({
            ...baseInput,
            blockedBy: [
              {
                issueNumber: 5,
                issueUrl: "https://github.com/acme/widgets/issues/5",
              },
            ],
          })

          expect(stored.blockedBy).toEqual([
            {
              issueNumber: 5,
              issueUrl: "https://github.com/acme/widgets/issues/5",
              nativeId: "5",
              displayId: "5",
            },
          ])
          expect((yield* db.listIssues(repository.id))[0]?.blockedBy).toEqual(
            stored.blockedBy,
          )
        }),
      ))

    it("stores, replaces, and clears an issue's parent", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const baseInput = {
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Child issue",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
          }

          const withParent = yield* db.storeIssue({
            ...baseInput,
            parentPosition: 4,
            parent: {
              issueNumber: 7,
              issueUrl: "https://github.com/acme/widgets/issues/7",
            },
          })
          expect(withParent.parent).toEqual({
            issueNumber: 7,
            issueUrl: "https://github.com/acme/widgets/issues/7",
            nativeId: "7",
            displayId: "7",
          })
          expect(withParent.parentPosition).toBe(4)
          expect((yield* db.listIssues(repository.id))[0]?.parent).toEqual(
            withParent.parent,
          )
          expect((yield* db.listIssues(repository.id))[0]?.parentPosition).toBe(
            4,
          )

          const withoutParent = yield* db.storeIssue({
            ...baseInput,
            parent: null,
          })
          expect(withoutParent.parent).toBeNull()
          expect(withoutParent.parentPosition).toBeNull()
          expect((yield* db.listIssues(repository.id))[0]?.parent).toBeNull()
        }),
      ))

    it("stores and replaces whether an issue has children", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const baseInput = {
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Parent issue",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
          }

          expect(
            (yield* db.storeIssue({ ...baseInput, hasChildren: true }))
              .hasChildren,
          ).toBe(true)
          expect((yield* db.listIssues(repository.id))[0]?.hasChildren).toBe(
            true,
          )

          expect(
            (yield* db.storeIssue({ ...baseInput, hasChildren: false }))
              .hasChildren,
          ).toBe(false)
        }),
      ))

    it("rolls back the issue and dependencies when replacement fails", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* addTestRepository(db)
          const original = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Original title",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
            issueAuthor: null,
            blockedBy: [
              {
                issueNumber: 3,
                issueUrl: "https://github.com/acme/widgets/issues/3",
              },
            ],
          })
          yield* sql.unsafe(`CREATE TRIGGER fail_dependency_insert
            BEFORE INSERT ON issue_dependency
            WHEN NEW.blocking_issue_number = 5
            BEGIN
              SELECT RAISE(ABORT, 'forced dependency insert failure');
            END`)

          const error = yield* Effect.flip(
            db.storeIssue({
              repositoryId: repository.id,
              issueNumber: 42,
              title: "Updated title",
              ...sampleIssueFields,
              githubCreatedAt: new Date("2026-07-02T12:00:00.000Z"),
              issueAuthor: null,
              blockedBy: [
                {
                  issueNumber: 5,
                  issueUrl: "https://github.com/acme/widgets/issues/5",
                },
              ],
            }),
          )

          expect(error).toBeInstanceOf(DatabaseError)
          expect(yield* db.listIssues(repository.id)).toEqual([original])
        }),
      ))

    it("lists only a repository's issues by ascending GitHub number", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const otherRepository = yield* db.addRepository({
            ...sampleInput,
            projectPath: "acme/other-widgets",
            localPath: "/repos/acme/other-widgets.git",
          })
          const githubCreatedAt = new Date("2026-07-01T12:00:00.000Z")
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 10,
            title: "Tenth",
            ...sampleIssueFields,
            githubCreatedAt,
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 2,
            title: "Second",
            ...sampleIssueFields,
            githubCreatedAt,
          })
          yield* db.storeIssue({
            repositoryId: otherRepository.id,
            issueNumber: 1,
            title: "Other repository",
            ...sampleIssueFields,
            githubCreatedAt,
          })

          const issues = yield* db.listIssues(repository.id)

          expect(issues.map((issue) => issue.issueNumber)).toEqual([2, 10])
        }),
      ))

    it("rejects invalid issue input", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const error = yield* Effect.flip(
            db.storeIssue({
              repositoryId: repository.id,
              issueNumber: 0,
              title: "Valid title",
              ...sampleIssueFields,
              githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
              issueAuthor: null,
            }),
          )

          expect(error).toBeInstanceOf(InvalidIssueInputError)
          if (error instanceof InvalidIssueInputError) {
            expect(error.field).toBe("issueNumber")
          }
        }),
      ))

    it("rejects a whitespace-only title and invalid creation date", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const titleError = yield* Effect.flip(
            db.storeIssue({
              repositoryId: repository.id,
              issueNumber: 1,
              title: "   ",
              ...sampleIssueFields,
              githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
              issueAuthor: null,
            }),
          )
          const dateError = yield* Effect.flip(
            db.storeIssue({
              repositoryId: repository.id,
              issueNumber: 1,
              title: "Valid title",
              ...sampleIssueFields,
              githubCreatedAt: new Date("invalid"),
              issueAuthor: null,
            }),
          )

          expect(titleError).toBeInstanceOf(InvalidIssueInputError)
          expect(dateError).toBeInstanceOf(InvalidIssueInputError)
        }),
      ))

    it("fails for an unknown repository", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const error = yield* Effect.flip(
            db.storeIssue({
              repositoryId: "repo-unknown",
              issueNumber: 1,
              title: "Unknown repository",
              ...sampleIssueFields,
              githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
              issueAuthor: null,
            }),
          )
          const listError = yield* Effect.flip(db.listIssues("repo-unknown"))

          expect(error).toBeInstanceOf(RepositoryNotFoundError)
          expect(listError).toBeInstanceOf(RepositoryNotFoundError)
        }),
      ))

    it("deletes an issue idempotently and records reconciliation success", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const sql = yield* SqlClient.SqlClient
          const repository = yield* addTestRepository(db)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 42,
            title: "Delete me",
            ...sampleIssueFields,
            githubCreatedAt: new Date("2026-07-01T12:00:00.000Z"),
            issueAuthor: null,
          })

          yield* db.deleteIssue(repository.id, 42)
          yield* db.deleteIssue(repository.id, 42)
          const reconciledAt = new Date("2026-07-13T08:00:00.000Z")
          yield* db.markIssuesReconciled(repository.id, reconciledAt)

          expect(yield* db.listIssues(repository.id)).toEqual([])
          const rows = yield* sql.unsafe(
            "SELECT issues_reconciled_at FROM repository WHERE id = ?",
            [repository.id],
          )
          expect(rows[0]?.["issues_reconciled_at"]).toBe(reconciledAt.getTime())
        }),
      ))

    it("upserts Linear Issues by native identity rather than leftover issue number", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const nativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
          const first = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 123,
            issueTracker: "linear",
            nativeId,
            displayId: "ENG-123",
            title: "Original Linear issue",
            ...sampleIssueFields,
            url: "https://linear.app/acme/issue/ENG-123",
            githubCreatedAt: new Date("2026-09-21T10:00:00.000Z"),
          })
          const updated = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 999,
            issueTracker: "linear",
            nativeId,
            displayId: "ENG-123",
            title: "Updated Linear issue",
            ...sampleIssueFields,
            url: "https://linear.app/acme/issue/ENG-123",
            githubCreatedAt: new Date("2026-09-21T10:00:00.000Z"),
          })

          expect(updated.id).toBe(first.id)
          expect(updated.issueNumber).toBe(999)
          expect(updated.nativeId).toBe(nativeId)
          expect(updated.displayId).toBe("ENG-123")
          expect(updated.title).toBe("Updated Linear issue")
          expect(yield* db.listIssues(repository.id)).toHaveLength(1)
        }),
      ))

    it("keeps Linear Issues distinct when leftover issue numbers collide", () =>
      runTest(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* addTestRepository(db)
          const first = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 1,
            issueTracker: "linear",
            nativeId: "native-eng-1",
            displayId: "ENG-1",
            title: "Engineering leaf",
            ...sampleIssueFields,
            url: "https://linear.app/acme/issue/ENG-1",
            githubCreatedAt: new Date("2026-09-21T10:00:00.000Z"),
          })
          const second = yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 1,
            issueTracker: "linear",
            nativeId: "native-des-1",
            displayId: "DES-1",
            title: "Design leaf",
            ...sampleIssueFields,
            url: "https://linear.app/acme/issue/DES-1",
            githubCreatedAt: new Date("2026-09-21T11:00:00.000Z"),
          })

          expect(first.id).not.toBe(second.id)
          expect(
            (yield* db.listIssues(repository.id))
              .map((issue) => issue.displayId)
              .toSorted(),
          ).toEqual(["DES-1", "ENG-1"])

          yield* db.deleteIssueByNativeId(
            repository.id,
            "linear",
            "native-eng-1",
          )
          expect(
            (yield* db.listIssues(repository.id)).map(
              (issue) => issue.displayId,
            ),
          ).toEqual(["DES-1"])
        }),
      ))
  })
})
