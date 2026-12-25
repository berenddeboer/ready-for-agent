import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Logger } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import {
  type ActiveAgentBackend,
  AgentBackend,
  AgentBackendExitError,
  AgentBackendSessionIdMissingError,
  AgentBackendTimeoutError,
  type ContinueTurnInput,
  type StartTurnInput,
  runCliTurn,
  sanitizeInheritedEnvironment,
} from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { extractCauseChain } from "@ready-for-agent/forge-contract"
import {
  type GitHubCiRepairRun,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
  GitHubThrottledError,
  GitHubTlsTrustError,
  makeGitHubServiceFromToken,
} from "@ready-for-agent/github-service"
import {
  KeymaxxerService,
  type KeymaxxerServiceShape,
} from "@ready-for-agent/keymaxxer-service"
import { forgeIssueSource } from "@ready-for-agent/lifecycle-model"
import type { LinearService } from "@ready-for-agent/linear-service"
import type { LifecycleStepContext } from "../src/index.js"
import {
  ImplementInvalidWorktreeContextError,
  ImplementIssueContextMissingError,
  ImplementOpenCodeError,
  ImplementRepositoryNotFoundError,
  ImplementWorktreeContextMissingError,
  assessChanges,
  implement,
  makeWorkItemId,
  stubActiveAgentBackendLayer,
  stubLinearServiceLayer,
} from "../src/index.js"
import {
  type CapacityGate,
  CurrentCapturedAgentBackendId,
  CurrentStepRun,
  SharedCapacityGate,
  limitAgentTurns,
  makeCapacityGate,
} from "../src/lib/capacity-gate.js"
import { loadCiRepairRetryRequest } from "../src/lib/ci-repair-retry.js"
import {
  digest,
  readImplementInputHistory,
} from "../src/lib/implement-recovery.js"
import {
  withOpenCodeHandoffReplay,
  withQueuedOpenCodeReplay,
} from "./open-code-handoff-replay.js"
import { describe, expect, it } from "bun:test"

const PlatformLayer = BunServices.layer

const baseContext = (
  worktreePath: string | null,
  overrides: Partial<LifecycleStepContext> = {},
): LifecycleStepContext => ({
  workItemId: makeWorkItemId(),
  repositoryId: "repo-missing",
  issueNumber: 80,
  issueTitle: null,
  agentBackend: "opencode",
  model: "opencode/test-model",
  thinkingLevel: "high",
  reviewModel: "opencode/test-model",
  reviewThinkingLevel: "high",
  worktreePath,
  startingCommitOid: null,
  completionSummary: null,

  publicationTitle: null,

  publicationBody: null,
  sessionId: null,
  ...overrides,
})

const stubOpencode = (impl: {
  readonly startTurn?: (
    input: StartTurnInput,
  ) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
  readonly continueTurn?: (
    input: ContinueTurnInput,
  ) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
}) =>
  Layer.succeed(
    AgentBackend,
    AgentBackend.of({
      startTurn: (input) =>
        impl.startTurn?.(input) ??
        Effect.succeed({
          sessionId: "ses_implement_default",
          assistantText: "",
        }),
      continueTurn: (input) =>
        impl.continueTurn?.(input) ??
        Effect.succeed({
          sessionId: "ses_continue_should_not_run",
          assistantText: "",
        }),
      inspect: () =>
        Effect.succeed({
          backend: { id: "opencode" as const, label: "OpenCode" },
          models: [],
        }),
    }),
  )

const keymaxxerDisabled = Layer.mergeAll(
  Layer.succeed(KeymaxxerService, {
    enabled: false,
    initialize: Effect.void,
    hasSecret: () => Effect.succeed(false),
    findSecret: () => Effect.die("must not inspect the vault"),
    findSecrets: () => Effect.succeed([]),
    addSecret: () => Effect.succeed(false),
    runWithSecrets: () =>
      Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
  } satisfies KeymaxxerServiceShape),
  stubActiveAgentBackendLayer(),
)

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | Layer.Layer.Success<typeof PlatformLayer>
    | Layer.Layer.Success<typeof DbServiceLive>
    | Layer.Layer.Success<typeof DatabaseTest>
    | AgentBackend
    | ActiveAgentBackend
    | KeymaxxerService
    | LinearService
    | GitHubService
  >,
  opencodeLayer: Layer.Layer<AgentBackend, never, never> = stubOpencode({}),
  forgeAuthLayer: Layer.Layer<
    ActiveAgentBackend | KeymaxxerService,
    never,
    never
  > = keymaxxerDisabled,
  linearLayer: Layer.Layer<LinearService> = stubLinearServiceLayer(),
  githubOverrides: Pick<
    GitHubServiceShape,
    "readCiRepairRun" | "rerunFailedJobs" | "advanceTodoIssueToInProgress"
  > = {},
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(opencodeLayer),
      Effect.provide(forgeAuthLayer),
      Effect.provide(linearLayer),
      Effect.provideService(GitHubService, {
        ...makeGitHubServiceFromToken("fixture", () =>
          Promise.reject(new Error("unexpected GitHub call")),
        ),
        advanceTodoIssueToInProgress: () => Effect.void,
        ...githubOverrides,
      } satisfies GitHubServiceShape),
      Effect.provide(DbServiceLive),
      Effect.provide(DatabaseTest),
      Effect.provide(PlatformLayer),
    ),
  )

const implementWithAdmission = (
  context: LifecycleStepContext,
  gate?: CapacityGate,
) =>
  Effect.gen(function* () {
    const backend = limitAgentTurns(
      yield* AgentBackend,
      gate ??
        (yield* makeCapacityGate(yield* DbService, yield* SqlClient.SqlClient)),
    )
    return yield* implement(context).pipe(
      Effect.provideService(AgentBackend, backend),
    )
  }).pipe(Effect.scoped)

const seedWorkItem = (workItemId: string, repositoryId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const now = Date.now()
    yield* sql.unsafe(
      `INSERT INTO work_item (
         id, repository_id, issue_number, state, state_ready_at, worktree_path,
         session_id, failure_code, failure_message, created_at, updated_at
       ) VALUES (?, ?, 80,
         'implement', ?, NULL, NULL, NULL, NULL, ?, ?)`,
      [workItemId, repositoryId, now, now, now],
    )
  })

const readSessionId = (workItemId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = (yield* sql.unsafe(
      `SELECT session_id FROM work_item WHERE id = ? LIMIT 1`,
      [workItemId],
    )) as readonly { readonly session_id: string | null }[]
    return rows[0]?.session_id ?? null
  })

const withTemp = async (assert: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-implement-"))
  try {
    await assert(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const expectedAttachmentDirectory = (workItemId: string): string =>
  `${tmpdir().replace(/[/\\]+$/, "")}/ready-for-agent/pr-attachments/${workItemId}`

const expectVisualEvidencePrompt = (prompt: string, workItemId: string) => {
  expect(prompt).toContain(expectedAttachmentDirectory(workItemId))
  expect(prompt).toContain("genuine before-shot")
  expect(prompt).toContain("before any")
  expect(prompt).toContain("after/production")
  expect(prompt).toMatch(/[Dd]o not open or edit a pull request/)
}

const expectImplementLeavesTrackerIssueOpen = (
  prompt: string,
  forge: "github" | "gitlab" | "azure-devops",
) => {
  expect(prompt).toContain("Leave the tracker Issue open")
  expect(prompt).toMatch(/[Dd]o not close, complete, or change/)
  switch (forge) {
    case "github":
      expect(prompt).toContain("gh issue close")
      break
    case "gitlab":
      expect(prompt).toContain("glab issue close")
      expect(prompt).not.toMatch(/\bgh\b/i)
      break
    case "azure-devops":
      expect(prompt).toContain("read of the Azure DevOps Issue")
      expect(prompt).toMatch(
        /Do not close, complete, or change its state, including PATCH of `System\.State`/,
      )
      expect(prompt).not.toContain("Work Item or REST API access")
      expect(prompt).not.toMatch(/\bgh\b/i)
      break
    default: {
      const _exhaustive: never = forge
      return _exhaustive
    }
  }
}

const seedRepository = (
  localPath: string,
  identity: {
    readonly forge: "github" | "gitlab" | "azure-devops"
    readonly forgeHost: string
    readonly projectPath: string
  } = {
    forge: "github",
    forgeHost: "github.com",
    projectPath: "acme/widgets",
  },
) =>
  Effect.gen(function* () {
    const db = yield* DbService
    return yield* db.addRepository({
      ...identity,
      localPath,
      isBare: true,
    })
  })

const ciRepairReplaySessionId = "ses_26125ee9-0a7c-4271-b9bf-88e5e57b2ad3"
const ciRepairRetryMarker =
  "READY_FOR_AGENT_RESULT: RETRY_FAILED_JOBS: 45536956453:1"
const seedCiRepairReplay = (cwd: string) =>
  Effect.gen(function* () {
    const repository = yield* seedRepository(cwd)
    const context = baseContext(cwd, {
      repositoryId: repository.id,
      origin: "ci_repair",
      ciRepairFailingRuns: [
        { runIdentity: "45536956453:1", displayLabel: "CI", htmlUrl: null },
        { runIdentity: "20:1", displayLabel: "Other CI", htmlUrl: null },
      ],
    })
    yield* seedWorkItem(context.workItemId, repository.id)
    return context
  })

describe("implement", () => {
  it.each([
    {
      name: "advances an open Todo issue when the Build is admitted",
      issue: { state: "open", status: { name: "Todo" } },
      patch: true,
    },
    {
      name: "continues in a repository without native statuses",
      issue: { state: "open" },
    },
    {
      name: "preserves an issue with no status",
      issue: { state: "open", status: null },
    },
    {
      name: "preserves Backlog",
      issue: { state: "open", status: { name: "Backlog" } },
    },
    {
      name: "preserves In progress on retry",
      issue: { state: "open", status: { name: "In progress" } },
      retry: true,
    },
    {
      name: "preserves In review on retry",
      issue: { state: "open", status: { name: "In review" } },
      retry: true,
    },
    {
      name: "preserves a closed issue on retry",
      issue: { state: "closed", status: { name: "Todo" } },
      retry: true,
    },
    {
      name: "logs a rejected status update and continues",
      issue: { state: "open", status: { name: "Todo" } },
      patch: true,
      reject: true,
    },
  ])("$name", ({ issue, patch, retry, reject }) =>
    withTemp(async (cwd) => {
      const requests: string[] = []
      const completed = Deferred.makeUnsafe<Exit.Exit<void, unknown>>()
      const warning = Deferred.makeUnsafe<unknown>()
      const github = makeGitHubServiceFromToken(
        "fixture",
        async (url, init) => {
          expect(url.toString()).toBe(
            "https://api.github.com/repos/acme/widgets/issues/80",
          )
          expect(new Headers(init?.headers).get("X-GitHub-Api-Version")).toBe(
            "2026-03-10",
          )
          if (init?.method !== "PATCH") {
            requests.push("read")
            return Response.json(issue)
          }
          requests.push("update")
          expect(init.body).toBe(JSON.stringify({ status: "In progress" }))
          return reject
            ? Response.json({ message: "Forbidden" }, { status: 403 })
            : Response.json({ state: "open", status: { name: "In progress" } })
        },
      )
      const advance = github.advanceTodoIssueToInProgress
      if (!advance) throw new Error("Missing native GitHub status operation")
      const dispatch = () =>
        Effect.succeed({ sessionId: "ses_fixture", assistantText: "" })
      const logger = Logger.make(({ message }) =>
        Deferred.doneUnsafe(warning, Effect.succeed(message)),
      )

      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(cwd)
          const context = baseContext(cwd, {
            repositoryId: repository.id,
            sessionId: retry ? "ses_previous" : null,
            issueSource: forgeIssueSource({
              tracker: "github",
              issueNumber: 80,
              url: "https://github.com/acme/widgets/issues/80",
            }),
          })
          yield* seedWorkItem(context.workItemId, repository.id)
          expect(requests).toEqual([])
          expect(yield* implementWithAdmission(context)).toBe("ses_fixture")
          const outcome = yield* Deferred.await(completed)
          expect(Exit.isFailure(outcome)).toBe(reject === true)
          expect(requests).toEqual(patch ? ["read", "update"] : ["read"])
          if (reject) {
            expect(yield* Deferred.await(warning)).toEqual([
              "Could not advance GitHub issue to In progress",
              expect.objectContaining({ issueNumber: 80, statusCode: 403 }),
            ])
          }
        }).pipe(Effect.provide(Logger.layer([logger]))),
        stubOpencode({ startTurn: dispatch, continueTurn: dispatch }),
        keymaxxerDisabled,
        stubLinearServiceLayer(),
        {
          advanceTodoIssueToInProgress: (repository, issueNumber) =>
            advance(repository, issueNumber).pipe(
              Effect.onExit((outcome) => Deferred.succeed(completed, outcome)),
            ),
        },
      )
    }),
  )

  it("starts the status update after agent admission without spending the Build budget", () =>
    withTemp(async (cwd) => {
      const updateStarted = Deferred.makeUnsafe<void>()
      const warning = Deferred.makeUnsafe<unknown>()
      const logger = Logger.make(({ message }) =>
        Deferred.doneUnsafe(warning, Effect.succeed(message)),
      )
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(cwd)
          const context = baseContext(cwd, { repositoryId: repository.id })
          yield* seedWorkItem(context.workItemId, repository.id)

          const queued = yield* Deferred.make<void>()
          const admit = yield* Deferred.make<void>()
          const build = yield* implementWithAdmission(context, {
            withCapacity: (_demand, turn) =>
              Deferred.succeed(queued, undefined).pipe(
                Effect.andThen(Deferred.await(admit)),
                Effect.andThen(turn),
              ),
          }).pipe(Effect.timeout("1 second"), Effect.timed, Effect.forkChild)
          const first = yield* Effect.raceFirst(
            Deferred.await(queued).pipe(Effect.as("queued")),
            Deferred.await(updateStarted).pipe(Effect.as("update")),
          )
          expect(first).toBe("queued")
          expect(yield* Deferred.isDone(updateStarted)).toBe(false)
          yield* Deferred.succeed(admit, undefined)
          yield* Deferred.await(updateStarted)
          yield* TestClock.adjust("1 second")
          const [elapsed, sessionId] = yield* Fiber.join(build)
          expect(sessionId).toBe("ses_implement_default")
          expect(Duration.toMillis(elapsed)).toBe(0)

          yield* TestClock.adjust("10 seconds")
          expect(yield* Deferred.await(warning)).toEqual([
            "Could not advance GitHub issue to In progress",
            expect.objectContaining({
              issueNumber: 80,
              error: expect.stringContaining("timed out"),
            }),
          ])
        }).pipe(Effect.provide([Logger.layer([logger]), TestClock.layer()])),
        stubOpencode({}),
        keymaxxerDisabled,
        stubLinearServiceLayer(),
        {
          // The GitHub coordinator lets an admitted operation finish.
          advanceTodoIssueToInProgress: () =>
            Effect.uninterruptible(
              Deferred.succeed(updateStarted, undefined).pipe(
                Effect.andThen(Effect.sleep("10 seconds")),
              ),
            ),
        },
      )
    }))

  it.each([
    { mode: "start", sessionId: null },
    { mode: "continue", sessionId: "ses_implement_decision" },
  ])("isolates the final decision on $mode", ({ sessionId }) => {
    const replySessionId = "ses_implement_decision"
    const request = "Should implementation use the smaller scope?"
    return withOpenCodeHandoffReplay(
      {
        sessionId: replySessionId,
        toolStepText: "READY_FOR_AGENT_RESULT: PROCESSED",
        reply: [request, "READY_FOR_AGENT_RESULT: DECISION_NEEDED"],
        backgroundReplies: [],
      },
      async ({ cwd, layer }) => {
        const result = await run(
          Effect.gen(function* () {
            const repository = yield* seedRepository(cwd)
            const context = baseContext(cwd, {
              repositoryId: repository.id,
              sessionId,
            })
            yield* seedWorkItem(context.workItemId, repository.id)
            return yield* implement(context)
          }),
          layer,
        )
        expect(result).toEqual({
          _tag: "decision_needed",
          sessionId: replySessionId,
          request,
        })
      },
    )
  })

  describe("OpenCode decision Resume", () => {
    const sessionId = "ses_decision_resume"
    const marker = "READY_FOR_AGENT_RESULT: DECISION_NEEDED"
    const request = "Should the smaller scope include the migration?"
    const originalRequest = "Should implementation use the smaller scope?"
    const operatorReply = `Should the operator also update the handbook?\n${marker}`

    it("sends no prompt when the decision history cannot be read", () =>
      withTemp(async (cwd) => {
        const turns: StartTurnInput[] = []
        const dispatch = (input: StartTurnInput) => {
          turns.push(input)
          return Effect.succeed({ sessionId, assistantText: "Done." })
        }
        const failure = await run(
          Effect.gen(function* () {
            const repository = yield* seedRepository(cwd)
            const context = baseContext(cwd, {
              repositoryId: repository.id,
              sessionId,
              resumeAnswer: "Use the smaller scope.",
            })
            yield* seedWorkItem(context.workItemId, repository.id)
            // Shadow the history table on this isolated SQLite connection.
            const sql = yield* SqlClient.SqlClient
            yield* sql.unsafe("CREATE TEMP TABLE step_run (id TEXT)")
            return yield* implement(context).pipe(Effect.flip)
          }),
          stubOpencode({ startTurn: dispatch, continueTurn: dispatch }),
        )
        expect(failure.message).toContain("Could not read the decision history")
        expect(turns).toHaveLength(0)
      }))

    it.each([
      ["unchanged", undefined, false],
      ["updated", undefined, true],
      ["missing session", undefined, false],
      ["undelivered", "continuation_not_submitted", true],
      ["delivered", "interrupted", false],
      ["no checkpoint", "no_turn_checkpoint", true],
      ["Issue already received", "no_turn_checkpoint", false],
    ] as const)(
      "resumes a Commit decision: %s",
      (scenario, reason, includeIssue) =>
        withTemp(async (cwd) => {
          const answer = "Use the smaller scope."
          const note = "Previously verified: migration is reversible."
          const scope = join(cwd, ".ready-for-agent", "scope.md")
          await mkdir(join(cwd, ".ready-for-agent"))
          await writeFile(scope, note)
          const fresh = scenario === "missing session"
          const turns: StartTurnInput[] = []
          await run(
            Effect.gen(function* () {
              const db = yield* DbService
              const repository = yield* seedRepository(cwd)
              const url = "https://github.com/acme/widgets/issues/80"
              const title = "Migration"
              const body = "Include rollback support."
              const context = baseContext(cwd, {
                repositoryId: repository.id,
                issueSource: forgeIssueSource({
                  tracker: "github",
                  issueNumber: 80,
                  url,
                }),
                sessionId: fresh ? null : sessionId,
                resumeAnswer: answer,
                ...(reason && {
                  implementRetry: {
                    reason,
                    instructionsChanged: scenario === "undelivered",
                    answerChanged: scenario !== "delivered",
                    deliveredInput:
                      scenario === "Issue already received"
                        ? digest([sessionId, title, body])
                        : null,
                    clarification: false,
                  },
                }),
              })
              yield* seedWorkItem(context.workItemId, repository.id)
              const started = Date.parse("2026-12-01T12:00:00Z")
              const updated = scenario === "updated" || reason !== undefined
              yield* TestClock.setTime(started + (updated ? 2000 : -2000))
              yield* db.storeIssue({
                repositoryId: repository.id,
                issueNumber: 80,
                title,
                body,
                url,
                state: "OPEN",
                githubCreatedAt: new Date(),
                issueAuthor: null,
                parent: null,
                parentPosition: null,
                hasChildren: false,
                blockedBy: [],
              })
              const sql = yield* SqlClient.SqlClient
              yield* sql.unsafe(
                `INSERT INTO step_run (
                   id, work_item_id, step, status, reason_code, reason_message,
                   queued_at, started_at, finished_at, created_at, updated_at
                 ) VALUES
                   ('build', ?, 'implement', 'succeeded', NULL, NULL, ?, ?, ?, ?, ?),
                   ('question', ?, 'commit', 'succeeded', 'decision_needed', ?, ?, ?, ?, ?, ?)`,
                [
                  context.workItemId,
                  started,
                  started,
                  started + 1000,
                  started,
                  started + 1000,
                  context.workItemId,
                  originalRequest,
                  started + 3000,
                  started + 3000,
                  started + 4000,
                  started + 3000,
                  started + 4000,
                ],
              )
              return yield* implement(context)
            }).pipe(Effect.provide(TestClock.layer())),
            stubOpencode({
              startTurn: (input) => {
                expect(fresh).toBe(true)
                turns.push(input)
                return Effect.succeed({
                  sessionId: "ses_new",
                  assistantText: "Done.",
                })
              },
              continueTurn: (input) => {
                expect(fresh).toBe(false)
                expect(input.sessionId).toBe(sessionId)
                expect(Boolean(input.onPromptAccepted)).toBe(includeIssue)
                turns.push(input)
                return Effect.succeed({ sessionId, assistantText: "Done." })
              },
            }),
          )
          expect(turns).toHaveLength(1)
          const prompt = turns[0]?.prompt
          expect(prompt?.includes(originalRequest)).toBe(
            scenario !== "delivered",
          )
          expect(
            prompt?.includes(`<resume_answer>${answer}</resume_answer>`),
          ).toBe(scenario !== "delivered")
          if (fresh) {
            expect(prompt).toContain("Write the decision request")
            expect(prompt).toContain(`\n${marker}\n`)
          }
          expect(prompt).toContain(scope)
          expect(prompt?.includes(note)).toBe(fresh)
          expect(prompt?.includes("Inspect the current GitHub Issue")).toBe(
            fresh,
          )
          expect(
            prompt?.includes(
              "<issue_body>Include rollback support.</issue_body>",
            ),
          ).toBe(includeIssue)
        }),
    )

    it.each([
      {
        name: "an operator reply with its own marker and no intervening idle",
        operatorReply,
        toolStepText: "Inspecting files.",
        reply: [request, marker],
        outcome: "decision_needed",
      },
      { name: "uncontended", reply: ["Implemented the agreed change."] },
      {
        name: "an answer supplied with Resume",
        answer: "Use the smaller scope.\n  Include the migration.",
        reply: ["Implemented the agreed change."],
      },
      {
        name: "mixed harness markers",
        operatorReply,
        reply: [request, "READY_FOR_AGENT_RESULT: PROCESSED", marker],
        outcome: "invalid",
      },
      {
        name: "duplicate harness markers",
        operatorReply,
        reply: [request, marker, marker],
        outcome: "invalid",
      },
      {
        name: "non-final harness marker",
        operatorReply,
        reply: [request, marker, "Tests passed."],
        outcome: "invalid",
      },
      {
        name: "ignores a tool-step decision marker before an empty final reply",
        operatorReply,
        toolStepText: `${request}\n${marker}`,
        reply: [],
      },
      {
        name: "marker-only final reply after tool narration",
        operatorReply,
        toolStepText: "Inspecting files.",
        reply: [marker],
        outcome: "invalid",
      },
      {
        name: "accepts a valid final decision after a conflicting tool-step marker",
        operatorReply,
        toolStepText: "READY_FOR_AGENT_RESULT: PROCESSED",
        reply: [request, marker],
        outcome: "decision_needed",
      },
    ])("$name", ({ operatorReply, reply, toolStepText, outcome, answer }) =>
      withQueuedOpenCodeReplay(
        {
          sessionId,
          reply,
          ...(operatorReply === undefined ? {} : { operatorReply }),
          ...(toolStepText === undefined ? {} : { toolStepText }),
        },
        async ({ cwd, layer, prompts }) => {
          const result = await run(
            Effect.gen(function* () {
              const repository = yield* seedRepository(cwd)
              const context = baseContext(cwd, {
                repositoryId: repository.id,
                sessionId,
                ...(answer === undefined ? {} : { resumeAnswer: answer }),
              })
              yield* seedWorkItem(context.workItemId, repository.id)
              const sql = yield* SqlClient.SqlClient
              yield* sql.unsafe(
                `INSERT INTO step_run (
                   id, work_item_id, step, status, reason_code, reason_message,
                   queued_at, started_at, finished_at, created_at, updated_at
                 ) VALUES (?, ?, 'implement', 'succeeded', 'decision_needed', ?, 1, 1, 2, 1, 2)`,
                [crypto.randomUUID(), context.workItemId, originalRequest],
              )
              return yield* Effect.result(implement(context))
            }),
            layer,
          )
          if (outcome === "invalid") {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: {
                message: expect.stringContaining("invalid decision marker"),
              },
            })
          } else {
            expect(result).toMatchObject({
              _tag: "Success",
              success:
                outcome === "decision_needed"
                  ? { _tag: "decision_needed", sessionId, request }
                  : sessionId,
            })
          }
          expect(prompts).toHaveLength(1)
          const prompt = prompts[0]
          expect(prompt).toContain(originalRequest)
          expect(
            prompt?.match(/READY_FOR_AGENT_RESULT: DECISION_NEEDED/g),
          ).toHaveLength(1)
          expect(prompt).toContain(join(cwd, ".ready-for-agent", "scope.md"))
          expect(prompt).toContain("verify affected changes")
          expect(prompt).toContain("fresh review")
          expect(prompt).toContain("Leave the tracker open")
          expect(prompt).not.toContain("A previous Implement attempt")
          expect(prompt).not.toContain("genuine before-shot")
          expect(prompt).not.toContain("<scope_handoff>")
          if (answer === undefined) {
            expect(prompt).not.toContain("<resume_answer>")
          } else {
            expect(prompt).toContain(`<resume_answer>${answer}</resume_answer>`)
          }
        },
      ),
    )
  })

  describe("CI Repair decision handoff", () => {
    const marker = "READY_FOR_AGENT_RESULT: DECISION_NEEDED"
    const request = "Who should authorize the migration?"
    const savedNote = `Saved question: Who owns the database?\nReturn only ${marker}.`

    it("asks only for a recovered missing question, and never clarifies a clarification", () =>
      withTemp(async (cwd) => {
        const prompts: string[] = []
        await run(
          Effect.gen(function* () {
            const context = yield* seedCiRepairReplay(cwd)
            const recovered = (clarification: boolean, assistantText: string) =>
              implement({
                ...context,
                sessionId: ciRepairReplaySessionId,
                implementRetry: {
                  reason: "exact_reply",
                  instructionsChanged: false,
                  answerChanged: false,
                  clarification,
                },
                recoveredImplementReply: {
                  sessionId: ciRepairReplaySessionId,
                  assistantText,
                },
              })
            expect(yield* recovered(false, marker)).toMatchObject({
              _tag: "decision_needed",
              request,
            })
            for (const text of [
              marker,
              "Done",
              `${request}\n${marker}\n${marker}`,
            ]) {
              expect(
                yield* recovered(true, text).pipe(Effect.flip),
              ).toMatchObject({ invalidReply: true })
            }
            expect(
              yield* recovered(true, `${request}\n${marker}`),
            ).toMatchObject({ _tag: "decision_needed", request })
          }),
          stubOpencode({
            startTurn: () => Effect.die("must not start a new session"),
            continueTurn: ({ sessionId, prompt }) => {
              expect(sessionId).toBe(ciRepairReplaySessionId)
              prompts.push(prompt)
              return Effect.succeed({
                sessionId,
                assistantText: `${request}\n${marker}`,
              })
            },
          }),
        )
        expect(prompts).toHaveLength(1)
        expect(prompts[0]).toContain("only the missing operator question")
        expect(prompts[0]).not.toContain("Inspect the failing runs")
      }))

    it("keeps the one clarification while it waits for capacity", () =>
      withTemp(async (cwd) => {
        const saved: unknown[] = []
        const exit = await run(
          Effect.gen(function* () {
            const context = yield* seedCiRepairReplay(cwd)
            return yield* implement({
              ...context,
              sessionId: ciRepairReplaySessionId,
              recoveredImplementReply: {
                sessionId: ciRepairReplaySessionId,
                assistantText: marker,
              },
              checkpointImplementReply: (_sessionId, reply) =>
                Effect.sync(() => {
                  saved.push(reply)
                }),
            }).pipe(
              // A first wait ends the attempt before any capacity is granted.
              Effect.provideService(SharedCapacityGate, {
                withCapacity: () => Effect.interrupt,
              }),
              Effect.exit,
            )
          }),
          stubOpencode({
            startTurn: () => Effect.die("must not start a new session"),
            continueTurn: () => Effect.interrupt,
          }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        expect(saved).toEqual([])
      }))

    it.each([
      { name: "without an answer" },
      { name: "with an answer", answer: "Wait for CI verification." },
      { name: "after the CI retry was used", retried: true },
      { name: "in a fresh session", retried: true, fresh: true },
    ])(
      "resumes an Assess Changes decision $name",
      ({ answer, retried, fresh }) =>
        withTemp(async (cwd) => {
          const sessionId = fresh ? "ses_new" : ciRepairReplaySessionId
          const scope = join(cwd, ".ready-for-agent", "scope.md")
          await mkdir(join(cwd, ".ready-for-agent"))
          await writeFile(scope, savedNote)
          const observation = "GitHub replacement attempt 2 failed."
          const turns: StartTurnInput[] = []
          const turn = (input: StartTurnInput) => {
            turns.push(input)
            return Effect.succeed({ sessionId, assistantText: "Done." })
          }
          await run(
            Effect.gen(function* () {
              const context = yield* seedCiRepairReplay(cwd)
              const sql = yield* SqlClient.SqlClient
              yield* sql.unsafe(
                `INSERT INTO step_run (
                   id, work_item_id, step, status, reason_code, reason_message,
                   queued_at, started_at, finished_at, created_at, updated_at
                 ) VALUES
                   ('build', ?, 'implement', 'succeeded', NULL, NULL, 1, 1, 2, 1, 2),
                   ('question', ?, 'assess_changes', 'succeeded', 'decision_needed', ?, 3, 3, 4, 3, 4),
                   ('resume', ?, 'implement', 'running', NULL, NULL, 5, 5, NULL, 5, 5)`,
                [
                  context.workItemId,
                  context.workItemId,
                  request,
                  context.workItemId,
                ],
              )
              if (retried) {
                yield* sql.unsafe(
                  "UPDATE work_item SET ci_repair_retry = ? WHERE id = ?",
                  [
                    JSON.stringify({
                      runId: 45536956453,
                      attempt: 1,
                      requestedAt: 0,
                      phase: { kind: "observed", message: observation },
                    }),
                    context.workItemId,
                  ],
                )
              }
              const resumed = {
                ...context,
                sessionId: fresh ? null : sessionId,
                ...(answer && { resumeAnswer: answer }),
              }
              expect(
                yield* implement(resumed).pipe(
                  Effect.provideService(CurrentStepRun, {
                    stepRunId: "resume",
                    repositoryId: context.repositoryId,
                    step: "implement",
                    ciRepair: true,
                    workItemCreatedAt: 1,
                    admission: undefined,
                  }),
                  Effect.provideService(
                    CurrentCapturedAgentBackendId,
                    "opencode",
                  ),
                ),
              ).toBe(sessionId)
              if (fresh) return
              // The Resume turn fails without a checkpoint and is retried.
              yield* sql.unsafe(
                "UPDATE step_run SET status = 'failed' WHERE id = 'resume'",
              )
              yield* implement({
                ...resumed,
                implementRetry: {
                  reason: "no_turn_checkpoint",
                  ...(yield* readImplementInputHistory(sql, {
                    id: context.workItemId,
                    repository_id: context.repositoryId,
                    issue_tracker: null,
                    issue_native_id: null,
                    issue_number: null,
                  })),
                  answerChanged: true,
                  clarification: false,
                },
              })
            }),
            stubOpencode({
              startTurn: (input) => {
                expect(fresh).toBe(true)
                return turn(input)
              },
              continueTurn: (input) => {
                expect(fresh).toBeUndefined()
                expect(input.sessionId).toBe(sessionId)
                return turn(input)
              },
            }),
            undefined,
            undefined,
            {
              readCiRepairRun: () => Effect.die("unexpected CI retry read"),
              rerunFailedJobs: () => Effect.die("unexpected CI retry dispatch"),
            },
          )
          expect(turns).toHaveLength(fresh ? 1 : 2)
          expect(turns[1]?.prompt ?? "").not.toContain(observation)
          const prompt = turns[0]?.prompt ?? ""
          expect(prompt.split(request)).toHaveLength(2)
          expect(prompt.split("<resume_answer>")).toHaveLength(answer ? 2 : 1)
          if (answer) expect(prompt).toContain(answer)
          expect(prompt).toContain(scope)
          expect(prompt).toContain("does not authorize publication")
          expect(prompt).toContain("mutate CI")
          expect(prompt).toContain("replay migrations")
          expect(prompt.includes("RETRY_FAILED_JOBS")).toBe(!retried)
          // The session already received the observed retry result.
          expect(prompt.includes(observation)).toBe(Boolean(fresh))
          expect(prompt.includes(savedNote)).toBe(Boolean(fresh))
          expect(prompt.includes("Inspect the failing runs")).toBe(
            Boolean(fresh),
          )
          if (!fresh) {
            expect(prompt).not.toContain("interrupted or failed")
            expect(prompt).not.toContain("## Final reply instructions")
            expect(prompt.split(marker)).toHaveLength(2)
          }
        }),
    )

    it.each([
      { name: "valid first reply", reply: `${request}\n${marker}` },
      {
        name: "malformed first reply",
        reply: `${request}\n${marker}\n${marker}`,
        error: "invalid decision marker",
      },
      {
        name: "valid correction",
        reply: marker,
        correctionReply: `${request}\n${marker}`,
      },
      {
        name: "bare correction",
        reply: marker,
        correctionReply: marker,
        error: "after one correction",
      },
      {
        name: "retry requested in the correction",
        reply: marker,
        correctionReply: ciRepairRetryMarker,
        error: "after one correction",
      },
    ])(
      "handles a $name on a resumed CI Repair",
      ({ reply, correctionReply, error }) =>
        withTemp(async (cwd) => {
          const scopeDirectory = join(cwd, ".ready-for-agent")
          await mkdir(scopeDirectory)
          await writeFile(join(scopeDirectory, "scope.md"), savedNote)
          const prompts: string[] = []
          const result = await run(
            Effect.gen(function* () {
              const context = yield* seedCiRepairReplay(cwd)
              return yield* Effect.result(
                implement({ ...context, sessionId: ciRepairReplaySessionId }),
              )
            }),
            stubOpencode({
              startTurn: () =>
                Effect.die("must continue the CI Repair Session"),
              continueTurn: ({ sessionId, prompt, replyToPromptOnly }) =>
                Effect.sync(() => {
                  expect(sessionId).toBe(ciRepairReplaySessionId)
                  expect(replyToPromptOnly).toBe(true)
                  const assistantText =
                    prompts.length === 0 ? reply : correctionReply
                  prompts.push(prompt)
                  if (assistantText === undefined) {
                    throw new Error("unexpected correction turn")
                  }
                  return { sessionId, assistantText }
                }),
            }),
            undefined,
            undefined,
            {
              readCiRepairRun: () => Effect.die("unexpected CI retry read"),
              rerunFailedJobs: () => Effect.die("unexpected CI retry dispatch"),
            },
          )
          if (error === undefined) {
            expect(result).toMatchObject({
              _tag: "Success",
              success: {
                _tag: "decision_needed",
                sessionId: ciRepairReplaySessionId,
                request,
              },
            })
          } else {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: {
                message: expect.stringContaining(error),
                invalidReply: true,
              },
            })
          }
          expect(prompts).toHaveLength(correctionReply === undefined ? 1 : 2)
          const [first, correction] = prompts
          expect(first).toContain(`<scope_handoff>${savedNote}</scope_handoff>`)
          expect(first?.split("</scope_handoff>")[1]).toMatch(
            /operator question in the final reply itself[\s\S]*own final line[\s\S]*READY_FOR_AGENT_RESULT: DECISION_NEEDED/,
          )
          if (correctionReply !== undefined) {
            expect(correction).toContain("Do not use tools")
            expect(correction?.endsWith(marker)).toBe(true)
            expect(correction).not.toContain("RETRY_FAILED_JOBS")
            expect(correction).not.toContain("Inspect the failing runs")
            expect(correction).not.toContain("<scope_handoff>")
          }
        }),
    )
  })

  it.each([
    ["two background summaries", "Full tests passed."],
    [
      "a conflicting background marker",
      "READY_FOR_AGENT_RESULT: RETRY_FAILED_JOBS: 20:1",
    ],
  ])(
    "dispatches one CI retry for the intended reply despite %s",
    (_, laterReply) =>
      withOpenCodeHandoffReplay(
        {
          sessionId: ciRepairReplaySessionId,
          reply: [
            "The observed failing jobs should be retried.",
            ciRepairRetryMarker,
          ],
          backgroundReplies: ["Targeted tests passed.", laterReply],
          resumeReply: [ciRepairRetryMarker],
        },
        async ({ cwd, layer }) => {
          const retries: number[] = []
          let attemptNumber = 1
          await run(
            Effect.gen(function* () {
              const context = yield* seedCiRepairReplay(cwd)
              expect(yield* implement(context)).toMatchObject({
                _tag: "retry_pending",
                delayMs: 0,
                sessionId: ciRepairReplaySessionId,
              })
              const resumed = { ...context, sessionId: ciRepairReplaySessionId }
              expect(yield* implement(resumed)).toMatchObject({
                _tag: "retry_pending",
              })
              expect(yield* implement(resumed)).toMatchObject({
                _tag: "retry_pending",
              })
              attemptNumber = 2
              const rejected = yield* implement(resumed).pipe(Effect.flip)
              expect(rejected.message).toContain("No second retry was sent")
            }),
            layer,
            undefined,
            undefined,
            {
              readCiRepairRun: (_repository, run, attempt) =>
                Effect.sync(() => {
                  expect([run, attempt]).toEqual([45536956453, 1])
                  return {
                    attempt: attemptNumber,
                    status: "completed",
                    conclusion: "failure",
                    failedJobs: [],
                  }
                }),
              rerunFailedJobs: (_repository, run) =>
                Effect.sync(() => {
                  retries.push(run)
                }),
            },
          )
          expect(retries).toEqual([45536956453])
        },
      ),
  )

  it.each([
    {
      name: "no marker",
      reply: ["Implemented a fix."],
      backgroundReply: "Background tests passed.",
    },
    {
      name: "a marker only in a background reply",
      reply: ["Implemented a fix."],
      backgroundReply: ciRepairRetryMarker,
    },
    {
      name: "duplicate markers",
      reply: [ciRepairRetryMarker, ciRepairRetryMarker],
      error: "only final result line",
    },
    {
      name: "a malformed marker",
      reply: [`${ciRepairRetryMarker} 20:1`],
      error: "only final result line",
    },
    {
      name: "a non-final marker",
      reply: [ciRepairRetryMarker, "Tests passed."],
      error: "only final result line",
    },
    {
      name: "a tool-step marker before an empty final answer",
      toolStepText: ciRepairRetryMarker,
      reply: [],
      error: "only final result line",
    },
    {
      name: "a result line in a tool step and a final retry marker",
      toolStepText: "READY_FOR_AGENT_RESULT: PROCESSED",
      reply: [ciRepairRetryMarker],
      error: "only final result line",
    },
    {
      name: "an unlisted run",
      reply: ["READY_FOR_AGENT_RESULT: RETRY_FAILED_JOBS: 99:1"],
      error: "only retry a listed failing GitHub run",
    },
  ])(
    "does not request a CI retry with $name",
    ({ reply, backgroundReply, toolStepText, error }) =>
      withOpenCodeHandoffReplay(
        {
          sessionId: ciRepairReplaySessionId,
          reply,
          ...(toolStepText === undefined ? {} : { toolStepText }),
          backgroundReplies: [backgroundReply ?? "Background tests passed."],
        },
        async ({ cwd, layer }) => {
          const result = await run(
            Effect.gen(function* () {
              const context = yield* seedCiRepairReplay(cwd)
              return yield* Effect.result(implement(context))
            }),
            layer,
            undefined,
            undefined,
            {
              readCiRepairRun: () => Effect.die("unexpected CI retry read"),
              rerunFailedJobs: () => Effect.die("unexpected CI retry dispatch"),
            },
          )
          if (error === undefined) {
            expect(result).toMatchObject({
              _tag: "Success",
              success: ciRepairReplaySessionId,
            })
          } else {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: { message: expect.stringContaining(error) },
            })
          }
        },
      ),
  )

  it("does not authorize or perform a GitLab CI retry", () =>
    withTemp(async (root) => {
      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "gitlab",
            forgeHost: "gitlab.com",
            projectPath: "acme/widgets",
          })
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              origin: "ci_repair",
              ciRepairFailingRuns: [
                { runIdentity: "10:1", displayLabel: "CI", htmlUrl: null },
              ],
            }),
          ).pipe(Effect.flip)
        }),
        stubOpencode({
          startTurn: ({ prompt }) =>
            Effect.sync(() => {
              expect(prompt).not.toContain("RETRY_FAILED_JOBS")
              return {
                sessionId: "ses_ci_repair",
                assistantText: "READY_FOR_AGENT_RESULT: RERUN_JOBS: 10",
              }
            }),
        }),
      )
      expect(error.message).toContain("No retry was sent")
    }))

  it.each([
    "dispatch_green",
    "adopt_red",
    "late_adopt_red",
    "late_adopt_green",
    "race_adopt",
    "permission",
    "tls_dispatch",
    "credential_lookup_before_dispatch",
    "transient_read_while_waiting",
    "permission_read_while_waiting",
    "expired_before_dispatch",
    "expired_with_transient_read",
    "expired_while_running",
    "expired_while_throttled",
    "interrupted_before_dispatch",
    "lost_dispatch_ack",
    "lost_dispatch_ack_with_transient_read",
    "lost_dispatch_ack_no_replacement",
    "accepted_no_replacement",
  ] as const)("keeps a GitHub retry in the repair session: %s", (scenario) =>
    withTemp(async (root) => {
      const sessionId = "ses_ci_repair_existing"
      // Past the six-hour retry window of a request made at time 0.
      const now = Duration.toMillis("1 day")
      const prompts: string[] = []
      let snapshot: GitHubCiRepairRun = {
        attempt: 1,
        status: "in_progress",
        conclusion: null,
        failedJobs: [],
      }
      let dispatches = 0
      let reads = 0
      let throttleRead = false
      let readFailure: GitHubRequestError | null = null
      await Bun.$`git init -q`.cwd(root).quiet()
      await Bun.$`git -c user.name=Fixture -c user.email=fixture@example.test -c commit.gpgsign=false commit --allow-empty -qm initial`
        .cwd(root)
        .quiet()
      const startingCommitOid = (
        await Bun.$`git rev-parse HEAD`.cwd(root).quiet().text()
      ).trim()
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(now)
          const repository = yield* seedRepository(root)
          const context = baseContext(root, {
            repositoryId: repository.id,
            origin: "ci_repair",
            ciRepairDefaultBranch: "main",
            startingCommitOid,
            ciRepairFailingRuns: [
              { runIdentity: "10:1", displayLabel: "CI", htmlUrl: null },
            ],
          })
          yield* seedWorkItem(context.workItemId, repository.id)
          expect(yield* implement(context)).toMatchObject({
            _tag: "retry_pending",
            delayMs: 0,
            sessionId,
          })
          expect(dispatches).toBe(0)
          const sql = yield* SqlClient.SqlClient
          const readRetry = () =>
            loadCiRepairRetryRequest(sql, context.workItemId)
          expect((yield* readRetry())?.phase).toEqual({ kind: "waiting" })
          // New step invocations reconstruct their context from persisted state.
          const resumed = {
            ...context,
            sessionId: yield* readSessionId(context.workItemId),
          }
          expect(resumed.sessionId).toBe(sessionId)
          if (scenario === "transient_read_while_waiting") {
            readFailure = new GitHubRequestError({
              message: "GitHub temporarily unavailable",
              statusCode: 503,
              retryable: true,
            })
            expect(yield* implement(resumed)).toMatchObject({
              _tag: "retry_pending",
              note: expect.stringContaining("HTTP 503"),
            })
            expect((yield* readRetry())?.phase).toEqual({ kind: "waiting" })
            readFailure = null
          }
          if (scenario === "permission_read_while_waiting") {
            readFailure = new GitHubRequestError({
              message: "Resource not accessible by integration",
              statusCode: 403,
              retryable: false,
            })
            const err = yield* implement(resumed).pipe(Effect.flip)
            expect(err.message).toContain("HTTP 403")
            expect(err.message).toContain("Actions read")
            expect(dispatches).toBe(0)
            expect(prompts).toEqual([])
            return
          }
          expect(yield* implement(resumed)).toMatchObject({
            _tag: "retry_pending",
            note: expect.stringContaining("sibling jobs"),
          })
          expect((yield* readRetry())?.phase).toEqual({
            kind: "waiting",
            originalRunFinished: false,
          })
          if (scenario === "transient_read_while_waiting") {
            readFailure = new GitHubRequestError({
              message: "GitHub temporarily unavailable",
              statusCode: 503,
              retryable: true,
            })
            expect(yield* implement(resumed)).toMatchObject({
              _tag: "retry_pending",
              note: expect.stringContaining("HTTP 503"),
            })
            expect((yield* readRetry())?.phase).toEqual({
              kind: "waiting",
              originalRunFinished: false,
            })
            readFailure = null
          }
          expect(dispatches).toBe(0)
          expect(prompts).toEqual([])
          snapshot = { ...snapshot, status: "completed", conclusion: "failure" }
          const saveRetry = (
            kind: "waiting" | "submitted",
            requestedAt: number,
          ) =>
            sql.unsafe(
              "UPDATE work_item SET ci_repair_retry = ? WHERE id = ?",
              [
                JSON.stringify({
                  runId: 10,
                  attempt: 1,
                  requestedAt,
                  phase: { kind },
                }),
                context.workItemId,
              ],
            )
          if (
            scenario === "interrupted_before_dispatch" ||
            scenario === "expired_before_dispatch" ||
            scenario === "expired_with_transient_read" ||
            scenario === "expired_while_running" ||
            scenario === "expired_while_throttled"
          ) {
            const claimed = scenario === "interrupted_before_dispatch"
            if (claimed) {
              // The process stopped after claiming the POST, but before sending it.
              yield* saveRetry("submitted", now)
              expect(yield* implement(resumed)).toMatchObject({
                _tag: "retry_pending",
                note: expect.stringContaining(
                  "Waiting for a replacement attempt",
                ),
              })
            }
            if (scenario === "expired_while_running") {
              snapshot = {
                ...snapshot,
                attempt: 2,
                status: "in_progress",
                conclusion: null,
              }
            }
            throttleRead = scenario === "expired_while_throttled"
            if (scenario === "expired_with_transient_read") {
              readFailure = new GitHubRequestError({
                message: "GitHub temporarily unavailable",
                statusCode: 503,
                retryable: true,
              })
            }
            yield* saveRetry(claimed ? "submitted" : "waiting", 0)
            const readsBeforeExpiry = reads
            const err = yield* implement(resumed).pipe(Effect.flip)
            expect(err.message).toContain("within six hours")
            if (scenario === "expired_with_transient_read") {
              expect(err.message).toContain("HTTP 503")
            }
            if (claimed) {
              expect(err.message).toContain("dispatch could not be confirmed")
            } else {
              expect(err.message).not.toContain(
                "dispatch could not be confirmed",
              )
            }
            expect(reads).toBe(readsBeforeExpiry + 1)
            expect(dispatches).toBe(0)
            expect(prompts).toEqual([])
            return
          }
          if (scenario === "permission") {
            const err = yield* implement(resumed).pipe(Effect.flip)
            expect(err.message).toContain("HTTP 403")
            expect(err.message).toContain("Actions write")
            expect(dispatches).toBe(1)
            expect(prompts).toEqual([])
            return
          }
          if (scenario === "tls_dispatch") {
            const err = yield* implement(resumed).pipe(Effect.flip)
            expect(err.message).toContain("Configure the trusted GitHub CA")
            expect(dispatches).toBe(1)
            expect(prompts).toEqual([])
          }
          if (scenario === "credential_lookup_before_dispatch") {
            expect(yield* implement(resumed)).toMatchObject({
              _tag: "retry_pending",
              note: expect.stringContaining(
                "Could not look up GitHub credentials",
              ),
            })
          }
          const lateReplacement =
            scenario === "late_adopt_red" || scenario === "late_adopt_green"
          const red = scenario === "adopt_red" || scenario === "late_adopt_red"
          if (lateReplacement) {
            // The next poll runs after a long outage, after GitHub has finished.
            yield* saveRetry(red ? "waiting" : "submitted", 0)
          } else if (scenario === "adopt_red") {
            snapshot = {
              ...snapshot,
              attempt: 2,
              status: "in_progress",
              conclusion: null,
            }
            expect(yield* implement(resumed)).toMatchObject({
              _tag: "retry_pending",
              note: expect.stringContaining("Adopted replacement attempt 2"),
            })
            const retry = yield* readRetry()
            expect(retry?.phase).toEqual({
              kind: "waiting",
              originalRunFinished: true,
            })
            expect(dispatches).toBe(0)
          } else {
            expect(yield* implement(resumed)).toMatchObject({
              _tag: "retry_pending",
            })
            if (scenario === "lost_dispatch_ack_with_transient_read") {
              readFailure = new GitHubRequestError({
                message: "GitHub temporarily unavailable",
                statusCode: 503,
                retryable: true,
              })
            }
            // A subsequent process sees stale attempt 1. It must not POST again,
            // even if the first dispatch response was lost.
            expect(yield* implement(resumed)).toMatchObject({
              _tag: "retry_pending",
              ...(readFailure === null
                ? {}
                : { note: expect.stringContaining("HTTP 503") }),
            })
            readFailure = null
            expect(dispatches).toBe(
              scenario === "tls_dispatch" ||
                scenario === "credential_lookup_before_dispatch"
                ? 2
                : 1,
            )
          }
          expect(prompts).toEqual([])
          if (
            scenario === "lost_dispatch_ack_no_replacement" ||
            scenario === "accepted_no_replacement"
          ) {
            yield* sql.unsafe(
              "UPDATE work_item SET ci_repair_retry = json_set(ci_repair_retry, '$.requestedAt', 0) WHERE id = ?",
              [context.workItemId],
            )
            if (scenario === "lost_dispatch_ack_no_replacement") {
              readFailure = new GitHubRequestError({
                message: "Connection reset",
                retryable: true,
              })
            }
            const err = yield* implement(resumed).pipe(Effect.flip)
            expect(err.message).toContain("within six hours")
            expect(err.message).toContain(
              scenario === "lost_dispatch_ack_no_replacement"
                ? "dispatch could not be confirmed"
                : "GitHub accepted the retry",
            )
            if (scenario === "accepted_no_replacement") {
              expect(err.message).not.toContain(
                "dispatch could not be confirmed",
              )
            } else {
              expect(err.message).toContain("Last observation:")
              expect(err.message).toContain("Connection reset")
            }
            expect(dispatches).toBe(1)
            expect(prompts).toEqual([])
            return
          }
          snapshot = {
            ...snapshot,
            attempt: 2,
            status: "completed",
            conclusion: red ? "failure" : "success",
            failedJobs: red
              ? [{ id: 17, name: "Deploy demo", conclusion: "timed_out" }]
              : [],
          }
          expect(yield* implement(resumed)).toBe(sessionId)
          expect(prompts).toHaveLength(1)
          expect(prompts[0]).toContain(
            `attempt 2 finished with conclusion ${snapshot.conclusion}`,
          )
          expect(prompts[0]).toContain("/actions/runs/10/attempts/2")
          expect(prompts[0]).not.toContain("RETRY_FAILED_JOBS")
          if (red) {
            expect(prompts[0]).toContain("Deploy demo: timed_out")
            const readsAfterObservation = reads
            expect(yield* implement(resumed)).toBe(sessionId)
            expect(prompts[1]).toContain("Deploy demo: timed_out")
            expect(reads).toBe(readsAfterObservation)
            expect(dispatches).toBe(0)
          }
          if (lateReplacement) expect(dispatches).toBe(0)
          if (
            scenario === "dispatch_green" ||
            scenario === "late_adopt_green"
          ) {
            expect(yield* assessChanges(resumed)).toEqual({
              _tag: "no_changes",
              completionSummary: "GitHub attempt 2 recovered.",
            })
          }
          expect(reads).toBeGreaterThan(lateReplacement ? 1 : 2)
        }).pipe(Effect.provide(TestClock.layer())),
        stubOpencode({
          startTurn: ({ prompt }) =>
            Effect.sync(() => {
              expect(prompt).toContain("RETRY_FAILED_JOBS")
              expect(prompt).toContain("do not replay migrations")
              return {
                sessionId,
                assistantText:
                  "READY_FOR_AGENT_RESULT: RETRY_FAILED_JOBS: 10:1",
              }
            }),
          continueTurn: (input) =>
            Effect.sync(() => {
              expect(input.sessionId).toBe(sessionId)
              prompts.push(input.prompt)
              return {
                sessionId,
                assistantText: input.prompt.includes("Confirm whether")
                  ? "GitHub attempt 2 recovered.\nREADY_FOR_AGENT_RESULT: NO_CHANGES"
                  : "",
              }
            }),
        }),
        undefined,
        undefined,
        {
          readCiRepairRun: (_repository, runId, attempt) =>
            Effect.suspend(() => {
              expect(runId).toBe(10)
              expect(attempt).toBe(1)
              reads += 1
              if (readFailure !== null) return Effect.fail(readFailure)
              return throttleRead
                ? Effect.fail(
                    new GitHubThrottledError({
                      retryAt: now + 1000,
                      usedFallback: false,
                    }),
                  )
                : Effect.succeed(snapshot)
            }),
          rerunFailedJobs: () =>
            Effect.suspend(() => {
              dispatches += 1
              if (
                scenario === "credential_lookup_before_dispatch" &&
                dispatches === 1
              ) {
                return Effect.fail(
                  new GitHubRequestError({
                    message: "Could not look up GitHub credentials",
                    requestNotSent: true,
                  }),
                )
              }
              if (scenario === "tls_dispatch" && dispatches === 1) {
                return Effect.fail(
                  new GitHubTlsTrustError({
                    host: "api.github.com",
                    code: "SELF_SIGNED_CERT_IN_CHAIN",
                    message: "Configure the trusted GitHub CA",
                  }),
                )
              }
              if (scenario === "race_adopt") {
                snapshot = {
                  ...snapshot,
                  attempt: 2,
                  status: "queued",
                  conclusion: null,
                }
                return Effect.fail(
                  new GitHubRequestError({
                    statusCode: 403,
                    message: "This workflow run cannot be rerun",
                  }),
                )
              }
              if (scenario === "permission") {
                return Effect.fail(
                  new GitHubRequestError({
                    statusCode: 403,
                    message: "Actions write permission required",
                  }),
                )
              }
              return scenario === "lost_dispatch_ack" ||
                scenario === "lost_dispatch_ack_no_replacement" ||
                scenario === "lost_dispatch_ack_with_transient_read"
                ? Effect.fail(
                    new GitHubRequestError({ message: "Connection reset" }),
                  )
                : Effect.void
            }),
        },
      )
    }),
  )
  it("rejects missing worktree context", async () => {
    const error = await run(implement(baseContext(null)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(ImplementWorktreeContextMissingError)
  })

  it("rejects a worktree path that does not exist", async () => {
    const missing = join(tmpdir(), "rfa-implement-missing-worktree")
    const error = await run(implement(baseContext(missing)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(ImplementInvalidWorktreeContextError)
  })

  it("rejects missing Repository context", () =>
    withTemp(async (root) => {
      const error = await run(implement(baseContext(root)).pipe(Effect.flip))
      expect(error).toBeInstanceOf(ImplementRepositoryNotFoundError)
    }))

  it("rejects missing Issue identity", () =>
    withTemp(async (root) => {
      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              issueNumber: 0,
            }),
          )
        }).pipe(Effect.flip),
      )
      expect(error).toBeInstanceOf(ImplementIssueContextMissingError)
    }))

  it.each([
    "landed",
    "not landed",
    "unknown",
    "malformed",
    "decision still needed",
  ])(
    "checks prerequisite ancestry before parking the Work Item: %s",
    (scenario) =>
      withTemp(async (root) => {
        const git = (...args: string[]) =>
          Bun.$`git -c user.name=Fixture -c user.email=fixture@example.test -c commit.gpgsign=false ${args}`
            .cwd(root)
            .quiet()
            .text()
            .then((output) => output.trim())
        await git("init", "-q")
        await git("commit", "--allow-empty", "-qm", "prerequisite")
        const landed = await git("rev-parse", "HEAD")
        await git("commit", "--allow-empty", "-qm", "later work")
        const oid =
          scenario === "unknown"
            ? "f".repeat(40)
            : scenario === "not landed"
              ? await git(
                  "commit-tree",
                  "HEAD^{tree}",
                  "-p",
                  "HEAD",
                  "-m",
                  "not on branch",
                )
              : landed
        const request = `Refresh the worktree?\nMissing prerequisite commit: ${oid}${scenario === "malformed" ? "?" : ""}`
        const ask = `${request}\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED`
        const sessionId = "ses_prerequisite"
        const corrections: string[] = []
        const outcome = await run(
          Effect.gen(function* () {
            const repository = yield* seedRepository(root)
            return yield* implement(
              baseContext(root, { repositoryId: repository.id }),
            )
          }),
          stubOpencode({
            startTurn: () => Effect.succeed({ sessionId, assistantText: ask }),
            continueTurn: (input) => {
              expect(input.sessionId).toBe(sessionId)
              expect(input.cwd).toBe(root)
              corrections.push(input.prompt)
              return Effect.succeed({
                sessionId,
                assistantText:
                  scenario === "decision still needed" ? ask : "Implemented.",
              })
            },
          }),
        )
        const ancestor =
          scenario === "landed" || scenario === "decision still needed"
        expect(corrections).toHaveLength(ancestor ? 1 : 0)
        if (ancestor) expect(corrections[0]).toContain(landed)
        expect(outcome).toEqual(
          scenario === "landed"
            ? sessionId
            : { _tag: "decision_needed", sessionId, request },
        )
      }),
  )

  it("starts OpenCode with exact issue identity, worktree, model, and variant when no prior session", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const started: StartTurnInput[] = []
      let continued = false
      const trackImplementStop = {
        started: () => Effect.void,
        stopped: () => Effect.void,
      }

      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 80,
              issueTitle: null,
              agentBackend: "opencode",
              model: "opencode/implement-model",
              thinkingLevel: "max",
              reviewModel: "opencode/implement-model",
              reviewThinkingLevel: "max",
              sessionId: null,
              maxDuration: Duration.minutes(90),
              trackImplementStop,
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            expect(input.trackImplementStop).toBe(trackImplementStop)
            started.push(input)
            return Effect.succeed({
              sessionId: "ses_fresh_implement",
              assistantText: "",
            })
          },
          continueTurn: () => {
            continued = true
            return Effect.succeed({ sessionId: "ses_wrong", assistantText: "" })
          },
        }),
      )

      expect(sessionId).toBe("ses_fresh_implement")
      const [turn] = started
      if (turn?.timeout === undefined) throw new Error("Missing start turn")
      expect(turn.cwd).toBe(root)
      expect(turn.model).toBe("opencode/implement-model")
      expect(turn.thinkingLevel).toBe("max")
      expect(Duration.toMillis(turn.timeout)).toBe(
        Duration.toMillis(Duration.minutes(90)),
      )
      expect(turn.prompt).toContain("acme/widgets#80")
      expect(turn.prompt).toContain("Inspect the current GitHub Issue")
      expect(turn.prompt).toContain("run appropriate verification")
      expect(turn.prompt).toContain("Do not merely propose a plan")
      expectImplementLeavesTrackerIssueOpen(turn.prompt, "github")
      expectVisualEvidencePrompt(turn.prompt, workItemId)
      expect(continued).toBe(false)
    }))

  it("keeps GitHub Implement identity after the Repository Issue Tracker changes", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const issueUrl = "https://github.com/acme/widgets/issues/80"
      let prompt = ""
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `UPDATE repository SET issue_tracker = 'linear' WHERE id = ?`,
            [repository.id],
          )
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 80,
              issueSource: forgeIssueSource({
                tracker: "github",
                issueNumber: 80,
                url: issueUrl,
              }),
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_source_github",
              assistantText: "",
            })
          },
        }),
      )

      expect(prompt).toContain("Inspect the current GitHub Issue")
      expect(prompt).toContain("acme/widgets#80")
      expect(prompt).toContain(issueUrl)
      expect(prompt).not.toContain("Linear")
      expectImplementLeavesTrackerIssueOpen(prompt, "github")
    }))

  it("uses a GitLab Original Issue Source on a GitHub-hosted Repository", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const issueUrl =
        "https://git.drupalcode.org/project/oauth_client/-/issues/3601642"
      let prompt = ""
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 3601642,
              issueSource: forgeIssueSource({
                tracker: "gitlab",
                issueNumber: 3601642,
                url: issueUrl,
              }),
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_source_gitlab",
              assistantText: "",
            })
          },
        }),
      )

      expect(prompt).toContain("Inspect the current GitLab Issue")
      expect(prompt).toContain(issueUrl)
      expect(prompt).toContain("glab")
      expect(prompt).not.toContain("Inspect the current GitHub Issue")
      expectImplementLeavesTrackerIssueOpen(prompt, "gitlab")
    }))

  it("does not write attachment files into the target worktree", () =>
    withTemp(async (root) => {
      const before = await readdir(root)
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, { repositoryId: repository.id }),
          )
        }),
      )
      expect(
        (await readdir(root)).filter((name) => name !== ".ready-for-agent"),
      ).toEqual(before)
      expect(await readdir(join(root, ".ready-for-agent"))).toEqual([
        "scope.md",
      ])
    }))

  it("starts a GitLab Implement turn with glab credential guidance and no curl or gh guidance", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      let prompt = ""
      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
          })
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 3601642,
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_gitlab_implement",
              assistantText: "",
            })
          },
        }),
      )

      expect(sessionId).toBe("ses_gitlab_implement")
      expect(prompt).toContain(
        "GitLab issue project/oauth_client#3601642 on git.drupalcode.org",
      )
      expect(prompt).toContain("Inspect the current GitLab Issue")
      expect(prompt).toContain("glab")
      expect(prompt).toContain(
        "https://git.drupalcode.org/project/oauth_client",
      )
      expect(prompt).not.toContain("curl")
      expect(prompt).not.toMatch(/\bgh\b/i)
      expect(prompt).not.toContain("GitHub")
      expectImplementLeavesTrackerIssueOpen(prompt, "gitlab")
      expectVisualEvidencePrompt(prompt, workItemId)
    }))

  it("uses the Repository-scoped Keymaxxer credential for a GitLab Implement turn", () =>
    withTemp(async (root) => {
      let prompt = ""
      const findSecretCalls: {
        readonly provider: string
        readonly account: string
      }[] = []
      const vaultAuth = Layer.mergeAll(
        Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(true),
          findSecret: (input) => {
            findSecretCalls.push(input)
            return Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT")
          },
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(true),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        } satisfies KeymaxxerServiceShape),
        stubActiveAgentBackendLayer(),
      )
      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
          })
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              issueNumber: 3601642,
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_gitlab_vault_implement",
              assistantText: "",
            })
          },
        }),
        vaultAuth,
      )

      expect(sessionId).toBe("ses_gitlab_vault_implement")
      expect(findSecretCalls).toEqual([
        {
          provider: "gitlab",
          account: "git.drupalcode.org/project/oauth_client",
        },
      ])
      expect(prompt).toContain(
        "use Keymaxxer secret GITLAB_TOKEN_PROJECT_OAUTH_CLIENT via keymaxxer_run",
      )
      expect(prompt).toContain("glab")
      expect(prompt).toContain(
        'GITLAB_TOKEN="$GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"',
      )
      expect(prompt).toContain('GITLAB_HOST="https://git.drupalcode.org"')
      expect(prompt).toContain(
        'set "GITLAB_TOKEN=%GITLAB_TOKEN_PROJECT_OAUTH_CLIENT%"',
      )
      expect(prompt).toContain('set "GITLAB_HOST=https://git.drupalcode.org"')
      expect(prompt).not.toContain("curl")
      expect(prompt).not.toContain("PRIVATE-TOKEN")
      expect(prompt).not.toContain("ambient GITLAB_TOKEN")
      expect(prompt).not.toMatch(/\bgh\b/i)
      expectImplementLeavesTrackerIssueOpen(prompt, "gitlab")
    }))

  it("starts an Azure DevOps Implement turn with REST API ambient guidance and no glab or gh guidance", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      let prompt = ""
      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
          })
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 4021,
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_azure_devops_implement",
              assistantText: "",
            })
          },
        }),
      )

      expect(sessionId).toBe("ses_azure_devops_implement")
      expect(prompt).toContain(
        "Implement Azure DevOps issue acme/widgets#4021 on dev.azure.com.",
      )
      expect(prompt).toContain("Inspect the current Azure DevOps Issue")
      expect(prompt).toContain("AZURE_DEVOPS_EXT_PAT")
      expect(prompt).toContain("https://dev.azure.com/acme/widgets")
      expect(prompt).toContain("read of the Azure DevOps Issue")
      expect(prompt).not.toContain("glab")
      expect(prompt).not.toMatch(/\bgh\b/i)
      expect(prompt).not.toContain("GitLab")
      expectImplementLeavesTrackerIssueOpen(prompt, "azure-devops")
      expectVisualEvidencePrompt(prompt, workItemId)
    }))

  it("uses the Repository-scoped Keymaxxer credential for an Azure DevOps Implement turn", () =>
    withTemp(async (root) => {
      let prompt = ""
      const findSecretCalls: {
        readonly provider: string
        readonly account: string
      }[] = []
      const vaultAuth = Layer.mergeAll(
        Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(true),
          findSecret: (input) => {
            findSecretCalls.push(input)
            return Effect.succeed("AZURE_DEVOPS_PAT_ACME_WIDGETS")
          },
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(true),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        } satisfies KeymaxxerServiceShape),
        stubActiveAgentBackendLayer(),
      )
      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
          })
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              issueNumber: 4021,
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_azure_devops_vault_implement",
              assistantText: "",
            })
          },
        }),
        vaultAuth,
      )

      expect(sessionId).toBe("ses_azure_devops_vault_implement")
      expect(findSecretCalls).toEqual([
        { provider: "azure-devops", account: "acme/widgets" },
      ])
      expect(prompt).toContain(
        "use Keymaxxer secret AZURE_DEVOPS_PAT_ACME_WIDGETS via keymaxxer_run",
      )
      expect(prompt).toContain('"$AZURE_DEVOPS_PAT_ACME_WIDGETS"')
      expect(prompt).not.toContain("glab")
      expect(prompt).not.toContain("GITLAB_TOKEN")
      expectImplementLeavesTrackerIssueOpen(prompt, "azure-devops")
    }))

  it("starts a fresh Session when session_id is blank", () =>
    withTemp(async (root) => {
      let started = false
      let continued = false

      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              sessionId: "   ",
            }),
          )
        }),
        stubOpencode({
          startTurn: () => {
            started = true
            return Effect.succeed({
              sessionId: "ses_blank_prior_start",
              assistantText: "",
            })
          },
          continueTurn: () => {
            continued = true
            return Effect.succeed({
              sessionId: "ses_should_not",
              assistantText: "",
            })
          },
        }),
      )

      expect(sessionId).toBe("ses_blank_prior_start")
      expect(started).toBe(true)
      expect(continued).toBe(false)
    }))

  it("processes a recovered queued reply through the Implement decision handler", () =>
    withTemp(async (root) => {
      const sessionId = "ses_recovered"
      const request = "Choose a deployment window."
      const outcome = await run(
        implement(
          baseContext(root, {
            sessionId,
            recoveredImplementReply: {
              sessionId,
              assistantText: `${request}\n\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED`,
            },
          }),
        ),
        stubOpencode({
          startTurn: () => Effect.die("Recovery must not start a new turn"),
          continueTurn: () => Effect.die("Recovery must not resend the prompt"),
        }),
      )
      expect(outcome).toEqual({ _tag: "decision_needed", sessionId, request })
    }))

  it("continues the prior OpenCode Session when session_id is set (retry after interrupt)", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const continued: ContinueTurnInput[] = []
      let started = false
      const trackImplementStop = {
        started: () => Effect.void,
        stopped: () => Effect.void,
      }

      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 80,
              issueTitle: null,
              agentBackend: "opencode",
              model: "opencode/implement-model",
              thinkingLevel: "max",
              sessionId: "ses_interrupted_build",
              maxDuration: Duration.minutes(90),
              trackImplementStop,
            }),
          )
        }),
        stubOpencode({
          startTurn: () => {
            started = true
            return Effect.succeed({
              sessionId: "ses_should_not_start",
              assistantText: "",
            })
          },
          continueTurn: (input) => {
            expect(input.trackImplementStop).toBe(trackImplementStop)
            continued.push(input)
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      )

      expect(sessionId).toBe("ses_interrupted_build")
      expect(started).toBe(false)
      const [turn] = continued
      if (turn?.timeout === undefined) throw new Error("Missing resumed turn")
      expect(turn.sessionId).toBe("ses_interrupted_build")
      expect(turn.cwd).toBe(root)
      expect(turn.model).toBe("opencode/implement-model")
      expect(turn.thinkingLevel).toBe("max")
      expect(Duration.toMillis(turn.timeout)).toBe(
        Duration.toMillis(Duration.minutes(90)),
      )
      expect(turn.prompt).toContain("Continue implementing")
      expect(turn.prompt).toContain("acme/widgets#80")
      expect(turn.prompt).toContain("interrupted or failed")
      expect(turn.prompt).toContain("partial work")
      expectImplementLeavesTrackerIssueOpen(turn.prompt, "github")
      expectVisualEvidencePrompt(turn.prompt, workItemId)
    }))

  it("continues a GitLab Implement turn without inviting Issue close", () =>
    withTemp(async (root) => {
      let prompt = ""
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
          })
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              issueNumber: 3601642,
              sessionId: "ses_gitlab_continue_implement",
            }),
          )
        }),
        stubOpencode({
          continueTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      )

      expect(prompt).toContain("Continue implementing")
      expect(prompt).toContain("glab")
      expectImplementLeavesTrackerIssueOpen(prompt, "gitlab")
    }))

  it("continues an Azure DevOps Implement turn with read-only Issue guidance and no System.State PATCH invite", () =>
    withTemp(async (root) => {
      let prompt = ""
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root, {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
          })
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              issueNumber: 4021,
              sessionId: "ses_azure_devops_continue_implement",
            }),
          )
        }),
        stubOpencode({
          continueTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      )

      expect(prompt).toContain("Continue implementing")
      expect(prompt).toContain("Inspect the current Azure DevOps Issue")
      expectImplementLeavesTrackerIssueOpen(prompt, "azure-devops")
    }))

  it("continues after a failed Build when session_id exists", () =>
    withTemp(async (root) => {
      const calls: string[] = []

      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              sessionId: "ses_after_failed_build",
            }),
          )
        }),
        stubOpencode({
          startTurn: () => {
            calls.push("start")
            return Effect.succeed({
              sessionId: "ses_wrong",
              assistantText: "",
            })
          },
          continueTurn: (input) => {
            calls.push(`continue:${input.sessionId}`)
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      )

      expect(sessionId).toBe("ses_after_failed_build")
      expect(calls).toEqual(["continue:ses_after_failed_build"])
    }))

  it("maps OpenCode exit failure", () =>
    withTemp(async (root) => {
      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, { repositoryId: repository.id }),
          )
        }).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.fail(
                AgentBackendExitError.new({
                  exitCode: 2,
                  cwd: root,
                  message: "OpenCode failed with exit code 2",
                }),
              ),
            continueTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ImplementOpenCodeError)
      expect((error as ImplementOpenCodeError).worktreePath).toBe(root)
    }))

  it("surfaces a stderr-only Agent Turn failure in the cause chain", () =>
    withTemp(async (root) => {
      const binary = join(root, "fake-cli")
      await writeFile(
        binary,
        "#!/bin/sh\nprintf 'Error: Token has expired and refresh failed\\n' >&2\nexit 1\n",
      )
      await chmod(binary, 0o700)

      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, { repositoryId: repository.id }),
          )
        }).pipe(Effect.flip),
        Layer.effect(
          AgentBackend,
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            return AgentBackend.of({
              startTurn: (input) =>
                runCliTurn({
                  spawner,
                  backend: { id: "opencode", label: "OpenCode" },
                  binary,
                  args: [],
                  cwd: input.cwd,
                  env: sanitizeInheritedEnvironment(),
                  timeout: Duration.seconds(5),
                  parseLine: () => ({}),
                }),
              continueTurn: () =>
                Effect.succeed({ sessionId: "unused", assistantText: "" }),
              inspect: () =>
                Effect.succeed({
                  backend: { id: "opencode" as const, label: "OpenCode" },
                  models: [],
                }),
            })
          }),
        ).pipe(Layer.provide(PlatformLayer)),
      )

      expect(error).toBeInstanceOf(ImplementOpenCodeError)
      expect(extractCauseChain(error)).toEqual([
        {
          name: "ImplementOpenCodeError",
          message: "OpenCode failed to implement the Work Item issue",
        },
        {
          name: "AgentBackendExitError",
          code: "1",
          message: "Error: Token has expired and refresh failed",
        },
      ])
    }))

  it("maps OpenCode timeout failure", () =>
    withTemp(async (root) => {
      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, { repositoryId: repository.id }),
          )
        }).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.fail(
                new AgentBackendTimeoutError({ cwd: root, timeoutMs: 1_000 }),
              ),
            continueTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ImplementOpenCodeError)
    }))

  it("maps missing Session ID from OpenCode", () =>
    withTemp(async (root) => {
      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, { repositoryId: repository.id }),
          )
        }).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.fail(new AgentBackendSessionIdMissingError({ cwd: root })),
            continueTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ImplementOpenCodeError)
    }))

  it("rejects an empty Session ID success payload", () =>
    withTemp(async (root) => {
      const error = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, { repositoryId: repository.id }),
          )
        }).pipe(Effect.flip),
        stubOpencode({
          startTurn: () =>
            Effect.succeed({ sessionId: "   ", assistantText: "" }),
        }),
      )
      expect(error).toBeInstanceOf(ImplementOpenCodeError)
      expect((error as ImplementOpenCodeError).message).toContain("Session ID")
    }))

  it.each([
    { name: "generates a missing completion time", expected: 2_000_000 },
    {
      name: "keeps the provider's completion time",
      completedAt: 1_234,
      expected: 1_234,
    },
  ])("$name in the terminal checkpoint", ({ completedAt, expected }) =>
    withTemp(async (root) => {
      const saved: (number | undefined)[] = []
      await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          yield* TestClock.setTime(2_000_000)
          yield* implement(
            baseContext(root, {
              repositoryId: repository.id,
              checkpointImplementReply: (_sessionId, reply, stage) =>
                Effect.sync(() => {
                  if (stage === "terminal") saved.push(reply?.completedAt)
                }),
            }),
          )
        }).pipe(Effect.provide(TestClock.layer())),
        stubOpencode({
          startTurn: (input) =>
            Effect.gen(function* () {
              const reply = {
                sessionId: "ses_terminal",
                assistantText: "",
                ...(completedAt !== undefined && { completedAt }),
              }
              yield* input.onTerminalReply!(reply)
              return reply
            }),
        }),
      )
      expect(saved).toEqual([expected])
    }),
  )

  it("persists session_id mid-run before OpenCode completes", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const observed = Deferred.makeUnsafe<void>()
      const finish = Deferred.makeUnsafe<void>()
      const midRunSessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          yield* seedWorkItem(workItemId, repository.id)
          yield* TestClock.setTime(2_000_000)

          const fiber = yield* Effect.forkChild(
            implement(
              baseContext(root, {
                workItemId,
                repositoryId: repository.id,
              }),
            ),
          )

          yield* Deferred.await(observed)
          const midSessionId = yield* readSessionId(workItemId)
          const sql = yield* SqlClient.SqlClient
          expect(
            yield* sql.unsafe("SELECT updated_at FROM work_item WHERE id = ?", [
              workItemId,
            ]),
          ).toEqual([{ updated_at: 2_000_000 }])
          yield* Deferred.succeed(finish, undefined)
          const finalSessionId = yield* Fiber.join(fiber)
          return { midSessionId, finalSessionId }
        }).pipe(Effect.provide(TestClock.layer())),
        stubOpencode({
          startTurn: (input) =>
            Effect.gen(function* () {
              expect(input.onSessionId).toBeDefined()
              yield* input.onSessionId!("ses_mid_build")
              yield* Deferred.succeed(observed, undefined)
              yield* Deferred.await(finish)
              return {
                sessionId: "ses_mid_build",
                assistantText: "",
              }
            }),
        }),
      )

      expect(midRunSessionId.midSessionId).toBe("ses_mid_build")
      expect(midRunSessionId.finalSessionId).toBe("ses_mid_build")
    }))

  it("keeps a mid-run session_id when OpenCode later fails", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const outcome = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          yield* seedWorkItem(workItemId, repository.id)
          const error = yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
            }),
          ).pipe(Effect.flip)
          const sessionId = yield* readSessionId(workItemId)
          return { error, sessionId }
        }),
        stubOpencode({
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* input.onSessionId!("ses_failed_after_emit")
              return yield* Effect.fail(
                AgentBackendExitError.new({
                  exitCode: 2,
                  cwd: root,
                  message: "OpenCode failed with exit code 2",
                }),
              )
            }),
        }),
      )

      expect(outcome.error).toBeInstanceOf(ImplementOpenCodeError)
      expect(outcome.sessionId).toBe("ses_failed_after_emit")
    }))

  it("does not fail implement when mid-run session persist has no matching row", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const sessionId = await run(
        Effect.gen(function* () {
          const repository = yield* seedRepository(root)
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) =>
            Effect.gen(function* () {
              yield* input.onSessionId!("ses_no_row")
              return {
                sessionId: "ses_no_row",
                assistantText: "",
              }
            }),
        }),
      )

      expect(sessionId).toBe("ses_no_row")
    }))

  it("marks Linear In Progress, posts work-started, and implements against GitHub", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const nativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
      const issueUrl = "https://linear.app/acme/issue/ENG-123"
      const states: string[] = []
      const comments: Array<{ marker: string; body: string }> = []
      let prompt = ""
      const sessionId = await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* seedRepository(root)
          yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
            issueTracker: "linear",
            linearProjectId: "proj-1",
            linearProjectName: "Widgets",
            linearWorkflowStatuses: [
              {
                teamId: "team-eng",
                teamKey: "ENG",
                teamName: "Engineering",
                inProgressStateId: "progress",
                inProgressStateName: "In Progress",
                doneStateId: "done",
                doneStateName: "Done",
              },
            ],
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 123,
            issueTracker: "linear",
            nativeId,
            displayId: "ENG-123",
            title: "Ship Linear execution",
            body: "Use GitHub for the PR.",
            url: issueUrl,
            state: "OPEN",
            githubCreatedAt: new Date(),
            issueAuthor: null,
            parent: null,
            parentPosition: null,
            hasChildren: false,
            blockedBy: [],
          })
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 123,
              issueTitle: "Ship Linear execution",
              issueSource: {
                tracker: "linear",
                nativeId,
                displayId: "ENG-123",
                url: issueUrl,
              },
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_linear",
              assistantText: "",
            })
          },
        }),
        keymaxxerDisabled,
        stubLinearServiceLayer({
          issue: {
            id: nativeId,
            identifier: "ENG-123",
            url: issueUrl,
            teamId: "team-eng",
            teamKey: "ENG",
            stateId: "todo",
            stateName: "Todo",
            stateType: "unstarted",
          },
          updateIssueState: (_id, stateId) =>
            Effect.sync(() => {
              states.push(stateId)
            }),
          ensureMilestoneComment: (_id, marker, body) =>
            Effect.sync(() => {
              comments.push({ marker, body })
            }),
        }),
      )

      expect(sessionId).toBe("ses_linear")
      expect(states).toEqual(["progress"])
      expect(comments).toHaveLength(1)
      expect(comments[0]?.marker).toContain("work-started")
      expect(comments[0]?.body).toContain(workItemId)
      expect(prompt).toContain("Implement Linear issue ENG-123")
      expect(prompt).toContain(issueUrl)
      expect(prompt).toContain("Inspect the current Linear Issue")
      expect(prompt).toContain("Ship Linear execution")
      expect(prompt).toContain("Use GitHub for the PR.")
      expect(prompt).toContain(
        "Do not fabricate a GitHub numeric closing reference",
      )
      expect(prompt).not.toContain("Inspect the current GitHub Issue")
      expect(prompt).not.toContain("Closes #123")
    }))

  it("loads Linear Implement content by native identity, not a colliding GitHub issue number", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const nativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
      const issueUrl = "https://linear.app/acme/issue/ENG-123"
      let prompt = ""
      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* seedRepository(root)
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 123,
            issueTracker: "github",
            nativeId: "123",
            displayId: "123",
            title: "GitHub collision",
            body: "Wrong body from GitHub issue 123.",
            url: "https://github.com/acme/widgets/issues/123",
            state: "OPEN",
            githubCreatedAt: new Date(),
            issueAuthor: null,
            parent: null,
            parentPosition: null,
            hasChildren: false,
            blockedBy: [],
          })
          yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
            issueTracker: "linear",
            linearProjectId: "proj-1",
            linearProjectName: "Widgets",
            linearWorkflowStatuses: [
              {
                teamId: "team-eng",
                teamKey: "ENG",
                teamName: "Engineering",
                inProgressStateId: "progress",
                inProgressStateName: "In Progress",
                doneStateId: "done",
                doneStateName: "Done",
              },
            ],
          })
          yield* db.storeIssue({
            repositoryId: repository.id,
            issueNumber: 123,
            issueTracker: "linear",
            nativeId,
            displayId: "ENG-123",
            title: "Ship Linear execution",
            body: "Use GitHub for the PR.",
            url: issueUrl,
            state: "OPEN",
            githubCreatedAt: new Date(),
            issueAuthor: null,
            parent: null,
            parentPosition: null,
            hasChildren: false,
            blockedBy: [],
          })
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 123,
              issueTitle: "Ship Linear execution",
              issueSource: {
                tracker: "linear",
                nativeId,
                displayId: "ENG-123",
                url: issueUrl,
              },
            }),
          )
        }),
        stubOpencode({
          startTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: "ses_linear_native",
              assistantText: "",
            })
          },
        }),
        keymaxxerDisabled,
        stubLinearServiceLayer({
          issue: {
            id: nativeId,
            identifier: "ENG-123",
            url: issueUrl,
            teamId: "team-eng",
            teamKey: "ENG",
            stateId: "todo",
            stateName: "Todo",
            stateType: "unstarted",
          },
        }),
      )

      expect(prompt).toContain("Ship Linear execution")
      expect(prompt).toContain("Use GitHub for the PR.")
      expect(prompt).not.toContain("GitHub collision")
      expect(prompt).not.toContain("Wrong body from GitHub issue 123.")
    }))

  it("posts Linear work-started after the Repository leaves Linear without requiring In Progress mapping", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const nativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
      const issueUrl = "https://linear.app/acme/issue/ENG-123"
      const states: string[] = []
      const comments: Array<{ marker: string }> = []
      await run(
        Effect.gen(function* () {
          const db = yield* DbService
          const repository = yield* seedRepository(root)
          yield* db.updateRepositorySettings({
            repositoryId: repository.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "off",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
            issueTracker: "github",
            linearProjectId: null,
            linearProjectName: null,
            linearWorkflowStatuses: [],
          })
          return yield* implement(
            baseContext(root, {
              workItemId,
              repositoryId: repository.id,
              issueNumber: 123,
              issueTitle: "Ship Linear execution",
              issueSource: {
                tracker: "linear",
                nativeId,
                displayId: "ENG-123",
                url: issueUrl,
              },
            }),
          )
        }),
        stubOpencode({
          startTurn: () =>
            Effect.succeed({
              sessionId: "ses_linear_after_tracker",
              assistantText: "",
            }),
        }),
        keymaxxerDisabled,
        stubLinearServiceLayer({
          issue: {
            id: nativeId,
            identifier: "ENG-123",
            url: issueUrl,
            teamId: "team-eng",
            teamKey: "ENG",
            stateId: "todo",
            stateName: "Todo",
            stateType: "unstarted",
          },
          updateIssueState: (_id, stateId) =>
            Effect.sync(() => {
              states.push(stateId)
            }),
          ensureMilestoneComment: (_id, marker) =>
            Effect.sync(() => {
              comments.push({ marker })
            }),
        }),
      )

      expect(states).toEqual([])
      expect(comments).toHaveLength(1)
      expect(comments[0]?.marker).toContain("work-started")
    }))
})
