import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Duration, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import {
  AgentBackend,
  AgentBackendExitError,
} from "@ready-for-agent/agent-backend"
import { makeFileDatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import type {
  SpecFollowUpPublication,
  SpecObservation,
} from "@ready-for-agent/forge-contract"
import { GitHubService } from "@ready-for-agent/github-service"
import {
  LinearService,
  defaultLinearServiceShape,
} from "@ready-for-agent/linear-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  DEFAULT_LIFECYCLE_MAX_DURATIONS,
  LifecycleSteps,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  createWorktree,
  makeWorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
} from "../src/index.js"
import { locateJsonError } from "../src/lib/locate-json-error.js"
import { validateSpec } from "../src/lib/validate-spec.js"
import { describe, expect, it } from "bun:test"

const marker = "READY_FOR_AGENT_SPEC_FINDINGS:"
const sessionId = "validator-session"
const secret = "PRIVATE-REPORT-TEXT"
const specUrl = "https://github.com/acme/widgets/issues/7"

const met = (index: number) => ({
  requirementId: `requirement-${index}`,
  requirement: `Requirement ${index} works`,
  environment: "local",
  status: "met",
  evidence: [
    { kind: "delivery", environment: "local", detail: `${secret} ${index}` },
  ],
})
const unmet = (index: number) => ({
  ...met(index),
  status: "unmet",
  evidence: [
    {
      kind: "defect",
      environment: "local",
      detail: `${secret} ${index}`,
      gapId: `gap-${index}`,
    },
  ],
  followUps: [
    {
      gapId: `gap-${index}`,
      kind: "fix",
      owner: "agent",
      title: `Fix ${index}`,
      task: `Repair ${index}`,
      acceptanceCheck: `Check ${index}`,
    },
  ],
})
const unverified = (index: number) => ({
  ...met(index),
  status: "unverified",
  evidence: [
    { kind: "unavailable", environment: "local", detail: `${secret} ${index}` },
  ],
})
const findings = [
  ...Array.from({ length: 10 }, (_, index) => met(index + 1)),
  unmet(11),
  unmet(12),
  unverified(13),
]
const decision = {
  kind: "decision_needed",
  question: "Keep or drop requirement 2?",
  evidence: ["A comment suggests dropping it."],
  findings: [met(1), unverified(2)],
}
const framed = (json: string) => `${marker}\n${json}`
const valid = (payload: unknown) => framed(JSON.stringify(payload))
const extraDelimiters = framed(
  JSON.stringify(findings).replace(
    ',{"requirementId":"requirement-13"',
    ']},{"requirementId":"requirement-13"',
  ),
)

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, stdout: "pipe", stderr: "pipe" },
  )
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}
const no = () => Effect.die("Spec Validation must not run this operation")

type Turn = Parameters<typeof AgentBackend.Service.continueTurn>[0]
type Reply = string | AgentBackendExitError | "hang"

/** Run Validate Spec, retrying after each failure while replies remain. */
const runValidation = async (
  replies: readonly Reply[],
  maxDuration?: Duration.Input,
) => {
  const root = await mkdtemp(join(tmpdir(), "spec-correction-"))
  const turns: (Omit<Turn, "sessionId"> & { sessionId?: string })[] = []
  const publications: SpecFollowUpPublication[] = []
  const answer = (turn: (typeof turns)[number]) =>
    Effect.suspend(() => {
      const reply = replies[turns.length]
      turns.push(turn)
      if (reply === undefined) return Effect.die("Unexpected extra turn")
      if (reply === "hang") return Effect.never
      return typeof reply === "string"
        ? Effect.succeed({ sessionId, assistantText: reply })
        : Effect.fail(reply)
    })
  const observed = {
    tracker: "github",
    nativeId: "7",
    displayId: "7",
    url: specUrl,
    readiness: "all-descendants-closed",
    descendants: [{ nativeId: "child", closureReason: "completed" }],
  } as const satisfies SpecObservation & { tracker: "github" }

  const steps = Layer.effect(
    LifecycleSteps,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const db = yield* DbService
      const backend = yield* AgentBackend
      const github = yield* GitHubService
      const linear = yield* LinearService
      return LifecycleSteps.of({
        createWorktree: (context) =>
          createWorktree(context, { tmpDir: root }).pipe(
            Effect.provideService(DbService, db),
            Effect.provide(BunServices.layer),
          ),
        validateSpec: (context, input) =>
          validateSpec(context, input).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(DbService, db),
            Effect.provideService(AgentBackend, backend),
            Effect.provideService(GitHubService, github),
            Effect.provideService(LinearService, linear),
            Effect.provide(BunServices.layer),
          ),
        installDependencies: no,
        implement: no,
        assessChanges: no,
        preCommit: no,
        review: no,
        commit: no,
        createPr: no,
        watchPrStatusChecks: no,
        resolvePrMergeConflict: no,
        investigatePrStatusChecks: no,
        markPrReadyForReview: no,
        decidePrMerge: no,
        mergePr: no,
        closeIssue: no,
        localCleanup: no,
        removeWorktree: no,
      })
    }),
  )
  const layers = (
    maxDuration === undefined
      ? WorkItemLifecycleLive
      : makeWorkItemLifecycleLive({
          maxDurations: {
            ...DEFAULT_LIFECYCLE_MAX_DURATIONS,
            validate_spec: Duration.fromInputUnsafe(maxDuration),
          },
        })
  ).pipe(
    Layer.provideMerge(stubActiveAgentBackendLayer()),
    Layer.provideMerge(steps),
    Layer.provideMerge(
      stubGitHubServiceLayer({
        observeSpecs: () => Effect.succeed([observed]),
        readSpecBaseline: () =>
          Effect.succeed({
            kind: "baseline",
            baseline: { title: "Spec", body: "FULL SPEC BODY", url: specUrl },
          }),
        ensureIssueComment: () => Effect.void,
        publishSpecFollowUps: (_repository, publication) =>
          Effect.sync(() => {
            publications.push(publication)
            return publication.children.map(({ requirementId, gapId }) => ({
              requirementId,
              gapId,
              url: `${specUrl}/${gapId}`,
            }))
          }),
      }),
    ),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(Layer.succeed(LinearService, defaultLinearServiceShape)),
    Layer.provideMerge(
      Layer.succeed(AgentBackend, {
        startTurn: answer,
        continueTurn: answer,
        inspect: no,
      }),
    ),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(makeFileDatabaseTest(join(root, "db.sqlite"))),
  )

  try {
    const origin = join(root, "origin")
    const localPath = join(root, "repository")
    await mkdir(origin)
    git(origin, "init", "-b", "main")
    git(origin, "commit", "--no-verify", "--allow-empty", "-m", "initial")
    git(root, "clone", origin, localPath)
    return await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const lifecycle = yield* WorkItemLifecycle
        yield* db.updateConfig({
          ...(yield* db.getConfig),
          defaultModel: "opencode/test",
          reviewModel: "opencode/test",
        })
        const added = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath,
          isBare: false,
        })
        const repository = yield* db.unpauseRepository(added.id)
        yield* lifecycle.considerSpecValidation(repository, observed)
        const [created] = yield* lifecycle.listWorkItemsForRepository(
          repository.id,
        )
        if (!created) throw new Error("Expected a validation Work Item")
        const runQueued = Effect.gen(function* () {
          const item = yield* lifecycle.getWorkItem(created.id)
          const queued = item.stepRuns.find(({ status }) => status === "queued")
          if (!queued) throw new Error("Expected a queued Step Run")
          yield* lifecycle.runStep(queued.id)
          return yield* lifecycle.getWorkItem(created.id)
        })
        yield* runQueued
        let item = yield* runQueued
        const failures: string[] = []
        for (;;) {
          const last = item.stepRuns.at(-1)
          if (last?.status !== "failed") break
          failures.push(last.reasonMessage ?? "")
          if (turns.length >= replies.length) break
          yield* lifecycle.retry(created.id)
          item = yield* runQueued
        }
        const sql = yield* SqlClient.SqlClient
        const [row] = yield* sql.unsafe<{ findings: string | null }>(
          "SELECT spec_validation_findings AS findings FROM work_item WHERE id = ?",
          [created.id],
        )
        const diagnostics = JSON.stringify(
          yield* sql.unsafe(
            "SELECT reason_message, reason_detail FROM step_run WHERE status = 'failed'",
          ),
        )
        return {
          item,
          failures,
          diagnostics,
          saved: row?.findings ?? null,
          turns,
          publications,
        }
      }).pipe(Effect.provide(layers)),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const savedStatuses = (saved: string | null) =>
  JSON.parse(saved ?? "[]").map(({ status }: { status: string }) => status)

const expectCorrectionTurn = (turn: Omit<Turn, "sessionId"> | undefined) => {
  expect(turn).toMatchObject({ sessionId, replyToPromptOnly: "verbatim" })
  expect(turn?.prompt).toContain("Do not use tools, rerun experiments")
  expect(turn?.prompt).toContain(marker)
  expect(turn?.prompt).not.toContain("FULL SPEC BODY")
  expect(turn?.prompt).not.toContain(secret)
}

describe("Spec Validation report correction", () => {
  it("recovers all findings after extra closing delimiters", async () => {
    const result = await runValidation([extraDelimiters, valid(findings)])
    expect(result.failures).toEqual([])
    expect(result.turns).toHaveLength(2)
    expectCorrectionTurn(result.turns[1])
    const json = extraDelimiters.slice(marker.length + 1)
    const column = json.indexOf(']},{"requirementId":"requirement-13"') + 2
    expect(result.turns[1]?.prompt).toContain(
      `Invalid JSON at line 1, column ${column}: the outermost value is already closed`,
    )
    expect(savedStatuses(result.saved)).toEqual(
      findings.map(({ status }) => status),
    )
    expect(result.publications).toHaveLength(1)
    expect(result.publications[0]?.children.map(({ gapId }) => gapId)).toEqual([
      "gap-11",
      "gap-12",
    ])
  })

  it("requires no extra turn for a valid first reply", async () => {
    const result = await runValidation([valid(findings)])
    expect(result.failures).toEqual([])
    expect(result.turns).toHaveLength(1)
    expect(result.publications).toHaveLength(1)
  })

  it.each([
    ["missing framing", JSON.stringify(findings), "No line contained only"],
    [
      "an invalid shape",
      valid([{ ...met(1), status: secret }, ...findings.slice(1)]),
      '"met" | "unmet" | "unverified" at [0]["status"]',
    ],
    ["an empty payload", framed(""), "No JSON follows the marker."],
  ])("recovers from %s", async (_, first, problem) => {
    const result = await runValidation([first, valid(findings)])
    expect(result.failures).toEqual([])
    expect(result.turns).toHaveLength(2)
    expectCorrectionTurn(result.turns[1])
    expect(result.turns[1]?.prompt).toContain(problem)
    expect(savedStatuses(result.saved)).toHaveLength(13)
  })

  it("keeps a decision request through the correction", async () => {
    const result = await runValidation([`${valid(decision)}]`, valid(decision)])
    expect(result.turns).toHaveLength(2)
    expect(result.item.state).toBe("needs_human")
    const reason = result.item.stepRuns.at(-1)?.reasonMessage
    expect(reason).toContain(decision.question)
    expect(reason).toContain(decision.evidence[0])
    expect(savedStatuses(result.saved)).toEqual(["met", "unverified"])
  })

  it("stops after one correction, and tells an explicit Retry what went wrong", async () => {
    const invalidShape = valid([{ ...met(1), environment: secret }])
    const result = await runValidation([
      extraDelimiters,
      invalidShape,
      valid(findings),
    ])
    expect(result.turns).toHaveLength(3)
    expect(result.failures).toHaveLength(1)
    const [failure = ""] = result.failures
    expect(failure).toContain("one correction turn did not fix it")
    expect(failure).toContain(
      'Correction: Invalid report shape: Expected "local"',
    )
    expect(failure).toContain("First reply: Invalid JSON at line 1")
    expect(result.diagnostics).not.toContain(secret)
    expect(result.turns[1]?.prompt).not.toContain("FULL SPEC BODY")
    expect(result.turns[2]?.prompt).toContain("FULL SPEC BODY")
    expect(result.turns[2]?.prompt).toContain(failure)
    expect(result.publications).toHaveLength(1)
  })

  it.each([
    [
      "still unreadable",
      extraDelimiters,
      extraDelimiters,
      "Correction: Invalid JSON",
    ],
    [
      "missing a requirement",
      extraDelimiters,
      valid(findings.slice(0, 12)),
      "left out 1 of the 13 requirements",
    ],
    [
      "missing the decision request",
      `${valid(decision)}]`,
      valid(decision.findings),
      "left out the decision request",
    ],
  ])(
    "publishes nothing when the correction is %s",
    async (_, first, second, problem) => {
      const result = await runValidation([first, second])
      expect(result.turns).toHaveLength(2)
      expect(result.failures).toHaveLength(1)
      expect(result.failures[0]).toContain(problem)
      expect(result.publications).toEqual([])
      expect(result.saved).toBeNull()
      expect(result.diagnostics).not.toContain(secret)
    },
  )

  it("remembers the formatting failure when the correction turn cannot run", async () => {
    const result = await runValidation([
      extraDelimiters,
      new AgentBackendExitError({
        exitCode: 1,
        cwd: "/tmp",
        message: "Log in to the provider first.",
        operatorActionable: true,
      }),
      valid(findings),
    ])
    expect(result.failures).toHaveLength(1)
    expect(result.turns[2]?.prompt).toContain(
      "The correction turn itself failed. First reply: Invalid JSON at line 1",
    )
  })
})

describe("Spec Validation correction limits", () => {
  it("reports a correction that runs out of time, and tells Retry why", async () => {
    const result = await runValidation(
      [extraDelimiters, "hang", valid(findings)],
      "4 seconds",
    )
    expect(result.failures).toHaveLength(1)
    const [failure = ""] = result.failures
    expect(failure).toContain("did not finish within the step's time limit")
    expect(failure).toContain("First reply: Invalid JSON at line 1")
    expect(result.turns).toHaveLength(3)
    expect(result.turns[2]?.prompt).toContain(failure)
  })

  it.each([
    ["requirement", findings, findings.slice(1), "left out 1 of the 14"],
    [
      "decision request",
      decision,
      decision.findings,
      "left out the decision request",
    ],
  ])(
    "notices a lost %s when the evidence quotes the marker",
    async (_, original, corrected, problem) => {
      const quoting = {
        ...met(99),
        evidence: [
          {
            kind: "delivery",
            environment: "local",
            detail: `Saw ${marker} ok`,
          },
        ],
      }
      const first = Array.isArray(original)
        ? [...original, quoting]
        : { ...original, findings: [...original.findings, quoting] }
      const result = await runValidation([
        `${valid(first)}]`,
        valid([...corrected, quoting]),
      ])
      expect(result.failures[0]).toContain(problem)
      expect(result.saved).toBeNull()
      expect(result.publications).toEqual([])
    },
  )

  it.each([
    ["requirement", findings, [met(1)], "", "left out 12 of the 13"],
    [
      "decision request",
      decision,
      decision.findings,
      "\nThat is the report.",
      "left out the decision request",
    ],
  ])(
    "notices a lost %s when the marker follows the report",
    async (_, original, corrected, ending, problem) => {
      const result = await runValidation([
        `${JSON.stringify(original)}\n${marker}${ending}`,
        valid(corrected),
      ])
      expect(result.failures[0]).toContain(problem)
      expect(result.saved).toBeNull()
      expect(result.publications).toEqual([])
    },
  )
})

describe("locateJsonError", () => {
  it.each([
    ["[1]}", 1, 4],
    ["[1,\n 2", 2, 3],
    ["[1,]", 1, 4],
    ["[1 2]", 1, 4],
    ['{"a" 1}', 1, 6],
    ["{a:1}", 1, 2],
    ['{"a":1,}', 1, 8],
    ['["a\nb"]', 1, 4],
    [String.raw`["\x"]`, 1, 3],
    ['["a', 1, 4],
    ["[01]", 1, 3],
    ["[oops]", 1, 2],
    ["", 1, 1],
  ])("locates the error in %j", (text, line, column) => {
    expect(() => JSON.parse(text)).toThrow()
    expect(locateJsonError(text)).toMatchObject({ line, column })
  })

  it("accepts valid JSON", () => {
    for (const text of [
      JSON.stringify(findings, null, 2),
      String.raw` {"a":[],"b":{},"c":[-1.5e+3,true,null,"\u00e9\n"]} `,
      "0",
    ]) {
      expect(() => JSON.parse(text)).not.toThrow()
      expect(locateJsonError(text)).toBeUndefined()
    }
  })
})
