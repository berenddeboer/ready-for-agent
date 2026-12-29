import { Effect, Layer } from "effect"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import {
  AUTO_MERGE_DISABLED_FOR_REPOSITORY,
  AUTO_MERGE_DISABLED_FOR_WORK_ITEM,
  type LifecycleStepContext,
  decidePrMerge,
  decodeWorkItemMergePolicy,
  encodeWorkItemMergePolicyPin,
  makeWorkItemId,
  parseDecidePrMergeResult,
  resolveEffectiveMergePolicy,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

const repository = makeRepositoryRecord({
  localPath: "/repos/widgets",
  mergePolicy: "classify",
  includeAllIssueAuthors: false,
  waitForReadyForReviewChecks: true,
})

const context: LifecycleStepContext = {
  workItemId: makeWorkItemId(),
  repositoryId: repository.id,
  issueNumber: 42,
  issueTitle: null,
  agentBackend: "opencode",
  model: "opencode/test-model",
  thinkingLevel: "high",
  reviewModel: "opencode/test-model",
  reviewThinkingLevel: "high",
  worktreePath: "/tmp/worktree",
  startingCommitOid: null,
  completionSummary: null,

  publicationTitle: null,

  publicationBody: null,
  sessionId: "ses_implement",
}

const db = stubDbServiceLayer({
  listRepositories: Effect.succeed([repository]),
})

describe("parseDecidePrMergeResult", () => {
  it("parses clanker merge and needs-human lines", () => {
    expect(
      parseDecidePrMergeResult("READY_FOR_AGENT_RESULT: CLANKER_MERGE"),
    ).toEqual({ _tag: "clanker_merge" })
    expect(
      parseDecidePrMergeResult(
        "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: Touches auth secrets",
      ),
    ).toEqual({
      _tag: "needs_human",
      reason: "Touches auth secrets",
    })
    expect(parseDecidePrMergeResult("no result line")).toBeNull()
  })

  it("accepts a needs-human reason wrapped in one pair of placeholder brackets", () => {
    expect(
      parseDecidePrMergeResult(
        "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: <Touches auth secrets>",
      ),
    ).toEqual({
      _tag: "needs_human",
      reason: "Touches auth secrets",
    })
  })

  it("rejects conflicting or non-final result lines", () => {
    expect(
      parseDecidePrMergeResult(
        [
          "READY_FOR_AGENT_RESULT: CLANKER_MERGE",
          "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: Touches auth secrets",
        ].join("\n"),
      ),
    ).toBeNull()
    expect(
      parseDecidePrMergeResult(
        "READY_FOR_AGENT_RESULT: CLANKER_MERGE\nAdditional output",
      ),
    ).toBeNull()
  })
})

describe("decodeWorkItemMergePolicy", () => {
  it("decodes existing overrides and Merge Mode Always as classify / off / inherit / always", () => {
    expect(
      decodeWorkItemMergePolicy({
        workItemMergeMode: "ordinary",
        workItemAutoMergeOverride: true,
      }),
    ).toBe("classify")
    expect(
      decodeWorkItemMergePolicy({
        workItemMergeMode: "ordinary",
        workItemAutoMergeOverride: false,
      }),
    ).toBe("off")
    expect(
      decodeWorkItemMergePolicy({
        workItemMergeMode: "ordinary",
        workItemAutoMergeOverride: null,
      }),
    ).toBeNull()
    expect(
      decodeWorkItemMergePolicy({
        workItemMergeMode: "always",
        workItemAutoMergeOverride: null,
      }),
    ).toBe("always")
    expect(
      decodeWorkItemMergePolicy({
        workItemMergeMode: "always",
        workItemAutoMergeOverride: false,
      }),
    ).toBe("always")
  })
})

describe("encodeWorkItemMergePolicyPin", () => {
  it("encodes each pin so decode recovers it", () => {
    for (const pin of ["always", "classify", "off"] as const) {
      const encoded = encodeWorkItemMergePolicyPin(pin)
      expect(
        decodeWorkItemMergePolicy({
          workItemMergeMode: encoded.mergeMode,
          workItemAutoMergeOverride: encoded.autoMergeOverride,
        }),
      ).toBe(pin)
    }
  })
})

describe("resolveEffectiveMergePolicy", () => {
  it("lets a Work Item pin disagree with the live Repository Merge Policy", () => {
    expect(
      resolveEffectiveMergePolicy({
        repositoryMergePolicy: "classify",
        workItemMergeMode: "ordinary",
        workItemAutoMergeOverride: false,
      }),
    ).toBe("off")
    expect(
      resolveEffectiveMergePolicy({
        repositoryMergePolicy: "off",
        workItemMergeMode: "ordinary",
        workItemAutoMergeOverride: true,
      }),
    ).toBe("classify")
    expect(
      resolveEffectiveMergePolicy({
        repositoryMergePolicy: "always",
        workItemMergeMode: "ordinary",
        workItemAutoMergeOverride: null,
      }),
    ).toBe("always")
    expect(
      resolveEffectiveMergePolicy({
        repositoryMergePolicy: "off",
        workItemMergeMode: "always",
        workItemAutoMergeOverride: null,
      }),
    ).toBe("always")
  })
})

describe("decidePrMerge", () => {
  it("continues the Implement Session and returns OpenCode's merge decision", async () => {
    let prompt = ""
    let sessionId = ""
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: (input) => {
          prompt = input.prompt
          sessionId = input.sessionId
          return Effect.succeed({
            sessionId: input.sessionId,
            assistantText: "READY_FOR_AGENT_RESULT: CLANKER_MERGE",
          })
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge(context).pipe(
        Effect.provide(Layer.mergeAll(db, agentBackend)),
      ),
    )

    expect(result).toEqual({ _tag: "clanker_merge" })
    expect(sessionId).toBe("ses_implement")
    expect(prompt).toContain("CLANKER_MERGE")
    expect(prompt).toContain("Use the gh CLI with its existing login")
  })

  it("returns a human intervention reason when risk is high", async () => {
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: () =>
          Effect.succeed({
            sessionId: "ses_implement",
            assistantText:
              "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: Migrates production data",
          }),
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge(context).pipe(
        Effect.provide(Layer.mergeAll(db, agentBackend)),
      ),
    )

    expect(result).toEqual({
      _tag: "needs_human",
      reason: "Migrates production data",
    })
  })

  it("reassesses a resumed handoff and ignores a stale clanker marker", async () => {
    let prompt = ""
    const resumeAnswer = "The freeze was lifted for staging only."
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: (input) => {
          prompt = input.prompt
          return Effect.succeed({
            sessionId: input.sessionId,
            assistantText: [
              "The earlier interactive turn said CLANKER_MERGE after the freeze was lifted.",
              "READY_FOR_AGENT_RESULT: NEEDS_HUMAN: deployment freeze still applies",
            ].join("\n"),
          })
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge({
        ...context,
        resumeAnswer,
        mergeAssessmentResume: {
          recordedReason:
            "Merge would trigger production deployment despite the deployment freeze",
        },
      }).pipe(Effect.provide(Layer.mergeAll(db, agentBackend))),
    )

    expect(result).toEqual({
      _tag: "needs_human",
      reason: "deployment freeze still applies",
    })
    expect(prompt).toContain("deployment freeze")
    expect(prompt).toContain(`<resume_answer>${resumeAnswer}</resume_answer>`)
    expect(prompt).toContain("not merge authorization")
    expect(prompt).toContain("Resume is not a Merge Policy override")
  })

  it("does not treat Resume as a Merge Policy override when policy is off", async () => {
    const pausedRepoDb = stubDbServiceLayer({
      listRepositories: Effect.succeed([{ ...repository, mergePolicy: "off" }]),
    })
    let continued = false
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: () => {
          continued = true
          return Effect.succeed({
            sessionId: "ses_implement",
            assistantText: "READY_FOR_AGENT_RESULT: CLANKER_MERGE",
          })
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge({
        ...context,
        mergeAssessmentResume: {
          recordedReason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
        },
      }).pipe(Effect.provide(Layer.mergeAll(pausedRepoDb, agentBackend))),
    )

    expect(continued).toBe(false)
    expect(result).toEqual({
      _tag: "needs_human",
      reason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
    })
  })

  it("skips OpenCode when auto-merge is disabled", async () => {
    const pausedRepoDb = stubDbServiceLayer({
      listRepositories: Effect.succeed([{ ...repository, mergePolicy: "off" }]),
    })
    let continued = false
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: () => {
          continued = true
          return Effect.die("should not run")
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge(context).pipe(
        Effect.provide(Layer.mergeAll(pausedRepoDb, agentBackend)),
      ),
    )

    expect(continued).toBe(false)
    expect(result).toEqual({
      _tag: "needs_human",
      reason: AUTO_MERGE_DISABLED_FOR_REPOSITORY,
    })
  })

  it("skips the merge-risk Agent Turn when the Work Item override is false", async () => {
    let continued = false
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: () => {
          continued = true
          return Effect.die("should not run")
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge({ ...context, autoMergeOverride: false }).pipe(
        Effect.provide(Layer.mergeAll(db, agentBackend)),
      ),
    )

    expect(continued).toBe(false)
    expect(result).toEqual({
      _tag: "needs_human",
      reason: AUTO_MERGE_DISABLED_FOR_WORK_ITEM,
    })
  })

  it("runs risk assessment when the Work Item override is true and Repository Auto-merge is false", async () => {
    const disabledRepoDb = stubDbServiceLayer({
      listRepositories: Effect.succeed([{ ...repository, mergePolicy: "off" }]),
    })
    let continued = false
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: () => {
          continued = true
          return Effect.succeed({
            sessionId: "ses_implement",
            assistantText: "READY_FOR_AGENT_RESULT: CLANKER_MERGE",
          })
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge({ ...context, autoMergeOverride: true }).pipe(
        Effect.provide(Layer.mergeAll(disabledRepoDb, agentBackend)),
      ),
    )

    expect(continued).toBe(true)
    expect(result).toEqual({ _tag: "clanker_merge" })
  })

  it("guides the risk-assessment turn to the Azure DevOps REST API", async () => {
    let prompt = ""
    const azureDevOpsRepository = makeRepositoryRecord({
      id: repository.id,
      forge: "azure-devops",
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
      localPath: "/repos/widgets",
      mergePolicy: "classify",
    })
    const azureDevOpsDb = stubDbServiceLayer({
      listRepositories: Effect.succeed([azureDevOpsRepository]),
    })
    const agentBackend = Layer.succeed(
      AgentBackend,
      AgentBackend.of({
        startTurn: () => Effect.die("unused"),
        continueTurn: (input) => {
          prompt = input.prompt
          return Effect.succeed({
            sessionId: input.sessionId,
            assistantText: "READY_FOR_AGENT_RESULT: CLANKER_MERGE",
          })
        },
        inspect: () =>
          Effect.succeed({
            backend: { id: "opencode" as const, label: "OpenCode" },
            models: [],
          }),
      }),
    )

    const result = await Effect.runPromise(
      decidePrMerge(context).pipe(
        Effect.provide(Layer.mergeAll(azureDevOpsDb, agentBackend)),
      ),
    )

    expect(result).toEqual({ _tag: "clanker_merge" })
    expect(prompt).toContain("Azure DevOps REST API access")
    expect(prompt).not.toContain("GitHub CLI")
  })
})
