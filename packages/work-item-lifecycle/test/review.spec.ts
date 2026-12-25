import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Deferred, Duration, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import {
  AgentBackend,
  AgentBackendExitError,
  AgentBackendSessionIdMissingError,
  AgentBackendStartupTimeoutError,
  AgentBackendTimeoutError,
  retrySilentKnownSessionStartup,
} from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import type { LifecycleStepContext } from "../src/index.js"
import {
  CurrentStepRun,
  LOCAL_WORK,
  MAX_REVIEW_FIX_ROUNDS,
  PreCommitOpenCodeError,
  REVIEW_APPLYING_FINDINGS_MESSAGE,
  REVIEW_ASSESSING_RERUN_MESSAGE,
  REVIEW_FIX_LIMIT_REASON,
  REVIEW_HIGH_UNCHANGED_REASON,
  REVIEW_PRE_COMMIT_MESSAGE,
  REVIEW_UNPARSEABLE_APPLY_REASON,
  REVIEW_UNRESOLVED_HIGH_REASON,
  ReviewInvalidWorktreeContextError,
  ReviewOpenCodeError,
  ReviewResultError,
  ReviewSessionContextMissingError,
  ReviewWorktreeContextMissingError,
  STEP_RUN_REASON,
  SharedCapacityGate,
  buildDesignCheckPrompt,
  buildRerunAssessmentPrompt,
  buildReviewingPrompt,
  formatAcceptedReviewSummary,
  formatDeferredReviewSummary,
  formatReviewNoProgressTimeoutMessage,
  limitAgentTurns,
  makeCapacityGate,
  makeWorkItemId,
  parseApplyReviewResult,
  parseDesignCheckResult,
  parseRerunAssessmentResult,
  parseReviewResult,
  review,
  reviewWaitingMessage,
} from "../src/index.js"
import { scopeHandoffPath } from "../src/lib/scope-handoff.js"
import { describe, expect, it } from "bun:test"

const PlatformLayer = BunServices.layer

const baseContext = (
  worktreePath: string | null,
  overrides: Partial<LifecycleStepContext> = {},
): LifecycleStepContext => ({
  workItemId: makeWorkItemId(),
  repositoryId: "repo-test",
  issueNumber: 91,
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
  sessionId: "ses_implement_session",
  ...overrides,
})

const stubOpencode = (impl: {
  readonly startTurn?: (input: {
    readonly prompt: string
    readonly cwd: string
    readonly model: string
    readonly thinkingLevel: string
    readonly timeout?: Duration.Input
  }) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
  readonly continueTurn?: (input: {
    readonly sessionId: string
    readonly promptFromHistory?: (history: readonly string[]) => string
    readonly prompt: string
    readonly cwd: string
    readonly model: string
    readonly thinkingLevel: string
    readonly timeout?: Duration.Input
    readonly command?: string
  }) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
}) =>
  Layer.succeed(
    AgentBackend,
    AgentBackend.of({
      startTurn: (input) =>
        impl.startTurn?.(input) ??
        Effect.succeed({
          sessionId: "ses_start_should_not_run",
          assistantText: "",
        }),
      continueTurn: (input) =>
        impl.continueTurn?.(input) ??
        Effect.succeed({
          sessionId: "ses_review_default",
          assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
        }),
      inspect: () =>
        Effect.succeed({
          backend: { id: "opencode" as const, label: "OpenCode" },
          models: [],
        }),
    }),
  )

const stubOpencodeWithStartupRetry = (impl: {
  readonly continueTurn: (input: {
    readonly sessionId: string
    readonly prompt: string
    readonly cwd: string
    readonly model: string
    readonly thinkingLevel: string
    readonly timeout?: Duration.Input
    readonly command?: string
  }) => Effect.Effect<
    { sessionId: string; assistantText: string },
    AgentBackendStartupTimeoutError
  >
}) =>
  Layer.succeed(
    AgentBackend,
    AgentBackend.of({
      startTurn: () =>
        Effect.succeed({
          sessionId: "ses_start_should_not_run",
          assistantText: "",
        }),
      continueTurn: (input) =>
        retrySilentKnownSessionStartup(() => impl.continueTurn(input), {
          sessionId: input.sessionId,
          model: input.model,
          observerLabel: "OpenCode",
        }),
      inspect: () =>
        Effect.succeed({
          backend: { id: "opencode" as const, label: "OpenCode" },
          models: [],
        }),
    }),
  )

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | AgentBackend
    | Layer.Layer.Success<typeof PlatformLayer>
    | Layer.Layer.Success<typeof DbServiceLive>
    | Layer.Layer.Success<typeof DatabaseTest>
  >,
  opencodeLayer: Layer.Layer<AgentBackend, never, never> = stubOpencode({}),
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(opencodeLayer),
      Effect.provide(DbServiceLive),
      Effect.provide(DatabaseTest),
      Effect.provide(PlatformLayer),
    ),
  )

const withTemp = async (assert: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-review-"))
  try {
    await assert(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const initGitRepo = async (root: string) => {
  const runGit = async (...args: string[]) => {
    const proc = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      stdout: "ignore",
      stderr: "pipe",
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text()
      throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
    }
  }
  await runGit("init")
  await runGit("config", "user.email", "test@example.com")
  await runGit("config", "user.name", "Test")
  await runGit("commit", "--no-verify", "--allow-empty", "-m", "init")
}

const withTempGit = async (assert: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-review-git-"))
  try {
    await initGitRepo(root)
    await assert(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const writeHook = async (root: string, body: string) => {
  await mkdir(join(root, ".git", "hooks"), { recursive: true })
  await writeFile(join(root, ".git", "hooks", "pre-commit"), body, {
    mode: 0o755,
  })
}

describe("formatReviewNoProgressTimeoutMessage", () => {
  it("names a 60-minute interval when no checkpoint has completed", () => {
    expect(
      formatReviewNoProgressTimeoutMessage({
        interval: Duration.minutes(60),
        checkpointKind: null,
        checkpointAt: null,
      }),
    ).toBe(
      "Review made no completed-checkpoint progress for 60 minutes (no checkpoint has completed)",
    )
  })

  it("identifies the last reviewing checkpoint", () => {
    expect(
      formatReviewNoProgressTimeoutMessage({
        interval: Duration.minutes(60),
        checkpointKind: "reviewing",
        checkpointAt: Date.parse("2026-09-11T11:21:00.000Z"),
      }),
    ).toBe(
      "Review made no completed-checkpoint progress for 60 minutes (last checkpoint: reviewing at 2026-09-11T11:21:00.000Z)",
    )
  })

  it("identifies a verified apply checkpoint", () => {
    expect(
      formatReviewNoProgressTimeoutMessage({
        interval: Duration.millis(80),
        checkpointKind: "verified_apply",
        checkpointAt: Date.parse("2026-09-11T12:40:00.000Z"),
      }),
    ).toBe(
      "Review made no completed-checkpoint progress for 80 milliseconds (last checkpoint: verified apply at 2026-09-11T12:40:00.000Z)",
    )
  })
})

describe("parseReviewResult", () => {
  it("parses clean and severity-tagged has-findings lines", () => {
    expect(parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_CLEAN")).toEqual({
      _tag: "clean",
    })
    expect(
      parseReviewResult(
        "Looks good overall.\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
      ),
    ).toEqual({ _tag: "has_findings", severity: "low" })
    expect(
      parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"),
    ).toEqual({ _tag: "has_findings", severity: "medium" })
    expect(
      parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"),
    ).toEqual({ _tag: "has_findings", severity: "high" })
  })

  it("accepts a severity wrapped in one pair of placeholder brackets", () => {
    expect(
      parseReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <medium>",
      ),
    ).toEqual({ _tag: "has_findings", severity: "medium" })
    expect(
      parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low>"),
    ).toEqual({ _tag: "has_findings", severity: "low" })
    expect(
      parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <high>"),
    ).toEqual({ _tag: "has_findings", severity: "high" })
  })

  it("accepts the last valid marker amid duplicates or trailing prose", () => {
    expect(
      parseReviewResult(
        [
          "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
          "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
        ].join("\n"),
      ),
    ).toEqual({ _tag: "has_findings", severity: "low" })
    expect(
      parseReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_CLEAN\nAdditional output",
      ),
    ).toEqual({ _tag: "clean" })
  })

  it("rejects missing, unsevered, or unknown markers", () => {
    expect(parseReviewResult("no result line")).toBeNull()
    expect(
      parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS"),
    ).toBeNull()
    expect(
      parseReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: critical",
      ),
    ).toBeNull()
    expect(
      parseReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
      ),
    ).toBeNull()
    expect(parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_FIXED")).toBeNull()
    expect(parseReviewResult("`READY_FOR_AGENT_RESULT: PASS`")).toBeNull()
    expect(parseReviewResult("READY_FOR_AGENT_RESULT: PASS")).toBeNull()
  })

  it("accepts a known reviewing marker wrapped in inline code", () => {
    expect(parseReviewResult("`READY_FOR_AGENT_RESULT: REVIEW_CLEAN`")).toEqual(
      { _tag: "clean" },
    )
    expect(
      parseReviewResult("`READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high`"),
    ).toEqual({ _tag: "has_findings", severity: "high" })
  })
})

describe("parseApplyReviewResult", () => {
  it("parses fixed, fixed-and-deferred, deferred, cleared, and unresolved-high lines", () => {
    expect(
      parseApplyReviewResult("READY_FOR_AGENT_RESULT: REVIEW_FIXED"),
    ).toEqual({ _tag: "fixed" })
    expect(
      parseApplyReviewResult(
        "Fixed main bug.\nREADY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: low: style nits remain",
      ),
    ).toEqual({
      _tag: "fixed_and_deferred",
      severity: "low",
      reason: "style nits remain",
    })
    expect(
      parseApplyReviewResult(
        "Left style notes.\nREADY_FOR_AGENT_RESULT: REVIEW_DEFERRED: medium: naming only",
      ),
    ).toEqual({
      _tag: "deferred",
      severity: "medium",
      reason: "naming only",
    })
    expect(
      parseApplyReviewResult(
        "Nothing actionable.\nREADY_FOR_AGENT_RESULT: REVIEW_CLEARED: false positive",
      ),
    ).toEqual({ _tag: "cleared", reason: "false positive" })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_UNRESOLVED_HIGH: auth bypass still open",
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: "auth bypass still open",
    })
  })

  it("normalizes recognized high-severity deferral shapes to unresolved high", () => {
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: high: cannot defer high",
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: "cannot defer high",
    })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: high: auth bypass remains",
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: "auth bypass remains",
    })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: <high>: injection risk remains",
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: "injection risk remains",
    })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: <high>: <auth bypass remains>",
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: "auth bypass remains",
    })
  })

  it("accepts enum and reason arguments wrapped in one pair of placeholder brackets", () => {
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: <medium>: naming only",
      ),
    ).toEqual({
      _tag: "deferred",
      severity: "medium",
      reason: "naming only",
    })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: <low>: <style nits remain>",
      ),
    ).toEqual({
      _tag: "fixed_and_deferred",
      severity: "low",
      reason: "style nits remain",
    })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: <false positive>",
      ),
    ).toEqual({ _tag: "cleared", reason: "false positive" })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: <low|medium>: leftover nits",
      ),
    ).toBeNull()
  })

  it("accepts the last valid marker amid duplicates or trailing prose", () => {
    expect(
      parseApplyReviewResult(
        [
          "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
          "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: x",
        ].join("\n"),
      ),
    ).toEqual({ _tag: "cleared", reason: "x" })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED\ntrailing prose",
      ),
    ).toEqual({ _tag: "fixed" })
    expect(
      parseApplyReviewResult(
        [
          "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
          "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: high: leftover",
        ].join("\n"),
      ),
    ).toEqual({ _tag: "unresolved_high", reason: "leftover" })
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: high: leftover\ntrailing prose",
      ),
    ).toEqual({ _tag: "unresolved_high", reason: "leftover" })
  })

  it("rejects missing, blank, invalid-severity, or reviewing-only markers", () => {
    expect(parseApplyReviewResult("no result line")).toBeNull()
    expect(
      parseApplyReviewResult("READY_FOR_AGENT_RESULT: REVIEW_DEFERRED:"),
    ).toBeNull()
    expect(
      parseApplyReviewResult("READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low:"),
    ).toBeNull()
    expect(
      parseApplyReviewResult("READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: high:"),
    ).toBeNull()
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: high:",
      ),
    ).toBeNull()
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: critical: leftover nits",
      ),
    ).toBeNull()
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: critical: leftover nits",
      ),
    ).toBeNull()
    expect(
      parseApplyReviewResult("READY_FOR_AGENT_RESULT: REVIEW_CLEAN"),
    ).toBeNull()
    expect(
      parseApplyReviewResult(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
      ),
    ).toBeNull()
    expect(parseApplyReviewResult("`READY_FOR_AGENT_RESULT: PASS`")).toBeNull()
    expect(parseApplyReviewResult("READY_FOR_AGENT_RESULT: PASS")).toBeNull()
  })

  it("accepts a known apply marker wrapped in inline code", () => {
    expect(
      parseApplyReviewResult("`READY_FOR_AGENT_RESULT: REVIEW_FIXED`"),
    ).toEqual({ _tag: "fixed" })
  })

  it("bounds deferred and cleared reasons", () => {
    const long = "x".repeat(600)
    expect(
      parseApplyReviewResult(
        `READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low: ${long}`,
      ),
    ).toEqual({
      _tag: "deferred",
      severity: "low",
      reason: long.slice(0, 500),
    })
    expect(
      parseApplyReviewResult(
        `READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: high: ${long}`,
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: long.slice(0, 500),
    })
    expect(
      parseApplyReviewResult(
        `READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: high: ${long}`,
      ),
    ).toEqual({
      _tag: "unresolved_high",
      reason: long.slice(0, 500),
    })
    expect(
      parseApplyReviewResult(`READY_FOR_AGENT_RESULT: REVIEW_CLEARED: ${long}`),
    ).toEqual({ _tag: "cleared", reason: long.slice(0, 500) })
  })
})

describe("formatDeferredReviewSummary", () => {
  it("joins severity and reason for Step Run persistence", () => {
    expect(formatDeferredReviewSummary("low", "style nits")).toBe(
      "low: style nits",
    )
  })
})

describe("formatAcceptedReviewSummary", () => {
  it("persists acceptance rationale and optional deferred remainder", () => {
    expect(formatAcceptedReviewSummary("localized rename only", null)).toBe(
      "localized rename only",
    )
    expect(
      formatAcceptedReviewSummary("localized rename only", {
        severity: "low",
        reason: "style nits remain",
      }),
    ).toBe("localized rename only (deferred low: style nits remain)")
  })
})

describe("parseRerunAssessmentResult", () => {
  it("parses accepted-without-rerun and rerun-required lines", () => {
    expect(
      parseRerunAssessmentResult(
        "Looks narrow.\nREADY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: direct rename only",
      ),
    ).toEqual({
      _tag: "accepted",
      reason: "direct rename only",
    })
    expect(
      parseRerunAssessmentResult(
        "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: expanded into parser behavior",
      ),
    ).toEqual({
      _tag: "rerun_required",
      reason: "expanded into parser behavior",
    })
  })

  it("accepts assessment reasons wrapped in one pair of placeholder brackets", () => {
    expect(
      parseRerunAssessmentResult(
        "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: <expanded into parser behavior>",
      ),
    ).toEqual({
      _tag: "rerun_required",
      reason: "expanded into parser behavior",
    })
  })

  it("accepts the last valid marker amid duplicates or trailing prose", () => {
    expect(
      parseRerunAssessmentResult(
        [
          "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: a",
          "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: b",
        ].join("\n"),
      ),
    ).toEqual({ _tag: "rerun_required", reason: "b" })
    expect(
      parseRerunAssessmentResult(
        "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: ok\ntrailing",
      ),
    ).toEqual({ _tag: "accepted", reason: "ok" })
  })

  it("rejects missing, blank, or foreign markers", () => {
    expect(parseRerunAssessmentResult("no result line")).toBeNull()
    expect(
      parseRerunAssessmentResult(
        "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED:",
      ),
    ).toBeNull()
    expect(
      parseRerunAssessmentResult("READY_FOR_AGENT_RESULT: REVIEW_FIXED"),
    ).toBeNull()
    expect(
      parseRerunAssessmentResult("READY_FOR_AGENT_RESULT: REVIEW_CLEAN"),
    ).toBeNull()
  })

  it("bounds assessment reasons", () => {
    const long = "x".repeat(600)
    expect(
      parseRerunAssessmentResult(
        `READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: ${long}`,
      ),
    ).toEqual({ _tag: "rerun_required", reason: long.slice(0, 500) })
  })
})

const isReviewingTurn = (input: { readonly prompt: string }): boolean =>
  input.prompt.startsWith(buildReviewingPrompt())

const isDesignCheckTurn = (input: { readonly prompt: string }): boolean =>
  input.prompt.startsWith(buildDesignCheckPrompt())

const DESIGN_CONTINUE =
  "READY_FOR_AGENT_RESULT: REVIEW_DESIGN_CONTINUE: unrelated defects"

const isAssessmentTurn = (input: { readonly prompt: string }): boolean =>
  input.prompt === buildRerunAssessmentPrompt() ||
  input.prompt.includes("REVIEW_RERUN_NOT_REQUIRED")

describe("buildReviewingPrompt", () => {
  it("forbids edits, defines the severity rubric, and requires the result contract", () => {
    const prompt = buildReviewingPrompt()
    expect(prompt).toContain("Review uncommitted worktree changes.")
    expect(prompt).toContain(
      "Do not edit product files, commit, push, open pull requests, or apply findings in this turn.",
    )
    expect(prompt).toContain(
      "Do not run builds, tests, type checks, linters or other project checks",
    )
    expect(prompt).toContain("Every delegate has the same limits")
    expect(prompt).toContain("low = no plausible runtime or contract impact")
    expect(prompt).toContain("medium = bounded behavior or correctness impact")
    expect(prompt).toContain(
      "high = security, data-loss, major-contract, or broad/systemic impact",
    )
    expect(prompt).toContain("READY_FOR_AGENT_RESULT: REVIEW_CLEAN")
    expect(prompt).toContain(
      "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
    )
    expect(prompt.startsWith('"')).toBe(false)
    expect(prompt.endsWith('"')).toBe(false)
    expect(prompt.startsWith("/review")).toBe(false)
  })
})

describe("parseDesignCheckResult", () => {
  it("accepts only a reasoned continue marker", () => {
    expect(parseDesignCheckResult(`Assessed.\n${DESIGN_CONTINUE}`)).toEqual({
      _tag: "continue",
      reason: "unrelated defects",
    })
    for (const output of [
      "",
      "READY_FOR_AGENT_RESULT: REVIEW_DESIGN_CONTINUE",
      "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
      "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: accepted",
    ])
      expect(parseDesignCheckResult(output)).toBeNull()
  })
})

/** Scripted Review whose repairs always change the worktree. */
const scriptedReview = (
  root: string,
  script: {
    readonly severity?: (reviewPass: number) => string
    readonly designCheck?: (prompt: string) => string
    readonly repair?: (repairPass: number) => string
  },
) => {
  const turns: string[] = []
  const count = (role: string) => turns.filter((turn) => turn === role).length
  const backend = stubOpencode({
    continueTurn: (input) =>
      Effect.promise(async () => {
        const reply = (assistantText: string) => ({
          sessionId: input.sessionId,
          assistantText,
        })
        if (isDesignCheckTurn(input)) {
          turns.push("design")
          expect(input.model).toBe("opencode/reviewer")
          return reply(script.designCheck?.(input.prompt) ?? DESIGN_CONTINUE)
        }
        if (isReviewingTurn(input)) {
          turns.push("review")
          const pass = count("review")
          const severity = script.severity?.(pass) ?? "medium"
          return reply(
            severity === "clean"
              ? "READY_FOR_AGENT_RESULT: REVIEW_CLEAN"
              : `Finding ${pass}: stale count after credential change ${pass}.\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: ${severity}`,
          )
        }
        if (isAssessmentTurn(input)) {
          turns.push("assessment")
          return reply("READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: unsure")
        }
        turns.push("repair")
        const pass = count("repair")
        await writeFile(join(root, `repair-${pass}.txt`), `${turns.length}\n`)
        return reply(
          script.repair?.(pass) ??
            `Repair ${pass}: track another credential signal.\nREADY_FOR_AGENT_RESULT: REVIEW_FIXED`,
        )
      }),
  })
  return { backend, turns, count }
}

describe("review design check", () => {
  const setup = async (root: string) => {
    await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
    return baseContext(root, {
      issueTitle: "BER-133: Serve Repos PR counts without blocking",
      reviewModel: "opencode/reviewer",
    })
  }
  const request =
    "Every finding comes from caching counts per credential. Simplest alternative: a short expiry, relaxing immediate invalidation. Adopt it, accept the findings as limitations, or continue repairing? I recommend the expiry."

  it("replays BER-133 to a design decision after three rounds, then honours a choice to continue", () =>
    withTempGit(async (root) => {
      const context = await setup(root)
      const { backend, turns, count } = scriptedReview(root, {
        severity: (pass) => (pass <= 8 ? "medium" : "clean"),
        designCheck: (prompt) => {
          if (prompt.includes("Operator chose to continue repairing"))
            return DESIGN_CONTINUE
          expect(prompt).toContain(
            "<issue_title>BER-133: Serve Repos PR counts without blocking</issue_title>",
          )
          expect(prompt).toContain(
            "Current size of the change: 3 files changed, 3 insertions(+)",
          )
          for (const pass of [1, 2, 3, 4])
            expect(prompt).toContain(
              `Finding ${pass}: stale count after credential change ${pass}.`,
            )
          for (const pass of [1, 2, 3])
            expect(prompt).toContain(
              `Repair ${pass}: track another credential signal.`,
            )
          return `${request}\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED`
        },
      })
      expect(await run(review(context), backend)).toEqual({
        _tag: "decision_needed",
        request,
      })
      const threeRounds = ["review", "repair"]
      expect(turns).toEqual([
        ...threeRounds,
        ...threeRounds,
        ...threeRounds,
        "review",
        "design",
      ])

      await writeFile(
        scopeHandoffPath(root),
        "Operator chose to continue repairing the per-credential cache.",
      )
      expect(await run(review(context), backend)).toEqual({ _tag: "clean" })
      expect(count("design")).toBe(2)
      expect(count("repair")).toBe(7)
    }))

  it("reviews while local capacity is full, then waits for it to apply findings", () =>
    withTempGit(async (root) => {
      const context = await setup(root)
      const { backend, turns } = scriptedReview(root, {
        severity: (pass) => (pass === 1 ? "medium" : "clean"),
      })
      const stepRunId = "srun-01JREVIEWCAPACITY000000001"
      const { repositoryId, workItemId } = context
      await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const db = yield* DbService
          yield* db.updateConfig({
            selectedAgentBackend: "opencode",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 7,
            maxConcurrentWorkItems: 1,
          })
          yield* sql.unsafe(
            `INSERT INTO repository (
               id, forge, forge_host, project_path, local_path, is_bare, paused,
               issues_reconciled_at, created_at, updated_at
             ) VALUES (?, 'github', 'github.com', 'o/r', '/tmp/capacity', 1, 0, NULL, 0, 0)`,
            [repositoryId],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 91, 'review', 0, ?, 'ses_implement_session', NULL, NULL, 0, 0)`,
            [workItemId, repositoryId, root],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'review', 'running', NULL, 0, 0, NULL, NULL, NULL, 0, 0)`,
            [stepRunId, workItemId],
          )
          const gate = yield* makeCapacityGate(db, sql)
          const limited = limitAgentTurns(yield* AgentBackend, gate)
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holding = yield* gate
            .withCapacity(
              LOCAL_WORK,
              Deferred.succeed(held, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(Effect.forkChild)
          yield* Deferred.await(held)

          const reviewing = yield* review(context).pipe(
            Effect.provideService(CurrentStepRun, { stepRunId, repositoryId }),
            Effect.provideService(SharedCapacityGate, gate),
            Effect.provideService(AgentBackend, limited),
            Effect.forkChild,
          )
          const waiting = yield* Effect.gen(function* () {
            for (;;) {
              const [row] = yield* sql.unsafe<{
                reason_code: string | null
                reason_detail: string | null
              }>(
                "SELECT reason_code, reason_detail FROM step_run WHERE id = ?",
                [stepRunId],
              )
              if (row?.reason_code === STEP_RUN_REASON.waitingForLocalCapacity)
                return row
              // Real time: the Review runs real Git processes meanwhile.
              yield* Effect.sleep("10 millis")
            }
          }).pipe(Effect.timeout("5 seconds"))
          expect(turns).toEqual(["review"])
          expect(reviewWaitingMessage(waiting.reason_detail)).toBe(
            "Waiting to apply findings",
          )

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(holding)
          expect(yield* Fiber.join(reviewing)).toEqual({ _tag: "clean" })
          expect(turns).toEqual(["review", "repair", "review"])
        }).pipe(Effect.scoped),
        backend,
      )
    }))

  it("names the activity each turn of a Review would wait for", () =>
    withTempGit(async (root) => {
      const context = await setup(root)
      // Fails once, then passes.
      await writeHook(
        root,
        "#!/bin/sh\ntest -e .git/tried || { touch .git/tried; exit 1; }\n",
      )
      const stepRunId = "srun-01JREVIEWACTIVITY000000001"
      const { repositoryId, workItemId } = context
      const seen: string[] = []
      const replies = [
        "No marker.",
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
        "No marker.",
        "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
        "Fixed the hook failure.",
        "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: direct fix",
      ]
      await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `INSERT INTO repository (
               id, forge, forge_host, project_path, local_path, is_bare, paused,
               issues_reconciled_at, created_at, updated_at
             ) VALUES (?, 'github', 'github.com', 'o/r', '/tmp/activity', 1, 0, NULL, 0, 0)`,
            [repositoryId],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 91, 'review', 0, ?, 'ses_implement_session', NULL, NULL, 0, 0)`,
            [workItemId, repositoryId, root],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'review', 'running', NULL, 0, 0, NULL, NULL, NULL, 0, 0)`,
            [stepRunId, workItemId],
          )
          yield* review(context).pipe(
            Effect.provideService(CurrentStepRun, { stepRunId, repositoryId }),
            Effect.provide(
              stubOpencode({
                continueTurn: ({ sessionId }) =>
                  Effect.gen(function* () {
                    const [row] = yield* sql
                      .unsafe<{ reason_detail: string | null }>(
                        "SELECT reason_detail FROM step_run WHERE id = ?",
                        [stepRunId],
                      )
                      .pipe(Effect.orDie)
                    seen.push(reviewWaitingMessage(row?.reason_detail ?? null))
                    return { sessionId, assistantText: replies.shift() ?? "" }
                  }),
              }),
            ),
          )
        }),
      )
      expect(seen).toEqual([
        "Waiting to review",
        "Waiting to report the verdict",
        "Waiting to apply findings",
        "Waiting to report the repair outcome",
        "Waiting to fix pre-commit failures",
        "Waiting to assess rerun",
      ])
    }))

  it("records why unrelated findings continue, keeps six rounds, and resets on Retry", () =>
    withTempGit(async (root) => {
      const context = await setup(root)
      const { backend, count } = scriptedReview(root, {})
      const stepRunId = "srun-01JREVIEWDESIGN00000000001"
      const { repositoryId, workItemId } = context
      await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(
            `INSERT INTO repository (
               id, forge, forge_host, project_path, local_path, is_bare, paused,
               issues_reconciled_at, created_at, updated_at
             ) VALUES (?, 'github', 'github.com', 'o/r', '/tmp/design', 1, 0, NULL, 0, 0)`,
            [repositoryId],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 91, 'review', 0, ?, 'ses_implement_session', NULL, NULL, 0, 0)`,
            [workItemId, repositoryId, root],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'review', 'running', NULL, 0, 0, NULL, NULL, NULL, 0, 0)`,
            [stepRunId, workItemId],
          )
          const limit = { _tag: "needs_human", reason: REVIEW_FIX_LIMIT_REASON }
          expect(
            yield* review(context).pipe(
              Effect.provideService(CurrentStepRun, {
                stepRunId,
                repositoryId,
              }),
            ),
          ).toEqual(limit)
          expect(count("repair")).toBe(6)
          expect(count("design")).toBe(1)
          const rows = yield* sql.unsafe<{ reason_detail: string }>(
            "SELECT reason_detail FROM step_run WHERE id = ?",
            [stepRunId],
          )
          expect(JSON.parse(rows[0]?.reason_detail ?? "null")).toMatchObject({
            reviewDesignCheck: "unrelated defects",
          })

          expect(yield* review(context)).toEqual(limit)
          expect(count("repair")).toBe(12)
          expect(count("design")).toBe(2)
        }),
        backend,
      )
    }))

  it("waits for medium or high findings and never runs for low ones", () =>
    withTempGit(async (root) => {
      const context = await setup(root)
      const { backend, turns } = scriptedReview(root, {
        severity: (pass) =>
          pass <= 4 ? "low" : pass === 5 ? "medium" : "clean",
      })
      expect(await run(review(context), backend)).toEqual({ _tag: "clean" })
      expect(turns.slice(-5)).toEqual([
        "assessment",
        "review",
        "design",
        "repair",
        "review",
      ])
    }))

  it("cannot clear findings and keeps high-severity protection", () =>
    withTempGit(async (root) => {
      const context = await setup(root)
      const { backend, turns } = scriptedReview(root, {
        severity: () => "high",
        designCheck: () => "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
        repair: (pass) =>
          pass <= 3
            ? "READY_FOR_AGENT_RESULT: REVIEW_FIXED"
            : "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low: later",
      })
      expect(await run(review(context), backend)).toEqual({
        _tag: "needs_human",
        reason: REVIEW_HIGH_UNCHANGED_REASON,
      })
      expect(turns.slice(-3)).toEqual(["review", "design", "repair"])
    }))
})

describe("review", () => {
  it("replays BER-133 through compaction, a final scope decision and explicit acceptance", () =>
    withTempGit(async (root) => {
      const context = baseContext(root, { reviewModel: "opencode/reviewer" })
      const path = scopeHandoffPath(root)
      const original =
        "BER-133: Serve cached PR counts without blocking local actions. Keep credential changes isolated."
      const amended = `${original} Operator: Refresh counts on detectable credential changes.`
      const accepted = `${amended} Operator accepted undetectable replacements on Resume.`
      const reason =
        "Undetectable credential replacements require broader tracking."
      const request =
        "Replacements without a signal are invisible. Accept this limitation or expand tracking? I recommend acceptance."
      await mkdir(join(root, ".ready-for-agent"))
      await writeFile(path, original)
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      const history: string[] = []
      const sent: string[] = []
      const backend = stubOpencode({
        continueTurn: ({ prompt, promptFromHistory, sessionId, model }) =>
          Effect.promise(async () => {
            // Design-check behaviour has its own replay below.
            if (isDesignCheckTurn({ prompt }))
              return { sessionId, assistantText: DESIGN_CONTINUE }
            if (!promptFromHistory) throw new Error("Expected substantive turn")
            expect(promptFromHistory([])).toBe(prompt)
            expect(
              promptFromHistory([prompt.replace(context.workItemId, "other")]),
            ).toBe(prompt)
            expect(promptFromHistory([`Quoted:\n${prompt}`])).toBe(prompt)
            expect(promptFromHistory([`${prompt}\nOther task`])).toBe(prompt)
            expect(
              promptFromHistory([
                prompt.replace("Validate evidence and scope", "obsolete"),
              ]),
            ).toBe(prompt)
            const selected = promptFromHistory(history)
            history.push(selected)
            const turn = sent.push(selected)
            expect(
              selected.match(/READY_FOR_AGENT_RESULT: DECISION_NEEDED/g),
            ).toHaveLength(1)
            const full = [1, 2, 11, 12].includes(turn)
            expect(selected.includes("Validate evidence and scope")).toBe(full)
            expect(selected.includes("<scope_handoff>")).toBe(
              full || turn === 10 || turn === 14,
            )
            if (!full) {
              // At turn ten the backend selected a continuation just before
              // compaction. Only the submitted prompt and files remain usable.
              if (turn === 10) history.splice(0, 8)
              const fallback =
                /after compaction\), read them from "([^"]+)"/.exec(
                  selected,
                )?.[1]
              if (!fallback) throw new Error("Missing instruction fallback")
              const guidance = await readFile(fallback, "utf8")
              expect(guidance).toContain("Validate evidence and scope")
              expect(guidance).toContain(context.workItemId)
              expect(prompt.startsWith(guidance)).toBe(true)
              // Compare only the contract, excluding the latest verdict
              // quoted as context for the builder.
              const outcomes = (text: string) =>
                text
                  .split("READY_FOR_AGENT_RESULT: DECISION_NEEDED")[0]
                  ?.match(/\bREVIEW_[A-Z_]+\b/g)
              expect(outcomes(selected)).toEqual(outcomes(guidance))
              if (model !== context.reviewModel) {
                expect(guidance).toContain("do not silently defer them")
                expect(selected).toContain(
                  "Never defer unresolved high findings",
                )
              }
              expect(selected).toContain("complete reconciled handoff")
              expect(selected).toContain("commit, push or PR")
              expect(selected).toContain(
                model === context.reviewModel
                  ? "entire current product diff"
                  : "No full review",
              )
            }
            if (turn === 9) await writeFile(path, amended)
            if (turn === 10) {
              expect(selected).toContain(amended)
            }
            if (turn === 14) {
              expect(selected).toContain(accepted)
              return {
                sessionId,
                assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
              }
            }
            if (turn === 11 || turn === 13) {
              expect(selected).toContain(reason)
              expect(selected).toContain(
                "Investigate new or materially changed findings",
              )
              expect(selected).toContain("neither operator acceptance")
              expect(selected).toContain("ask for the scope decision now")
            }
            if (turn === 13)
              return {
                sessionId,
                assistantText: `${request}\nREADY_FOR_AGENT_RESULT: DECISION_NEEDED`,
              }
            if (model === context.reviewModel)
              return {
                sessionId,
                assistantText: `Defect ${turn}${turn >= 9 ? ` and ${reason}` : ""}\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium`,
              }
            await writeFile(
              join(root, "change.txt"),
              `Fixed defect ${turn - 1}\n`,
            )
            return {
              sessionId,
              assistantText:
                turn >= 10
                  ? `READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: medium: ${reason}`
                  : "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            }
          }),
      })
      expect(await run(review(context), backend)).toEqual({
        _tag: "decision_needed",
        request,
      })
      expect(sent).toHaveLength(13)
      expect(await readdir(join(root, ".ready-for-agent"))).toEqual([
        "scope.md",
      ])
      // Pre-change full prompts, normalized to /worktree, before and after the edit.
      const before = 5 * 3405 + 4 * 4594 + 2 * 3464 + 2 * 4653
      const after = sent.join("").replaceAll(root, "/worktree").length
      expect(after).toBeLessThan(before)
      console.log({ before, after })
      await writeFile(path, accepted)
      expect(await run(review(context), backend)).toEqual({ _tag: "clean" })
      expect(sent).toHaveLength(14)
    }))

  it("persists operator scope across review, repair, and Retry without treating handoff edits as product changes", () =>
    withTempGit(async (root) => {
      const sessionId = "ses_scope_handoff"
      const context = baseContext(root, { sessionId })
      const amendment =
        "Operator: Sum existing recorded costs as-is. Completion reliability and attribution are deferred to #3146."
      let turn = 0
      const backend = stubOpencode({
        continueTurn: (input) =>
          Effect.promise(async () => {
            turn += 1
            expect(input.prompt).toContain(scopeHandoffPath(root))
            expect(input.prompt).toContain(
              "Pass the complete reconciled scope handoff",
            )
            if (turn === 1) {
              expect(await readFile(scopeHandoffPath(root), "utf8")).toContain(
                context.workItemId,
              )
              // The operator amends scope during this session; the reviewing
              // agent records it before handing findings back to the builder.
              await writeFile(scopeHandoffPath(root), amendment)
              return {
                sessionId,
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high",
              }
            }
            expect(input.prompt).toContain(amendment)
            if (turn === 2) {
              expect(input.prompt).toContain("A severity label is not proof")
              expect(input.prompt).toContain(
                "Do not launch another full-worktree review",
              )
              await writeFile(
                scopeHandoffPath(root),
                `${amendment}\nThe operator amendment supersedes the original ingestion requirement.`,
              )
              return {
                sessionId,
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: Operator explicitly deferred upstream collection reliability to #3146; the finding is outside the agreed scope.",
              }
            }
            expect(input.prompt).toContain(
              "supersedes the original ingestion requirement",
            )
            return {
              sessionId,
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            }
          }),
      })
      expect(await run(review(context), backend)).toEqual({
        _tag: "cleared",
        reason:
          "Operator explicitly deferred upstream collection reliability to #3146; the finding is outside the agreed scope.",
      })
      // A separate lifecycle invocation reloads the persisted handoff.
      expect(await run(review(context), backend)).toEqual({ _tag: "clean" })
      expect(turn).toBe(3)
    }))

  it("verifies and re-reviews product changes even when the builder claims high findings were cleared", () =>
    withTempGit(async (root) => {
      await writeHook(
        root,
        "#!/usr/bin/env bash\necho verified > .ready-for-agent/verified\n",
      )
      let turn = 0
      const outcome = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () =>
            Effect.promise(async () => {
              turn += 1
              if (turn === 2)
                await writeFile(join(root, "repair.txt"), "product change\n")
              return {
                sessionId: "ses_implement_session",
                assistantText:
                  turn === 1
                    ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"
                    : turn === 2
                      ? "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: false positive"
                      : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
              }
            }),
        }),
      )
      expect(outcome).toEqual({ _tag: "clean" })
      expect(turn).toBe(3)
      expect(
        await readFile(join(root, ".ready-for-agent", "verified"), "utf8"),
      ).toBe("verified\n")
    }))

  it("rejects missing worktree context", async () => {
    const error = await run(review(baseContext(null)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(ReviewWorktreeContextMissingError)
  })

  it("rejects a worktree path that does not exist", async () => {
    const missing = join(tmpdir(), "rfa-review-missing-worktree")
    const error = await run(review(baseContext(missing)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(ReviewInvalidWorktreeContextError)
  })

  it("rejects missing Session context", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root, { sessionId: null })).pipe(Effect.flip),
      )
      expect(error).toBeInstanceOf(ReviewSessionContextMissingError)
    }))

  it("rejects blank Session context", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root, { sessionId: "   " })).pipe(Effect.flip),
      )
      expect(error).toBeInstanceOf(ReviewSessionContextMissingError)
    }))

  it("continues the Implement Session with the review contract and review model", () =>
    withTemp(async (root) => {
      let continued: {
        sessionId: string
        prompt: string
        cwd: string
        model: string
        variant: string
        timeout?: Duration.Input
        command?: string
      } | null = null
      let started = false

      const result = await run(
        review(
          baseContext(root, {
            sessionId: "ses_from_implement",
            model: "opencode/build-model",
            thinkingLevel: "high",
            reviewModel: "opencode/review-model",
            reviewThinkingLevel: "max",
            maxDuration: Duration.minutes(45),
          }),
        ),
        stubOpencode({
          startTurn: () => {
            started = true
            return Effect.succeed({ sessionId: "ses_wrong", assistantText: "" })
          },
          continueTurn: (input) => {
            continued = input
            return Effect.succeed({
              sessionId: "ses_from_implement",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            })
          },
        }),
      )

      expect(started).toBe(false)
      expect(result).toEqual({ _tag: "clean" })
      expect(continued).not.toBeNull()
      expect(continued!.sessionId).toBe("ses_from_implement")
      expect(continued!.cwd).toBe(root)
      expect(continued!.model).toBe("opencode/review-model")
      expect(continued!.thinkingLevel).toBe("max")
      expect(Duration.toMillis(continued!.timeout!)).toBe(
        Duration.toMillis(Duration.minutes(45)),
      )
      expect(continued!.command).toBeUndefined()
      expect(continued!.prompt).toContain(buildReviewingPrompt())
      expect(continued!.prompt.startsWith('"')).toBe(false)
      expect(continued!.prompt.endsWith('"')).toBe(false)
      expect(continued!.prompt.startsWith("/review")).toBe(false)
      expect(continued!.prompt).toContain(
        "Do not edit product files, commit, push, open pull requests, or apply findings",
      )
      expect(continued!.prompt).toContain(
        "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
      )
      expect(continued!.prompt).toContain(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
      )
      expect(continued!.prompt).toContain(
        "low = no plausible runtime or contract impact",
      )
    }))

  it("returns clean for a unique final REVIEW_CLEAN marker", () =>
    withTemp(async (root) => {
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () =>
            Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "No issues found.\nREADY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            }),
        }),
      )
      expect(result).toEqual({ _tag: "clean" })
    }))

  it("requests a verdict when the reviewing pass omits its marker", () =>
    withTemp(async (root) => {
      const continues: Array<{ prompt: string; command?: string }> = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              prompt: input.prompt,
              ...(input.command !== undefined
                ? { command: input.command }
                : {}),
            })
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                continues.length === 1
                  ? "Review clean: no findings."
                  : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            })
          },
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(continues).toHaveLength(2)
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[1]!.command).toBeUndefined()
      expect(continues[1]!.prompt).toContain(
        "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
      )
      expect(continues[1]!.prompt).toContain(
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
      )
      expect(continues[1]!.prompt).toContain(
        "low = no plausible runtime or contract impact",
      )
    }))

  it("enters a Review Fix Round from reviewing findings", () =>
    withTemp(async (root) => {
      const reviewingPassResult = [
        "## Review Findings",
        "- Medium: example finding",
        "",
        "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
      ].join("\n")
      const continues: Array<{ command?: string; prompt: string }> = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              prompt: input.prompt,
              ...(input.command !== undefined
                ? { command: input.command }
                : {}),
            })
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText: reviewingPassResult,
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: medium: follow-up",
            })
          },
        }),
      )

      expect(result).toEqual({
        _tag: "deferred",
        severity: "medium",
        reason: "follow-up",
      })
      expect(continues).toHaveLength(2)
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[1]!.command).toBeUndefined()
      expect(continues[1]!.prompt).toContain("Interpret those findings")
      expect(continues[1]!.prompt).toContain("REVIEW_HAS_FINDINGS: medium")
      expect(parseReviewResult("READY_FOR_AGENT_RESULT: REVIEW_FIXED")).toBe(
        null,
      )
    }))

  it("classifies severity on the fallback verdict without another reviewing pass", () =>
    withTemp(async (root) => {
      const continues: Array<{
        prompt: string
        command?: string
        model: string
      }> = []
      const result = await run(
        review(
          baseContext(root, {
            reviewModel: "opencode/review-model",
            model: "opencode/build-model",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              prompt: input.prompt,
              model: input.model,
              ...(input.command !== undefined
                ? { command: input.command }
                : {}),
            })
            if (continues.length === 1) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "Found a bounded correctness issue in the parser.",
              })
            }
            if (continues.length === 2) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: medium: follow-up ticket",
            })
          },
        }),
      )

      expect(result).toEqual({
        _tag: "deferred",
        severity: "medium",
        reason: "follow-up ticket",
      })
      expect(continues).toHaveLength(3)
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[0]!.model).toBe("opencode/review-model")
      expect(continues[1]!.command).toBeUndefined()
      expect(continues[1]!.model).toBe("opencode/review-model")
      expect(continues[1]!.prompt).toContain("Do not review again")
      expect(continues[2]!.model).toBe("opencode/build-model")
    }))

  it("applies findings with build model when reviewing reports HAS_FINDINGS", () =>
    withTemp(async (root) => {
      const continues: Array<{
        model: string
        variant: string
        prompt: string
        command?: string
      }> = []

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            thinkingLevel: "high",
            reviewModel: "opencode/review-model",
            reviewThinkingLevel: "max",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              model: input.model,
              thinkingLevel: input.thinkingLevel,
              prompt: input.prompt,
              command: input.command,
            })
            if (continues.length === 1) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "Found a bug.\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "Deferred style notes.\nREADY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low: naming nit only",
            })
          },
        }),
      )

      expect(continues).toHaveLength(2)
      expect(continues[0]!.model).toBe("opencode/review-model")
      expect(continues[0]!.thinkingLevel).toBe("max")
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[0]!.prompt).toContain(buildReviewingPrompt())
      expect(continues[1]!.model).toBe("opencode/build-model")
      expect(continues[1]!.thinkingLevel).toBe("high")
      expect(continues[1]!.prompt).toContain("REVIEW_FIXED")
      expect(continues[1]!.prompt).toContain("REVIEW_DEFERRED:")
      expect(continues[1]!.prompt).toContain("severity low")
      expect(result).toEqual({
        _tag: "deferred",
        severity: "low",
        reason: "naming nit only",
      })
    }))

  it("returns deferred from the apply path with unresolved severity", () =>
    withTemp(async (root) => {
      let turn = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                  : "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: medium: out of scope",
            })
          },
        }),
      )
      expect(result).toEqual({
        _tag: "deferred",
        severity: "medium",
        reason: "out of scope",
      })
    }))

  it("returns cleared from the apply path for low/medium findings", () =>
    withTemp(async (root) => {
      let turn = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low"
                  : "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: not a real issue",
            })
          },
        }),
      )
      expect(result).toEqual({
        _tag: "cleared",
        reason: "not a real issue",
      })
    }))

  it("returns Needs Human when apply reports unresolved high", () =>
    withTemp(async (root) => {
      let turn = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"
                  : "READY_FOR_AGENT_RESULT: REVIEW_UNRESOLVED_HIGH: injection risk remains",
            })
          },
        }),
      )
      expect(result).toEqual({
        _tag: "needs_human",
        reason: "injection risk remains",
      })
      expect(REVIEW_UNRESOLVED_HIGH_REASON).toContain("high-severity")
    }))

  it("returns Needs Human for REVIEW_DEFERRED high without a verdict-repair turn", () =>
    withTemp(async (root) => {
      const prompts: string[] = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            prompts.push(input.prompt)
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                prompts.length === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"
                  : "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: high: cannot defer high",
            })
          },
        }),
      )
      expect(result).toEqual({
        _tag: "needs_human",
        reason: "cannot defer high",
      })
      expect(prompts).toHaveLength(2)
      expect(
        prompts.some((prompt) =>
          prompt.includes("The apply pass immediately above is complete"),
        ),
      ).toBe(false)
    }))

  it("returns Needs Human for REVIEW_FIXED_AND_DEFERRED high even when the worktree changed", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      const prompts: string[] = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) =>
            Effect.gen(function* () {
              prompts.push(input.prompt)
              if (isReviewingTurn(input)) {
                return {
                  sessionId: "ses_implement_session",
                  assistantText:
                    "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high",
                }
              }
              yield* Effect.tryPromise({
                try: () =>
                  writeFile(join(root, "fixed.ts"), "export const n = 1\n"),
                catch: (cause) => cause as Error,
              })
              return {
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: high: injection risk remains",
              }
            }).pipe(Effect.orDie),
        }),
      )
      expect(result).toEqual({
        _tag: "needs_human",
        reason: "injection risk remains",
      })
      expect(prompts).toHaveLength(2)
      expect(
        prompts.some((prompt) =>
          prompt.includes("The apply pass immediately above is complete"),
        ),
      ).toBe(false)
      expect(
        prompts.filter((prompt) => isReviewingTurn({ prompt })),
      ).toHaveLength(1)
    }))

  it("returns Needs Human when high findings are deferred without a fix", () =>
    withTemp(async (root) => {
      let turn = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"
                  : "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low: only nits remain",
            })
          },
        }),
      )
      expect(result).toEqual({
        _tag: "needs_human",
        reason: REVIEW_HIGH_UNCHANGED_REASON,
      })
    }))

  it("accepts evidence-backed clearance of high findings without a fix", () =>
    withTemp(async (root) => {
      let turn = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"
                  : "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: auth middleware rejects missing JWTs before the resolver; the claimed unauthenticated path is unreachable",
            })
          },
        }),
      )
      expect(result).toEqual({
        _tag: "cleared",
        reason:
          "auth middleware rejects missing JWTs before the resolver; the claimed unauthenticated path is unreachable",
      })
      expect(turn).toBe(2)
    }))

  it("runs Pre-Commit then re-reviews after medium FIXED without assessment", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const continues: Array<{
        model: string
        variant: string
        prompt: string
        command?: string
      }> = []

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            thinkingLevel: "high",
            reviewModel: "opencode/review-model",
            reviewThinkingLevel: "max",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              model: input.model,
              thinkingLevel: input.thinkingLevel,
              prompt: input.prompt,
              command: input.command,
            })
            if (continues.length === 1) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "Found a bug.\nREADY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
              })
            }
            if (continues.length === 2) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "Fixed the bug.\nREADY_FOR_AGENT_RESULT: REVIEW_FIXED",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "Looks good now.\nREADY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            })
          },
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(continues).toHaveLength(3)
      expect(continues[0]!.model).toBe("opencode/review-model")
      expect(continues[0]!.thinkingLevel).toBe("max")
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[0]!.prompt).toContain(buildReviewingPrompt())
      expect(continues[1]!.model).toBe("opencode/build-model")
      expect(continues[1]!.thinkingLevel).toBe("high")
      expect(continues[1]!.prompt).toContain("REVIEW_FIXED")
      expect(continues[2]!.model).toBe("opencode/review-model")
      expect(continues[2]!.thinkingLevel).toBe("max")
      expect(continues[2]!.command).toBeUndefined()
      expect(continues[2]!.prompt).toContain(buildReviewingPrompt())
      expect(continues.some((turn) => isAssessmentTurn(turn))).toBe(false)
    }))

  it("runs Pre-Commit then full reviewing after high FIXED without assessment", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const continues: Array<{
        model: string
        command?: string
        prompt: string
      }> = []

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            reviewModel: "opencode/review-model",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              model: input.model,
              prompt: input.prompt,
              command: input.command,
            })
            if (continues.length === 1) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high",
              })
            }
            if (continues.length === 2) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            })
          },
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(continues).toHaveLength(3)
      expect(continues.some((turn) => isAssessmentTurn(turn))).toBe(false)
      expect(continues[2]!.command).toBeUndefined()
    }))

  it("runs Pre-Commit then re-reviews after high FIXED_AND_DEFERRED without assessment", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const continues: Array<{
        model: string
        command?: string
        prompt: string
      }> = []

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            reviewModel: "opencode/review-model",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              model: input.model,
              prompt: input.prompt,
              command: input.command,
            })
            if (continues.length === 1) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high",
              })
            }
            if (continues.length === 2) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: low: leftover style",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
            })
          },
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(continues).toHaveLength(3)
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[1]!.model).toBe("opencode/build-model")
      expect(continues[1]!.prompt).toContain("REVIEW_FIXED_AND_DEFERRED")
      expect(continues[2]!.command).toBeUndefined()
      expect(continues.some((turn) => isAssessmentTurn(turn))).toBe(false)
    }))

  it("accepts low-severity FIXED without a second review-model pass", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const continues: Array<{
        model: string
        variant: string
        prompt: string
        command?: string
      }> = []

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            thinkingLevel: "high",
            reviewModel: "opencode/review-model",
            reviewThinkingLevel: "max",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              model: input.model,
              thinkingLevel: input.thinkingLevel,
              prompt: input.prompt,
              command: input.command,
            })
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
              })
            }
            if (isAssessmentTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: direct localized rename",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      expect(result).toEqual({
        _tag: "accepted",
        reason: "direct localized rename",
        deferred: null,
      })
      expect(continues).toHaveLength(3)
      expect(continues[0]!.model).toBe("opencode/review-model")
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[1]!.model).toBe("opencode/build-model")
      expect(continues[1]!.prompt).toContain("REVIEW_FIXED")
      expect(continues[2]!.model).toBe("opencode/build-model")
      expect(continues[2]!.thinkingLevel).toBe("high")
      expect(continues[2]!.command).toBeUndefined()
      expect(continues[2]!.prompt).toContain(buildRerunAssessmentPrompt())
      expect(continues[2]!.prompt).toContain(
        "direct, localized, and semantics-preserving",
      )
      expect(continues.filter((turn) => isReviewingTurn(turn))).toHaveLength(1)
    }))

  it("accepts low FIXED_AND_DEFERRED and preserves deferred severity", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            reviewModel: "opencode/review-model",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
              })
            }
            if (isAssessmentTurn(input)) {
              expect(input.prompt).toContain("leftover import order")
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: comment-only fix",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_FIXED_AND_DEFERRED: low: leftover import order",
            })
          },
        }),
      )

      expect(result).toEqual({
        _tag: "accepted",
        reason: "comment-only fix",
        deferred: {
          severity: "low",
          reason: "leftover import order",
        },
      })
    }))

  it("re-reviews after low FIXED when assessment requires rerun", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const continues: Array<{
        model: string
        command?: string
        prompt: string
      }> = []

      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            reviewModel: "opencode/review-model",
          }),
        ),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              model: input.model,
              prompt: input.prompt,
              command: input.command,
            })
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  continues.filter((turn) => isReviewingTurn(turn)).length === 1
                    ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low"
                    : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
              })
            }
            if (isAssessmentTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: expanded scope into schema",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(continues).toHaveLength(4)
      expect(continues[0]!.command).toBeUndefined()
      expect(continues[1]!.model).toBe("opencode/build-model")
      expect(continues[2]!.model).toBe("opencode/build-model")
      expect(isAssessmentTurn(continues[2]!)).toBe(true)
      expect(continues[3]!.command).toBeUndefined()
      expect(continues[3]!.model).toBe("opencode/review-model")
    }))

  it("falls back to full reviewing when low assessment output is malformed", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const continues: Array<{ prompt: string; command?: string }> = []

      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            continues.push({
              prompt: input.prompt,
              command: input.command,
            })
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  continues.filter((turn) => isReviewingTurn(turn)).length === 1
                    ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low"
                    : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
              })
            }
            if (isAssessmentTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText: "I am unsure and forgot the marker",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(continues.filter((turn) => isAssessmentTurn(turn))).toHaveLength(1)
      expect(continues.filter((turn) => isReviewingTurn(turn))).toHaveLength(2)
    }))

  it("fails the Review Step Run when nested Pre-Commit fails after FIXED", () =>
    withTempGit(async (root) => {
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          "printf '%s\\n' 'format failed permanently' >&2",
          "exit 1",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "broken\n")

      let turn = 0
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            if (turn <= 2) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  turn === 1
                    ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                    : "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
              })
            }
            return Effect.fail(
              AgentBackendExitError.new({
                exitCode: 2,
                cwd: root,
                message: "OpenCode failed with exit code 2",
              }),
            )
          },
        }),
      )

      expect(error).toBeInstanceOf(PreCommitOpenCodeError)
      expect(turn).toBeGreaterThanOrEqual(3)
    }))

  it("returns Needs Human after MAX_REVIEW_FIX_ROUNDS FIXED rounds without clean or deferred", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "still broken\n")

      let turn = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            turn += 1
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      // 7 reviewing passes + 6 apply passes (no 7th apply) + 1 design check
      expect(MAX_REVIEW_FIX_ROUNDS).toBe(6)
      expect(turn).toBe(14)
      expect(result).toEqual({
        _tag: "needs_human",
        reason:
          "Review fix limit reached (6); inspect the worktree or address remaining findings, then Retry.",
      })
      expect(REVIEW_FIX_LIMIT_REASON).toBe(
        "Review fix limit reached (6); inspect the worktree or address remaining findings, then Retry.",
      )
    }))

  it("succeeds with clean after fewer than MAX_REVIEW_FIX_ROUNDS FIXED rounds", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      let reviewingPasses = 0
      let applyPasses = 0
      let assessmentPasses = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              reviewingPasses += 1
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  reviewingPasses <= 2
                    ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low"
                    : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
              })
            }
            if (isAssessmentTurn(input)) {
              assessmentPasses += 1
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: still uncertain",
              })
            }
            applyPasses += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      // reviewing, apply, assess, reviewing, apply, assess, reviewing(clean)
      expect(reviewingPasses).toBe(3)
      expect(applyPasses).toBe(2)
      expect(assessmentPasses).toBe(2)
      expect(result).toEqual({ _tag: "clean" })
    }))

  it("succeeds with clean on the reviewing pass after exactly MAX_REVIEW_FIX_ROUNDS FIXED rounds", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      let reviewingPasses = 0
      let applyPasses = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              reviewingPasses += 1
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  reviewingPasses <= MAX_REVIEW_FIX_ROUNDS
                    ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                    : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
              })
            }
            if (isDesignCheckTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText: DESIGN_CONTINUE,
              })
            }
            applyPasses += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      expect(MAX_REVIEW_FIX_ROUNDS).toBe(6)
      expect(applyPasses).toBe(6)
      expect(reviewingPasses).toBe(7)
      expect(result).toEqual({ _tag: "clean" })
    }))

  it("succeeds with deferred after fewer than MAX_REVIEW_FIX_ROUNDS FIXED rounds", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      let applyPasses = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
              })
            }
            if (isAssessmentTurn(input)) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: needs another look",
              })
            }
            applyPasses += 1
            if (applyPasses === 1) {
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
              })
            }
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low: remaining style notes",
            })
          },
        }),
      )

      expect(result).toEqual({
        _tag: "deferred",
        severity: "low",
        reason: "remaining style notes",
      })
    }))

  it("counts only changed apply rounds toward the fix limit when assessing low severity", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "still broken\n")

      let reviewingPasses = 0
      let applyPasses = 0
      let assessmentPasses = 0
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              reviewingPasses += 1
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
              })
            }
            if (isAssessmentTurn(input)) {
              assessmentPasses += 1
              return Effect.succeed({
                sessionId: "ses_implement_session",
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_RERUN_REQUIRED: still risky",
              })
            }
            applyPasses += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
            })
          },
        }),
      )

      // 7 reviewing + 6 apply + 6 assessment; no 7th apply
      expect(applyPasses).toBe(6)
      expect(assessmentPasses).toBe(6)
      expect(reviewingPasses).toBe(7)
      expect(result).toEqual({
        _tag: "needs_human",
        reason: REVIEW_FIX_LIMIT_REASON,
      })
    }))

  it("marks Step Run phase as pre-commit during nested Pre-Commit after FIXED", () =>
    withTempGit(async (root) => {
      await writeHook(
        root,
        [
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          'if [ -f ".pre-commit-fixed" ]; then',
          "  exit 0",
          "fi",
          "printf '%s\\n' 'needs fix' >&2",
          "exit 1",
          "",
        ].join("\n"),
      )
      await writeFile(join(root, "change.txt"), "fixed\n")

      const stepRunId = "srun-01JREVIEWPRECOM000000000001"
      const workItemId = "wi-01JREVIEWPRECOM0000000000001"
      const repositoryId = "repo-review-pre-commit-phase"
      let phaseDuringPreCommit: {
        reason_code: string | null
        reason_message: string | null
        updated_at: number
      } | null = null

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const now = 1_000_000
          yield* sql.unsafe(
            `INSERT INTO repository (
               id, forge, forge_host, project_path, local_path, is_bare, paused,
               issues_reconciled_at, created_at, updated_at
             ) VALUES (?, 'github', 'github.com', 'o/r', ?, 1, 0, NULL, ?, ?)`,
            [repositoryId, `/tmp/${repositoryId}`, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'review', ?,
               ?, 'ses_implement_session', NULL, NULL, ?, ?)`,
            [workItemId, repositoryId, now, root, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'review', 'running', NULL, ?, ?, NULL, NULL, NULL, ?, ?)`,
            [stepRunId, workItemId, now, now, now, now],
          )

          yield* TestClock.setTime(2_000_000)
          let turn = 0
          yield* review(baseContext(root, { repositoryId })).pipe(
            Effect.provideService(CurrentStepRun, {
              stepRunId,
              repositoryId,
            }),
            Effect.provide(
              stubOpencode({
                continueTurn: (input) =>
                  Effect.gen(function* () {
                    turn += 1
                    if (
                      input.prompt.startsWith(
                        "The repository pre-commit hook failed",
                      )
                    ) {
                      const rows = (yield* sql.unsafe(
                        `SELECT reason_code, reason_message, updated_at FROM step_run WHERE id = ?`,
                        [stepRunId],
                      )) as readonly {
                        readonly reason_code: string | null
                        readonly reason_message: string | null
                        readonly updated_at: number
                      }[]
                      phaseDuringPreCommit = rows[0] ?? null
                      yield* Effect.promise(async () => {
                        await writeFile(join(root, ".pre-commit-fixed"), "ok\n")
                      })
                      return {
                        sessionId: "ses_implement_session",
                        assistantText: "fixed hooks",
                      }
                    }
                    return {
                      sessionId: "ses_implement_session",
                      assistantText:
                        turn === 1
                          ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                          : turn === 2
                            ? "READY_FOR_AGENT_RESULT: REVIEW_FIXED"
                            : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
                    }
                  }),
              }),
            ),
          )
        }).pipe(
          Effect.provide(DbServiceLive),
          Effect.provide(DatabaseTest),
          Effect.provide(PlatformLayer),
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(phaseDuringPreCommit).toEqual({
        reason_code: STEP_RUN_REASON.reviewPreCommit,
        reason_message: REVIEW_PRE_COMMIT_MESSAGE,
        updated_at: 2_000_000,
      })
    }))

  it("marks Step Run phase as applying findings during the apply turn", () =>
    withTemp(async (root) => {
      const stepRunId = "srun-01JREVIEWAPPLY000000000001"
      const workItemId = "wi-01JREVIEWAPPLY0000000000001"
      const repositoryId = "repo-review-apply-phase"
      let phaseDuringApply: {
        reason_code: string | null
        reason_message: string | null
      } | null = null

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO repository (
               id, forge, forge_host, project_path, local_path, is_bare, paused,
               issues_reconciled_at, created_at, updated_at
             ) VALUES (?, 'github', 'github.com', 'o/r', ?, 1, 0, NULL, ?, ?)`,
            [repositoryId, `/tmp/${repositoryId}`, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'review', ?,
               ?, 'ses_implement_session', NULL, NULL, ?, ?)`,
            [workItemId, repositoryId, now, root, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'review', 'running', NULL, ?, ?, NULL, NULL, NULL, ?, ?)`,
            [stepRunId, workItemId, now, now, now, now],
          )

          let turn = 0
          yield* review(baseContext(root, { repositoryId })).pipe(
            Effect.provideService(CurrentStepRun, {
              stepRunId,
              repositoryId,
            }),
            Effect.provide(
              stubOpencode({
                continueTurn: () =>
                  Effect.gen(function* () {
                    turn += 1
                    if (turn === 2) {
                      const rows = (yield* sql.unsafe(
                        `SELECT reason_code, reason_message FROM step_run WHERE id = ?`,
                        [stepRunId],
                      )) as readonly {
                        readonly reason_code: string | null
                        readonly reason_message: string | null
                      }[]
                      phaseDuringApply = rows[0] ?? null
                    }
                    return {
                      sessionId: "ses_implement_session",
                      assistantText:
                        turn === 1
                          ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low"
                          : "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: low: later",
                    }
                  }),
              }),
            ),
          )
        }).pipe(
          Effect.provide(DbServiceLive),
          Effect.provide(DatabaseTest),
          Effect.provide(PlatformLayer),
        ),
      )

      expect(phaseDuringApply).toEqual({
        reason_code: STEP_RUN_REASON.reviewApplyingFindings,
        reason_message: REVIEW_APPLYING_FINDINGS_MESSAGE,
      })
    }))

  it("marks Step Run phase as assessing rerun during low-severity assessment", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "change.txt"), "fixed\n")

      const stepRunId = "srun-01JREVIEWASSESS000000000001"
      const workItemId = "wi-01JREVIEWASSESS0000000000001"
      const repositoryId = "repo-review-assess-phase"
      let phaseDuringAssess: {
        reason_code: string | null
        reason_message: string | null
      } | null = null

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const now = Date.now()
          yield* sql.unsafe(
            `INSERT INTO repository (
               id, forge, forge_host, project_path, local_path, is_bare, paused,
               issues_reconciled_at, created_at, updated_at
             ) VALUES (?, 'github', 'github.com', 'o/r', ?, 1, 0, NULL, ?, ?)`,
            [repositoryId, `/tmp/${repositoryId}`, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO work_item (
               id, repository_id, issue_number, state, state_ready_at, worktree_path,
               session_id, failure_code, failure_message, created_at, updated_at
             ) VALUES (?, ?, 1, 'review', ?,
               ?, 'ses_implement_session', NULL, NULL, ?, ?)`,
            [workItemId, repositoryId, now, root, now, now],
          )
          yield* sql.unsafe(
            `INSERT INTO step_run (
               id, work_item_id, step, status, queue_job_id, queued_at,
               started_at, finished_at, reason_code, reason_message,
               created_at, updated_at
             ) VALUES (?, ?, 'review', 'running', NULL, ?, ?, NULL, NULL, NULL, ?, ?)`,
            [stepRunId, workItemId, now, now, now, now],
          )

          yield* review(baseContext(root, { repositoryId })).pipe(
            Effect.provideService(CurrentStepRun, {
              stepRunId,
              repositoryId,
            }),
            Effect.provide(
              stubOpencode({
                continueTurn: (input) =>
                  Effect.gen(function* () {
                    if (isAssessmentTurn(input)) {
                      const rows = (yield* sql.unsafe(
                        `SELECT reason_code, reason_message FROM step_run WHERE id = ?`,
                        [stepRunId],
                      )) as readonly {
                        readonly reason_code: string | null
                        readonly reason_message: string | null
                      }[]
                      phaseDuringAssess = rows[0] ?? null
                      return {
                        sessionId: "ses_implement_session",
                        assistantText:
                          "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: localized only",
                      }
                    }
                    if (isReviewingTurn(input)) {
                      return {
                        sessionId: "ses_implement_session",
                        assistantText:
                          "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
                      }
                    }
                    return {
                      sessionId: "ses_implement_session",
                      assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
                    }
                  }),
              }),
            ),
          )
        }).pipe(
          Effect.provide(DbServiceLive),
          Effect.provide(DatabaseTest),
          Effect.provide(PlatformLayer),
        ),
      )

      expect(phaseDuringAssess).toEqual({
        reason_code: STEP_RUN_REASON.reviewAssessingRerun,
        reason_message: REVIEW_ASSESSING_RERUN_MESSAGE,
      })
    }))

  it("fails when READY_FOR_AGENT_RESULT is missing on the reviewing pass", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        stubOpencode({
          continueTurn: () =>
            Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "Review complete with no machine line",
            }),
        }),
      )
      expect(error).toBeInstanceOf(ReviewResultError)
      expect((error as ReviewResultError).message).toContain(
        "did not report a valid READY_FOR_AGENT_RESULT: REVIEW_CLEAN or REVIEW_HAS_FINDINGS: <low|medium|high>",
      )
      expect((error as ReviewResultError).message).toContain(
        "missing result line",
      )
      expect((error as ReviewResultError).message).not.toContain("(got ")
    }))

  it("repairs a malformed reviewing marker once then quotes it if still invalid", () =>
    withTemp(async (root) => {
      const prompts: string[] = []
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        stubOpencode({
          continueTurn: (input) => {
            prompts.push(input.prompt)
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>",
            })
          },
        }),
      )
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain("Do not review again")
      expect(error).toBeInstanceOf(ReviewResultError)
      expect((error as ReviewResultError).message).toContain("invalid argument")
      expect((error as ReviewResultError).message).toContain(
        'got "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: <low|medium|high>"',
      )
    }))

  it("repairs a missing apply marker once and Needs Human when the worktree is unchanged", () =>
    withTemp(async (root) => {
      let turn = 0
      const prompts: string[] = []
      const outcome = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) => {
            turn += 1
            prompts.push(input.prompt)
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low"
                  : "I fixed things but forgot the marker",
            })
          },
        }),
      )
      expect(prompts).toHaveLength(3)
      expect(prompts[2]).toContain(
        "The apply pass immediately above is complete",
      )
      expect(outcome).toMatchObject({
        _tag: "needs_human",
      })
      expect((outcome as { reason: string }).reason).toContain(
        REVIEW_UNPARSEABLE_APPLY_REASON,
      )
      expect((outcome as { reason: string }).reason).toContain(
        "missing result line",
      )
      expect((outcome as { reason: string }).reason).not.toContain("low")
    }))

  it("quotes the unknown apply result after one repair turn without inventing severity", () =>
    withTemp(async (root) => {
      let turn = 0
      const outcome = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            turn += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                turn === 1
                  ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: high"
                  : "`READY_FOR_AGENT_RESULT: PASS`",
            })
          },
        }),
      )
      expect(outcome._tag).toBe("needs_human")
      expect((outcome as { reason: string }).reason).toContain("unknown result")
      expect((outcome as { reason: string }).reason).toContain(
        'got "READY_FOR_AGENT_RESULT: PASS"',
      )
      expect((outcome as { reason: string }).reason).not.toContain(
        "REVIEW_HAS_FINDINGS: low",
      )
    }))

  it("accepts the last valid marker when READY_FOR_AGENT_RESULT lines are duplicated", () =>
    withTemp(async (root) => {
      let continues = 0
      const outcome = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () => {
            continues += 1
            return continues === 1
              ? Effect.succeed({
                  sessionId: "ses_implement_session",
                  assistantText: [
                    "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
                    "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
                  ].join("\n"),
                })
              : Effect.succeed({
                  sessionId: "ses_implement_session",
                  assistantText:
                    "READY_FOR_AGENT_RESULT: REVIEW_CLEARED: false positive",
                })
          },
        }),
      )
      expect(outcome).toEqual({ _tag: "cleared", reason: "false positive" })
      expect(continues).toBe(2)
    }))

  it("accepts a valid marker even when trailing prose follows it", () =>
    withTemp(async (root) => {
      const outcome = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: () =>
            Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_CLEAN\ntrailing prose",
            }),
        }),
      )
      expect(outcome).toEqual({ _tag: "clean" })
    }))

  it("repairs a markdown-wrapped PASS after a changed apply then runs Pre-Commit and re-review", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      const prompts: string[] = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) =>
            Effect.gen(function* () {
              prompts.push(input.prompt)
              if (isReviewingTurn(input)) {
                return {
                  sessionId: "ses_implement_session",
                  assistantText:
                    prompts.filter((prompt) => isReviewingTurn({ prompt }))
                      .length === 1
                      ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                      : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
                }
              }
              if (input.prompt.includes("The apply pass immediately above")) {
                return {
                  sessionId: "ses_implement_session",
                  assistantText: "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
                }
              }
              yield* Effect.tryPromise({
                try: () =>
                  writeFile(join(root, "fixed.ts"), "export const n = 1\n"),
                catch: (cause) => cause as Error,
              })
              return {
                sessionId: "ses_implement_session",
                assistantText: "`READY_FOR_AGENT_RESULT: PASS`",
              }
            }).pipe(Effect.orDie),
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(
        prompts.some((prompt) => prompt.includes("Interpret those findings")),
      ).toBe(true)
      expect(
        prompts.some((prompt) =>
          prompt.includes("The apply pass immediately above is complete"),
        ),
      ).toBe(true)
      expect(
        prompts.filter((prompt) => isReviewingTurn({ prompt })),
      ).toHaveLength(2)
    }))

  it("revalidates a changed apply whose repair stays malformed", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      const prompts: string[] = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) =>
            Effect.gen(function* () {
              prompts.push(input.prompt)
              if (isReviewingTurn(input)) {
                return {
                  sessionId: "ses_implement_session",
                  assistantText:
                    prompts.filter((prompt) => isReviewingTurn({ prompt }))
                      .length === 1
                      ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                      : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
                }
              }
              if (input.prompt.includes("Interpret those findings")) {
                yield* Effect.tryPromise({
                  try: () =>
                    writeFile(join(root, "fixed.ts"), "export const n = 1\n"),
                  catch: (cause) => cause as Error,
                })
              }
              return {
                sessionId: "ses_implement_session",
                assistantText: "READY_FOR_AGENT_RESULT: PASS",
              }
            }).pipe(Effect.orDie),
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(
        prompts.filter((prompt) =>
          prompt.includes("The apply pass immediately above is complete"),
        ),
      ).toHaveLength(1)
      expect(
        prompts.filter((prompt) => isReviewingTurn({ prompt })),
      ).toHaveLength(2)
    }))

  it("revalidates an apply that edits an already-dirty tracked worktree when the verdict stays unparseable", () =>
    withTempGit(async (root) => {
      await writeHook(root, "#!/usr/bin/env bash\nexit 0\n")
      await writeFile(join(root, "impl.ts"), "export const n = 0\n")
      const runGit = async (...args: string[]) => {
        const proc = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
          cwd: root,
          stdout: "ignore",
          stderr: "pipe",
        })
        const exitCode = await proc.exited
        if (exitCode !== 0) {
          const stderr = await new Response(proc.stderr).text()
          throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
        }
      }
      await runGit("add", "impl.ts")
      await runGit("commit", "--no-verify", "-m", "impl")
      await writeFile(join(root, "impl.ts"), "export const n = 1\n")

      const prompts: string[] = []
      const result = await run(
        review(baseContext(root)),
        stubOpencode({
          continueTurn: (input) =>
            Effect.gen(function* () {
              prompts.push(input.prompt)
              if (isReviewingTurn(input)) {
                return {
                  sessionId: "ses_implement_session",
                  assistantText:
                    prompts.filter((prompt) => isReviewingTurn({ prompt }))
                      .length === 1
                      ? "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium"
                      : "READY_FOR_AGENT_RESULT: REVIEW_CLEAN",
                }
              }
              if (input.prompt.includes("Interpret those findings")) {
                yield* Effect.tryPromise({
                  try: () =>
                    writeFile(join(root, "impl.ts"), "export const n = 2\n"),
                  catch: (cause) => cause as Error,
                })
              }
              return {
                sessionId: "ses_implement_session",
                assistantText: "READY_FOR_AGENT_RESULT: PASS",
              }
            }).pipe(Effect.orDie),
        }),
      )

      expect(result).toEqual({ _tag: "clean" })
      expect(
        prompts.filter((prompt) =>
          prompt.includes("The apply pass immediately above is complete"),
        ),
      ).toHaveLength(1)
      expect(
        prompts.filter((prompt) => isReviewingTurn({ prompt })),
      ).toHaveLength(2)
    }))

  it("maps OpenCode exit failure", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            continueTurn: () =>
              Effect.fail(
                AgentBackendExitError.new({
                  exitCode: 2,
                  cwd: root,
                  message: "OpenCode failed with exit code 2",
                }),
              ),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ReviewOpenCodeError)
      expect((error as ReviewOpenCodeError).worktreePath).toBe(root)
    }))

  it("maps OpenCode timeout failure", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            continueTurn: () =>
              Effect.fail(
                new AgentBackendTimeoutError({ cwd: root, timeoutMs: 1_000 }),
              ),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ReviewOpenCodeError)
    }))

  it("retains the startup-timeout cause in the Review failure message", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            continueTurn: () =>
              Effect.fail(
                new AgentBackendStartupTimeoutError({
                  cwd: root,
                  startupTimeoutMs: 90_000,
                  sessionId: "ses_review",
                }),
              ),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ReviewOpenCodeError)
      expect((error as ReviewOpenCodeError).message).toContain(
        "no output within the startup window (90000ms)",
      )
      expect((error as ReviewOpenCodeError).message).toContain(
        "session ses_review",
      )
      expect((error as ReviewOpenCodeError).message).toContain(
        "model opencode/test-model",
      )
      expect((error as ReviewOpenCodeError).message).toContain(
        `phase ${STEP_RUN_REASON.reviewReviewing}`,
      )
      expect((error as ReviewOpenCodeError).cause).toEqual(
        new AgentBackendStartupTimeoutError({
          cwd: root,
          startupTimeoutMs: 90_000,
          sessionId: "ses_review",
        }),
      )
    }))

  it("recovers a silent apply-findings startup timeout without another reviewing pass", () =>
    withTemp(async (root) => {
      const reviewingPrompts: string[] = []
      const applyAttempts: string[] = []
      const result = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            reviewModel: "opencode/review-model",
          }),
        ),
        stubOpencodeWithStartupRetry({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              reviewingPrompts.push(input.prompt)
              return Effect.succeed({
                sessionId: input.sessionId,
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
              })
            }
            applyAttempts.push(input.prompt)
            if (applyAttempts.length === 1) {
              return Effect.fail(
                new AgentBackendStartupTimeoutError({
                  cwd: input.cwd,
                  startupTimeoutMs: 200,
                  sessionId: input.sessionId,
                }),
              )
            }
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText:
                "READY_FOR_AGENT_RESULT: REVIEW_DEFERRED: medium: follow-up",
            })
          },
        }),
      )

      expect(result).toEqual({
        _tag: "deferred",
        severity: "medium",
        reason: "follow-up",
      })
      expect(reviewingPrompts).toHaveLength(1)
      expect(applyAttempts).toHaveLength(2)
      expect(applyAttempts[0]).toBe(applyAttempts[1])
      expect(applyAttempts[0]).toContain("Interpret those findings")
    }))

  it("fails apply-findings after two silent attempts with session, model, phase, and attempt numbers", () =>
    withTemp(async (root) => {
      const reviewingPrompts: string[] = []
      let applyAttempts = 0
      const error = await run(
        review(
          baseContext(root, {
            model: "opencode/build-model",
            reviewModel: "opencode/review-model",
            sessionId: "ses_implement_session",
          }),
        ).pipe(Effect.flip),
        stubOpencodeWithStartupRetry({
          continueTurn: (input) => {
            if (isReviewingTurn(input)) {
              reviewingPrompts.push(input.prompt)
              return Effect.succeed({
                sessionId: input.sessionId,
                assistantText:
                  "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: medium",
              })
            }
            applyAttempts += 1
            return Effect.fail(
              new AgentBackendStartupTimeoutError({
                cwd: input.cwd,
                startupTimeoutMs: 200,
                sessionId: input.sessionId,
              }),
            )
          },
        }),
      )

      expect(reviewingPrompts).toHaveLength(1)
      expect(applyAttempts).toBe(2)
      expect(error).toBeInstanceOf(ReviewOpenCodeError)
      const message = (error as ReviewOpenCodeError).message
      expect(message).toContain("no output within the startup window (200ms)")
      expect(message).toContain("session ses_implement_session")
      expect(message).toContain("model opencode/build-model")
      expect(message).toContain(
        `phase ${STEP_RUN_REASON.reviewApplyingFindings}`,
      )
      expect(message).toContain("attempts 1 and 2")
      expect(message).not.toContain("Interpret those findings")
      expect(message).not.toContain("READY_FOR_AGENT_RESULT")
      expect((error as ReviewOpenCodeError).cause).toEqual(
        new AgentBackendStartupTimeoutError({
          cwd: root,
          startupTimeoutMs: 200,
          sessionId: "ses_implement_session",
          model: "opencode/build-model",
          attemptCount: 2,
        }),
      )
    }))

  it("maps missing Session ID from OpenCode", () =>
    withTemp(async (root) => {
      const error = await run(
        review(baseContext(root)).pipe(Effect.flip),
        Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () =>
              Effect.succeed({ sessionId: "unused", assistantText: "" }),
            continueTurn: () =>
              Effect.fail(new AgentBackendSessionIdMissingError({ cwd: root })),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      )
      expect(error).toBeInstanceOf(ReviewOpenCodeError)
    }))
})
