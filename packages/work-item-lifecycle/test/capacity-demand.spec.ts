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
  LOCAL_WORK,
  SharedCapacityGate,
  limitAgentTurns,
} from "../src/lib/capacity-gate.js"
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
  reply: string,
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
    const turn = () =>
      Effect.succeed({ sessionId: "ses_test", assistantText: reply })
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
        publicationTitle: null,
        publicationBody: null,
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

describe("capacity each activity takes", () => {
  it("takes model and local capacity for a reviewing pass", async () => {
    expect(
      await demandsOf(review, "READY_FOR_AGENT_RESULT: REVIEW_CLEAN"),
    ).toEqual([AGENT_WORK])
  })

  it("takes only model capacity to assess changes", async () => {
    expect(
      await demandsOf(
        assessChanges,
        "Nothing to change.\nREADY_FOR_AGENT_RESULT: NO_CHANGES",
      ),
    ).toEqual([AGENT_DECISION])
  })

  it("takes only local capacity for an agent-free install", async () => {
    expect(
      await demandsOf(installDependencies, "", async (root) => {
        await writeFile(join(root, "package.json"), "{}\n")
        await writeFile(join(root, "bun.lock"), "")
      }),
    ).toContainEqual(LOCAL_WORK)
  })

  it("takes only local capacity to run a Git hook", async () => {
    expect(
      await demandsOf(preCommit, "", async (root) => {
        await mkdir(join(root, ".git", "hooks"), { recursive: true })
        await writeFile(
          join(root, ".git", "hooks", "pre-commit"),
          "#!/bin/sh\nexit 0\n",
          { mode: 0o755 },
        )
      }),
    ).toEqual([LOCAL_WORK])
  })
})
