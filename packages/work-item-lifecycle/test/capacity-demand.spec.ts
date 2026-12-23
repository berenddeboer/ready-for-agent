import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, type Layer } from "effect"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbServiceLive } from "@ready-for-agent/db-service"
import { assessChanges } from "../src/lib/assess-changes.js"
import {
  AGENT_DECISION,
  AGENT_WORK,
  type CapacityDemand,
  HARNESS_WORK,
  LOCAL_WORK,
  SharedCapacityGate,
  limitAgentTurns,
} from "../src/lib/capacity-gate.js"
import { commit } from "../src/lib/commit.js"
import { installDependencies } from "../src/lib/install-dependencies.js"
import type { LifecycleStepContext } from "../src/lib/lifecycle-steps.js"
import { preCommit } from "../src/lib/pre-commit.js"
import { review } from "../src/lib/review.js"
import { makeWorkItemId } from "../src/lib/types.js"
import { describe, expect, it } from "bun:test"

const git = async (cwd: string, ...args: string[]) => {
  const proc = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "ignore",
  })
  const output = await new Response(proc.stdout).text()
  expect(await proc.exited).toBe(0)
  return output.trim()
}

/** Run a step in a fresh checkout and record what it asks the gate for. */
const demandsOf = async <A, E>(
  step: (
    context: LifecycleStepContext,
  ) => Effect.Effect<
    A,
    E,
    | AgentBackend
    | Layer.Layer.Success<typeof BunServices.layer>
    | Layer.Layer.Success<typeof DbServiceLive>
    | Layer.Layer.Success<typeof DatabaseTest>
  >,
  reply: string | readonly string[],
  prepare: (root: string) => Promise<unknown> = async () => undefined,
): Promise<readonly CapacityDemand[]> => {
  const root = await mkdtemp(join(tmpdir(), "rfa-capacity-demand-"))
  try {
    await git(root, "init")
    await git(root, "config", "user.email", "test@example.com")
    await git(root, "config", "user.name", "Test")
    await git(root, "commit", "--no-verify", "--allow-empty", "-m", "init")
    await prepare(root)
    const demands: CapacityDemand[] = []
    const gate = SharedCapacityGate.of({
      withCapacity: (demand, effect) =>
        Effect.sync(() => demands.push(demand)).pipe(Effect.andThen(effect)),
    })
    const replies = typeof reply === "string" ? [reply] : [...reply]
    const turn = () =>
      Effect.sync(() => ({
        sessionId: "ses_test",
        assistantText:
          (replies.length > 1 ? replies.shift() : replies[0]) ?? "",
      }))
    const backend = limitAgentTurns(
      AgentBackend.of({
        startTurn: turn,
        continueTurn: turn,
        inspect: () => Effect.die("unused"),
      }),
      gate,
    )
    await Effect.runPromise(
      step({
        workItemId: makeWorkItemId(),
        repositoryId: "repo-test",
        issueNumber: 1,
        issueTitle: null,
        agentBackend: "opencode",
        model: "opencode/test-model",
        thinkingLevel: "high",
        reviewModel: "opencode/test-model",
        reviewThinkingLevel: "high",
        worktreePath: root,
        startingCommitOid: await git(root, "rev-parse", "HEAD"),
        completionSummary: null,
        publicationTitle: "fix: count capacity",
        publicationBody: "Body",
        sessionId: "ses_test",
      }).pipe(
        Effect.provideService(AgentBackend, backend),
        Effect.provideService(SharedCapacityGate, gate),
        Effect.provide(DbServiceLive),
        Effect.provide(DatabaseTest),
        Effect.provide(BunServices.layer),
      ),
    )
    return demands
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const writeHook = async (root: string, body = "exit 0") => {
  await mkdir(join(root, ".git", "hooks"), { recursive: true })
  await writeFile(
    join(root, ".git", "hooks", "pre-commit"),
    `#!/bin/sh\n${body}\n`,
    { mode: 0o755 },
  )
}

const change = (root: string) => writeFile(join(root, "change.txt"), "x\n")

describe("capacity each activity takes", () => {
  it("takes only model capacity for a clean reviewing pass", async () => {
    expect(
      await demandsOf(review, "READY_FOR_AGENT_RESULT: REVIEW_CLEAN"),
    ).toEqual([AGENT_DECISION])
  })

  it("charges each part of a Review with findings separately", async () => {
    expect(
      await demandsOf(
        review,
        [
          "READY_FOR_AGENT_RESULT: REVIEW_HAS_FINDINGS: low",
          "READY_FOR_AGENT_RESULT: REVIEW_FIXED",
          "READY_FOR_AGENT_RESULT: REVIEW_RERUN_NOT_REQUIRED: direct fix",
        ],
        writeHook,
      ),
    ).toEqual([AGENT_DECISION, AGENT_WORK, LOCAL_WORK, AGENT_DECISION])
  })

  it("takes only model capacity to assess changes", async () => {
    expect(
      await demandsOf(
        assessChanges,
        "Nothing to change.\nREADY_FOR_AGENT_RESULT: NO_CHANGES",
      ),
    ).toEqual([AGENT_DECISION])
  })

  it("takes nothing for a direct install", async () => {
    expect(
      await demandsOf(installDependencies, "", async (root) => {
        await writeFile(join(root, "package.json"), "{}\n")
        await writeFile(join(root, "bun.lock"), "")
      }),
    ).toEqual([HARNESS_WORK])
  })

  it("takes agent capacity only once a direct install has failed", async () => {
    expect(
      await demandsOf(installDependencies, "", async (root) => {
        await writeFile(
          join(root, "package.json"),
          '{"dependencies":{"x":"file:./missing"}}\n',
        )
        await writeFile(join(root, "bun.lock"), "")
      }),
    ).toEqual([HARNESS_WORK, AGENT_WORK])
  })

  it("takes only local capacity for a pre-commit check", async () => {
    expect(await demandsOf(preCommit, "", writeHook)).toEqual([LOCAL_WORK])
  })

  it("finds the pre-commit hook in a configured hooks directory", async () => {
    expect(
      await demandsOf(preCommit, "", async (root) => {
        await mkdir(join(root, "hooks"))
        await writeFile(
          join(root, "hooks", "pre-commit"),
          "#!/bin/sh\nexit 0\n",
          { mode: 0o755 },
        )
        await git(root, "config", "core.hooksPath", "hooks")
      }),
    ).toEqual([LOCAL_WORK])
  })

  it("frees the check's capacity before an agent repairs it", async () => {
    expect(
      await demandsOf(preCommit, "fixed", (root) =>
        // Fails once, then passes.
        writeHook(root, "test -e .git/tried || { touch .git/tried; exit 1; }"),
      ),
    ).toEqual([LOCAL_WORK, AGENT_WORK, LOCAL_WORK])
  })

  it("takes nothing in Pre-Commit without a hook", async () => {
    expect(await demandsOf(preCommit, "")).toEqual([HARNESS_WORK])
  })

  it("takes local capacity for the check Git runs during Commit", async () => {
    expect(
      await demandsOf(commit, "", async (root) => {
        await writeHook(root)
        await change(root)
      }),
    ).toEqual([LOCAL_WORK])
  })

  it("takes nothing to commit without a pre-commit hook", async () => {
    expect(await demandsOf(commit, "", change)).toEqual([HARNESS_WORK])
  })
})
