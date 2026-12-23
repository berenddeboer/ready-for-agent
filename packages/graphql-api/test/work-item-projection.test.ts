import type { WorkItemRecord } from "@ready-for-agent/work-item-lifecycle"
import {
  COMMIT_COPY_GENERATION_MESSAGE,
  COMMIT_HOOKS_MESSAGE,
  COMMIT_REPAIR_MESSAGE,
  STEP_RUN_REASON,
  WAITING_FOR_AGENT_TURN_MESSAGE,
  WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
} from "@ready-for-agent/work-item-lifecycle"
import {
  cumulativeExecutionDurationMs,
  lifecycleLabels,
  statusLabel,
  workItemCanAutonomousRetry,
  workItemCanResume,
  workItemCanRetry,
  workItemDecisionRequest,
  workItemHasActiveStepRun,
  workItemLatestStepRunDetail,
  workItemLatestStepRunReason,
  workItemPostponedUntil,
  workItemStateLabel,
  workItemStatus,
  workItemStatusLabel,
  workItemStatusMessage,
} from "../src/lib/work-item-projection.js"
import { describe, expect, test } from "bun:test"

const baseStepRun = {
  id: "srun-01J00000000000000000000000",
  workItemId: "wi-01J00000000000000000000000",
  step: "review" as const,
  status: "succeeded" as const,
  queueJobId: null,
  queuedAt: new Date("2026-07-14T08:00:00.000Z"),
  startedAt: new Date("2026-07-14T08:00:01.000Z"),
  finishedAt: new Date("2026-07-14T08:38:36.000Z"),
  reasonCode: null,
  reasonMessage: null,
  reasonDetail: null,
  postponedUntil: null,
  queueWaitMs: 1_000,
  executionDurationMs: 2_315_000, // 38m 35s
  statusCheckHandoff: null,
}

const baseWorkItem = {
  id: "wi-01J00000000000000000000000",
  repositoryId: "repo-1",
  origin: "issue" as const,
  ciRepairDefaultBranch: null,
  ciRepairHeadSha: null,
  ciRepairFailingRuns: [],
  issueNumber: 42,
  issueSource: {
    tracker: "github",
    nativeId: "42",
    displayId: "42",
    url: "https://github.com/acme/widgets/issues/42",
  },
  issueTitle: "Example",
  agentBackend: "opencode",
  state: "review",
  stateReadyAt: new Date("2026-07-14T08:00:00.000Z"),
  paused: false,
  waitingForBlockers: false,
  waitingForCiRepair: false,
  mergeMode: "ordinary",
  autoMergeOverride: null,
  pauseBeforeStep: null,
  worktreePath: null,
  startingCommitOid: null,
  completionSummary: null,
  publicationTitle: null,
  publicationBody: null,
  sessionId: null,
  pullRequestNumber: null,
  failureCode: null,
  failureMessage: null,
  createdAt: new Date("2026-07-14T08:00:00.000Z"),
  updatedAt: new Date("2026-07-14T08:38:36.000Z"),
  stateResidenceMs: 0,
  pendingStatusCheckHandoff: null,
  stepRuns: [baseStepRun],
} as WorkItemRecord

const workItemWith = (overrides: Partial<WorkItemRecord>): WorkItemRecord => ({
  ...baseWorkItem,
  ...overrides,
})

describe("cumulativeExecutionDurationMs", () => {
  test("returns null when no attempt has started", () => {
    expect(
      cumulativeExecutionDurationMs([
        { executionDurationMs: null },
        { executionDurationMs: null },
      ]),
    ).toBeNull()
  })

  test("returns a single attempt duration unchanged", () => {
    expect(cumulativeExecutionDurationMs([{ executionDurationMs: 0 }])).toBe(0)
    expect(
      cumulativeExecutionDurationMs([{ executionDurationMs: 2_315_000 }]),
    ).toBe(2_315_000)
  })

  test("sums non-null attempt durations and skips queued nulls", () => {
    expect(
      cumulativeExecutionDurationMs([
        { executionDurationMs: 2_315_000 },
        { executionDurationMs: null }, // queued retry has not started
        { executionDurationMs: 45_000 },
        { executionDurationMs: 12_000 },
      ]),
    ).toBe(2_315_000 + 45_000 + 12_000)
  })
})

describe("Postponed Step Run projection", () => {
  const postponedUntil = new Date("2026-08-07T12:00:00.000Z")
  const postponedStepRun = {
    ...baseStepRun,
    step: "watch_pr_status_checks",
    status: "postponed",
    finishedAt: new Date("2026-08-07T11:00:00.000Z"),
    postponedUntil,
  } satisfies WorkItemRecord["stepRuns"][number]
  const postponed = workItemWith({
    state: "watch_pr_status_checks",
    stepRuns: [postponedStepRun],
  })
  const postponedWorkItemWith = (
    overrides: Partial<WorkItemRecord>,
  ): WorkItemRecord => ({ ...postponed, ...overrides })

  test("derives Waiting for GitHub from latest postponed history and deadline", () => {
    expect(workItemStatus(postponed)).toBe("waiting_for_github")
    expect(statusLabel(workItemStatus(postponed))).toBe("Waiting for GitHub")
    expect(workItemPostponedUntil(postponed)).toEqual(postponedUntil)
    expect(workItemStatusMessage(postponed)).toBe(
      "Waiting for GitHub until 2026-08-07T12:00:00.000Z",
    )
    expect(workItemCanRetry(postponed)).toBe(false)
    expect(
      workItemCanRetry(
        workItemWith({
          state: "implement",
          paused: false,
          waitingForBlockers: false,
          waitingForCiRepair: false,
          stepRuns: [{ ...baseStepRun, status: "failed" }],
        }),
      ),
    ).toBe(true)
    expect(
      workItemCanRetry(
        workItemWith({
          state: "needs_human",
          stepRuns: [{ ...baseStepRun, step: "review", status: "succeeded" }],
        }),
      ),
    ).toBe(true)
    expect(
      workItemCanRetry(
        workItemWith({
          state: "failed",
          failureCode: "handler_failed",
        }),
      ),
    ).toBe(false)
    expect(workItemCanRetry(workItemWith({ paused: true }))).toBe(false)
    expect(
      workItemCanRetry(
        workItemWith({
          state: "needs_human",
          paused: true,
          stepRuns: [{ ...baseStepRun, step: "review", status: "succeeded" }],
        }),
      ),
    ).toBe(true)
    expect(
      workItemCanAutonomousRetry(
        workItemWith({
          state: "needs_human",
          paused: true,
          stepRuns: [{ ...baseStepRun, step: "review", status: "succeeded" }],
        }),
      ),
    ).toBe(false)
    expect(
      workItemCanRetry(
        workItemWith({
          state: "needs_human",
          paused: true,
          stepRuns: [
            {
              ...baseStepRun,
              step: "review",
              status: "running",
              finishedAt: null,
            },
          ],
        }),
      ),
    ).toBe(false)
    expect(
      workItemCanRetry(
        workItemWith({
          state: "needs_human",
          paused: true,
          stepRuns: [
            { ...baseStepRun, step: "decide_pr_merge", status: "succeeded" },
          ],
        }),
      ),
    ).toBe(false)
    expect(
      workItemCanRetry(
        workItemWith({
          paused: false,
          stepRuns: [
            {
              ...baseStepRun,
              status: "interrupted",
              reasonCode: STEP_RUN_REASON.paused,
            },
          ],
        }),
      ),
    ).toBe(true)
    expect(
      workItemCanAutonomousRetry(
        workItemWith({
          paused: false,
          stepRuns: [
            {
              ...baseStepRun,
              status: "interrupted",
              reasonCode: STEP_RUN_REASON.paused,
            },
          ],
        }),
      ),
    ).toBe(false)
    expect(
      workItemHasActiveStepRun(
        workItemWith({
          stepRuns: [{ ...baseStepRun, status: "running", finishedAt: null }],
        }),
      ),
    ).toBe(true)
    expect(
      workItemHasActiveStepRun(
        workItemWith({
          stepRuns: [{ ...baseStepRun, status: "failed" }],
        }),
      ),
    ).toBe(false)
    expect(
      workItemStatus(
        workItemWith({
          paused: true,
          stepRuns: [{ ...baseStepRun, status: "running", finishedAt: null }],
        }),
      ),
    ).toBe("needs_human_review")
    expect(
      workItemStatusLabel(
        workItemWith({
          paused: true,
          stepRuns: [{ ...baseStepRun, status: "running", finishedAt: null }],
        }),
      ),
    ).toBe("Draining")
    expect(lifecycleLabels(postponed)).toEqual([
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Status checks: Postponed",
        status: "POSTPONED",
        durationMs: 2_315_000,
      },
    ])
  })

  test("keeps lifecycle hold precedence without a duplicate persisted flag", () => {
    const paused = postponedWorkItemWith({ paused: true })
    expect(workItemStatus(paused)).toBe("needs_human_review")
    expect(workItemPostponedUntil(paused)).toBeNull()
    expect(workItemStatusMessage(paused)).toBeNull()
    expect(
      workItemStatus(
        postponedWorkItemWith({
          waitingForBlockers: true,
        }),
      ),
    ).toBe("waiting_for_blockers")
    expect(workItemStatus(postponedWorkItemWith({ state: "complete" }))).toBe(
      "complete",
    )
  })

  test("does not derive a GitHub hold from contradictory active resources", () => {
    const activeHistory = postponedWorkItemWith({
      stepRuns: [
        {
          ...baseStepRun,
          step: "watch_pr_status_checks",
          status: "running",
          finishedAt: null,
          postponedUntil: null,
        } satisfies WorkItemRecord["stepRuns"][number],
        postponedStepRun,
      ],
    })
    expect(workItemStatus(activeHistory)).toBe("postponed")
    expect(workItemPostponedUntil(activeHistory)).toBeNull()
  })

  test("retains Postponed history after a durable wake starts a fresh attempt", () => {
    const resumed = postponedWorkItemWith({
      stepRuns: [
        postponedStepRun,
        {
          ...baseStepRun,
          id: "srun-01J00000000000000000000001",
          step: "watch_pr_status_checks",
          status: "queued",
          finishedAt: null,
          postponedUntil: null,
          executionDurationMs: null,
        } satisfies WorkItemRecord["stepRuns"][number],
      ],
    })

    expect(lifecycleLabels(resumed)).toEqual([
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Status checks: Postponed (1 prior attempt)",
        status: "POSTPONED",
        durationMs: null,
      },
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Status checks: Queued",
        status: "QUEUED",
        durationMs: 2_315_000,
      },
    ])
  })
})

describe("paused Work Item statusLabel drain", () => {
  test("labels a paused Work Item with a running Step Run as Draining", () => {
    const draining = workItemWith({
      paused: true,
      stepRuns: [{ ...baseStepRun, status: "running", finishedAt: null }],
    })
    expect(workItemStatus(draining)).toBe("needs_human_review")
    expect(workItemStatusLabel(draining)).toBe("Draining")
    expect(lifecycleLabels(draining)).toEqual([
      {
        phase: "REVIEW",
        label: "Review: reviewing",
        status: "RUNNING",
        durationMs: 2_315_000,
      },
    ])
  })

  test("labels a paused Work Item with a queued Step Run as Draining", () => {
    const draining = workItemWith({
      paused: true,
      stepRuns: [
        {
          ...baseStepRun,
          status: "queued",
          startedAt: null,
          finishedAt: null,
          executionDurationMs: null,
        },
      ],
    })
    expect(workItemStatus(draining)).toBe("needs_human_review")
    expect(workItemStatusLabel(draining)).toBe("Draining")
  })

  test("keeps idle paused Work Items as Needs human review", () => {
    const idlePaused = workItemWith({
      paused: true,
      stepRuns: [{ ...baseStepRun, status: "succeeded" }],
    })
    expect(workItemStatus(idlePaused)).toBe("needs_human_review")
    expect(workItemStatusLabel(idlePaused)).toBe("Needs human review")
  })

  test("restores the live Step Run label after Start during drain", () => {
    const startedDuringDrain = workItemWith({
      paused: false,
      stepRuns: [{ ...baseStepRun, status: "running", finishedAt: null }],
    })
    expect(workItemStatus(startedDuringDrain)).toBe("running")
    expect(workItemStatusLabel(startedDuringDrain)).toBe("Running")
  })

  test("shows Waiting for CI Repair for merge-approved holds and names failed definitions", () => {
    const held = workItemWith({
      state: "merge_pr",
      waitingForCiRepair: true,
      stepRuns: [
        {
          ...baseStepRun,
          step: "decide_pr_merge",
          status: "succeeded",
        },
      ],
    })
    expect(workItemStatus(held)).toBe("waiting_for_ci_repair")
    expect(workItemStatusLabel(held)).toBe("Waiting for CI Repair")
    expect(workItemStatusMessage(held)).toBe("Waiting for CI Repair")
    expect(
      workItemStatusMessage(held, {
        failedCiGateDefinitionLabels: ["CI", "Nightly"],
      }),
    ).toBe("Waiting for CI Repair: CI, Nightly")
    expect(
      workItemStatusMessage(held, {
        failedCiGateDefinitionLabels: ["CI"],
        ciFailureIncidentSummary: "CI Gate closed: CI failed.",
      }),
    ).toBe("Waiting for CI Repair: CI Gate closed: CI failed.")
    expect(workItemCanRetry(held)).toBe(false)
    expect(workItemStateLabel(held)).toBe("Merge PR")
  })

  test("shows Waiting for CI Repair for pre-admission holds without Failed or Needs Human", () => {
    const held = workItemWith({
      state: "create_worktree",
      waitingForCiRepair: true,
      stepRuns: [],
    })
    expect(workItemStatus(held)).toBe("waiting_for_ci_repair")
    expect(workItemStatusLabel(held)).toBe("Waiting for CI Repair")
    expect(workItemCanRetry(held)).toBe(false)
    expect(workItemStateLabel(held)).toBe("Create worktree")
  })

  test("keeps blockers and Pause ahead of Waiting for CI Repair", () => {
    expect(
      workItemStatus(
        workItemWith({
          state: "merge_pr",
          waitingForCiRepair: true,
          waitingForBlockers: true,
        }),
      ),
    ).toBe("waiting_for_blockers")
    expect(
      workItemStatus(
        workItemWith({
          state: "merge_pr",
          waitingForCiRepair: true,
          paused: true,
        }),
      ),
    ).toBe("needs_human_review")
  })

  test("does not relabel waiting-for-blockers over Pause", () => {
    const pausedWaitingForBlockers = workItemWith({
      paused: true,
      waitingForBlockers: true,
      stepRuns: [{ ...baseStepRun, status: "running", finishedAt: null }],
    })
    expect(workItemStatus(pausedWaitingForBlockers)).toBe(
      "waiting_for_blockers",
    )
    expect(workItemStatusLabel(pausedWaitingForBlockers)).toBe(
      "Waiting for blockers",
    )
  })

  test.each([
    [null, "Waiting to review"],
    ["Waiting to apply findings", "Waiting to apply findings"],
  ])("names what a waiting Review will do, given %s", (recorded, outcome) => {
    const waiting = workItemWith({
      stepRuns: [
        {
          ...baseStepRun,
          status: "running",
          finishedAt: null,
          reasonCode: STEP_RUN_REASON.waitingForLocalCapacity,
          reasonMessage: WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
          reasonDetail:
            recorded === null
              ? null
              : JSON.stringify({ reviewWaiting: recorded }),
        },
      ],
    })
    expect(lifecycleLabels(waiting)).toMatchObject([
      { label: `Review: ${outcome}`, status: "QUEUED" },
    ])
    expect(workItemStatusMessage(waiting)).toBe(
      WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
    )
  })

  test.each([
    { status: "queued", reasonCode: STEP_RUN_REASON.waitingForLocalCapacity },
    { status: "running", reasonCode: STEP_RUN_REASON.waitingForAgentTurn },
  ] as const)(
    "shows a $status Step Run waiting for capacity as Queued with its limit",
    ({ status, reasonCode }) => {
      const waiting = workItemWith({
        stepRuns: [
          {
            ...baseStepRun,
            status,
            finishedAt: null,
            reasonCode,
            reasonMessage: "Waiting for a named limit",
          },
        ],
      })
      expect(workItemStatus(waiting)).toBe("queued")
      expect(workItemStatusLabel(waiting)).toBe("Queued")
      expect(workItemStatusMessage(waiting)).toBe("Waiting for a named limit")

      const recovery = {
        status: "in_attempt" as const,
        lifecycleStep: "review",
        providerId: "openai",
        providerLabel: "OpenAI",
        model: "gpt-5.5",
        providerCode: "server_overloaded",
        reasonMessage: "Selected model is at capacity.",
        episodeStartedAt: 0,
        attemptCount: 1,
        nextAttemptAt: null,
        escalated: false,
        exhaustedAt: null,
      }
      expect(workItemStatusLabel(waiting, recovery)).toBe("Queued")
      expect(
        workItemStatusMessage(waiting, { providerRecovery: recovery }),
      ).toBe("Waiting for a named limit")
    },
  )

  test("keeps terminal Needs human distinct from drain", () => {
    const needsHuman = workItemWith({
      state: "needs_human",
      paused: false,
      stepRuns: [{ ...baseStepRun, status: "succeeded" }],
    })
    expect(workItemStatus(needsHuman)).toBe("needs_human")
    expect(workItemStatusLabel(needsHuman)).toBe("Needs human")
  })
})

describe("status-checks phase labels", () => {
  const watchRun = {
    ...baseStepRun,
    id: "srun-watch",
    step: "watch_pr_status_checks" as const,
    status: "running" as const,
    finishedAt: null,
    executionDurationMs: 12_000,
  } satisfies WorkItemRecord["stepRuns"][number]

  const investigateRun = {
    ...baseStepRun,
    id: "srun-investigate",
    step: "investigate_pr_status_checks" as const,
    status: "running" as const,
    finishedAt: null,
    executionDurationMs: 45_000,
  } satisfies WorkItemRecord["stepRuns"][number]

  test.each([
    ["running", "Running", "RUNNING"],
    ["succeeded", "Succeeded", "SUCCEEDED"],
    ["failed", "Failed", "FAILED"],
    ["queued", "Queued", "QUEUED"],
  ] as const)(
    "labels the chip Addressing status check findings when the latest phase run is investigate (%s)",
    (status, outcome, statusCode) => {
      const workItem = workItemWith({
        state: "investigate_pr_status_checks",
        stepRuns: [
          {
            ...investigateRun,
            status,
            finishedAt:
              status === "running" || status === "queued"
                ? null
                : new Date("2026-07-14T08:38:36.000Z"),
          },
        ],
      })

      expect(lifecycleLabels(workItem)).toEqual([
        {
          phase: "GITHUB_STATUS_CHECKS",
          label: `Addressing status check findings: ${outcome}`,
          status: statusCode,
          durationMs: 45_000,
        },
      ])
    },
  )

  test("keeps the Status checks chip when the latest phase run is watch", () => {
    const workItem = workItemWith({
      state: "watch_pr_status_checks",
      stepRuns: [watchRun],
    })

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Status checks: Running",
        status: "RUNNING",
        durationMs: 12_000,
      },
    ])
    expect(workItemStateLabel(workItem)).toBe("Status checks")
  })

  test("uses the latest run in the collapsed phase after watch then investigate", () => {
    const workItem = workItemWith({
      state: "investigate_pr_status_checks",
      stepRuns: [
        {
          ...watchRun,
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:10:00.000Z"),
          executionDurationMs: 12_000,
        },
        investigateRun,
      ],
    })

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Addressing status check findings: Running",
        status: "RUNNING",
        durationMs: 12_000 + 45_000,
      },
    ])
  })

  test("returns to Status checks when a later watch run follows investigate", () => {
    const workItem = workItemWith({
      state: "watch_pr_status_checks",
      stepRuns: [
        {
          ...investigateRun,
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:20:00.000Z"),
          executionDurationMs: 45_000,
        },
        {
          ...watchRun,
          id: "srun-watch-2",
          status: "queued",
          finishedAt: null,
          executionDurationMs: null,
        },
      ],
    })

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Status checks: Queued",
        status: "QUEUED",
        durationMs: 45_000,
      },
    ])
    expect(workItemStateLabel(workItem)).toBe("Status checks")
  })

  test("standalone investigate state label reads Addressing status check findings", () => {
    expect(
      workItemStateLabel(
        workItemWith({
          state: "investigate_pr_status_checks",
          stepRuns: [investigateRun],
        }),
      ),
    ).toBe("Addressing status check findings")
  })

  test.each([
    ["green", "Reviewing PR feedback"],
    ["red", "Addressing status check findings"],
    [null, "Addressing status check findings"],
  ] as const)("words a %s handoff as %s", (handoff, label) => {
    const inProgress = workItemWith({
      state: "investigate_pr_status_checks",
      pendingStatusCheckHandoff: handoff,
      stepRuns: [investigateRun],
    })
    expect(workItemStateLabel(inProgress)).toBe(label)
    expect(lifecycleLabels(inProgress)[0]?.label).toBe(`${label}: Running`)

    const handled = workItemWith({
      state: "decide_pr_merge",
      stepRuns: [
        {
          ...investigateRun,
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:38:36.000Z"),
          statusCheckHandoff: handoff,
        },
      ],
    })
    expect(lifecycleLabels(handled)[0]?.label).toBe(`${label}: Succeeded`)
  })

  test("keeps handled investigations in history once a later watch follows", () => {
    const succeeded = {
      status: "succeeded" as const,
      finishedAt: new Date("2026-07-14T08:20:00.000Z"),
    }
    const workItem = workItemWith({
      state: "watch_pr_status_checks",
      stepRuns: [
        { ...watchRun, ...succeeded },
        { ...investigateRun, ...succeeded, statusCheckHandoff: "red" },
        { ...watchRun, ...succeeded },
        { ...investigateRun, ...succeeded, statusCheckHandoff: "green" },
        { ...investigateRun, ...succeeded, statusCheckHandoff: "green" },
        watchRun,
      ],
    })
    const labels = lifecycleLabels(workItem)
    expect(labels.map(({ label }) => label)).toEqual([
      "Addressing status check findings: Succeeded",
      "Reviewing PR feedback: Succeeded",
      "Status checks: Running",
    ])
    // Only the latest chip carries the phase total, so lane sums stay correct.
    expect(labels.map(({ durationMs }) => durationMs)).toEqual([
      null,
      null,
      3 * 12_000 + 3 * 45_000,
    ])
  })

  test("does not repeat the wording of a running investigation", () => {
    const workItem = workItemWith({
      state: "investigate_pr_status_checks",
      pendingStatusCheckHandoff: "green",
      stepRuns: [
        {
          ...investigateRun,
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:20:00.000Z"),
          statusCheckHandoff: "green",
        },
        investigateRun,
      ],
    })
    expect(lifecycleLabels(workItem).map(({ label }) => label)).toEqual([
      "Reviewing PR feedback: Running",
    ])
  })

  test("keeps the wording for a paused investigation whose results are handled", () => {
    expect(
      workItemStateLabel(
        workItemWith({
          state: "investigate_pr_status_checks",
          paused: true,
          stepRuns: [
            {
              ...investigateRun,
              status: "succeeded",
              finishedAt: new Date("2026-07-14T08:20:00.000Z"),
              statusCheckHandoff: "green",
            },
          ],
        }),
      ),
    ).toBe("Reviewing PR feedback")
  })

  test("does not apply unhandled results to a finished investigation", () => {
    const workItem = workItemWith({
      state: "decide_pr_merge",
      pendingStatusCheckHandoff: "green",
      stepRuns: [
        {
          ...investigateRun,
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:38:36.000Z"),
        },
      ],
    })
    expect(lifecycleLabels(workItem)[0]?.label).toBe(
      "Addressing status check findings: Succeeded",
    )
  })

  test("keeps postponed history on Status checks when latest run is investigate", () => {
    const postponedUntil = new Date("2026-08-07T12:00:00.000Z")
    const workItem = workItemWith({
      state: "investigate_pr_status_checks",
      stepRuns: [
        {
          ...watchRun,
          status: "postponed",
          finishedAt: new Date("2026-08-07T11:00:00.000Z"),
          postponedUntil,
          executionDurationMs: 2_315_000,
        },
        investigateRun,
      ],
    })

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Status checks: Postponed (1 prior attempt)",
        status: "POSTPONED",
        durationMs: null,
      },
      {
        phase: "GITHUB_STATUS_CHECKS",
        label: "Addressing status check findings: Running",
        status: "RUNNING",
        durationMs: 2_315_000 + 45_000,
      },
    ])
  })
})

describe("lifecycleLabels cumulative duration", () => {
  test("keeps Review duration after Needs Human when retry is running", () => {
    const priorReviewMs = 2_315_000
    const currentAttemptMs = 90_000
    const workItem = {
      ...baseWorkItem,
      state: "review",
      stepRuns: [
        {
          ...baseStepRun,
          id: "srun-review-1",
          status: "succeeded" as const,
          executionDurationMs: priorReviewMs,
          finishedAt: new Date("2026-07-14T08:38:36.000Z"),
        },
        {
          ...baseStepRun,
          id: "srun-review-2",
          status: "running" as const,
          startedAt: new Date("2026-07-14T09:00:00.000Z"),
          finishedAt: null,
          executionDurationMs: currentAttemptMs,
        },
      ],
    } as WorkItemRecord

    const labels = lifecycleLabels(workItem)
    expect(labels).toEqual([
      {
        phase: "REVIEW",
        label: "Review: reviewing",
        status: "RUNNING",
        durationMs: priorReviewMs + currentAttemptMs,
      },
    ])
  })

  test("preserves prior Review duration while a retry is still queued", () => {
    const priorReviewMs = 2_315_000
    const workItem = {
      ...baseWorkItem,
      state: "needs_human",
      stepRuns: [
        {
          ...baseStepRun,
          id: "srun-review-1",
          status: "succeeded" as const,
          executionDurationMs: priorReviewMs,
        },
      ],
    } as WorkItemRecord

    // Needs Human handoff: label shows NEEDS_HUMAN with prior duration retained.
    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "REVIEW",
        label: "Review: Needs human",
        status: "NEEDS_HUMAN",
        durationMs: priorReviewMs,
      },
    ])

    const retriedQueued = {
      ...workItem,
      state: "review",
      stepRuns: [
        ...workItem.stepRuns,
        {
          ...baseStepRun,
          id: "srun-review-2",
          status: "queued" as const,
          startedAt: null,
          finishedAt: null,
          executionDurationMs: null,
          queueWaitMs: 0,
        },
      ],
    } as WorkItemRecord

    expect(lifecycleLabels(retriedQueued)).toEqual([
      {
        phase: "REVIEW",
        label: "Review: Queued",
        status: "QUEUED",
        durationMs: priorReviewMs,
      },
    ])
  })

  test("applies the same cumulative timing to other retryable steps", () => {
    const firstAttemptMs = 120_000
    const secondAttemptMs = 30_000
    const workItem = {
      ...baseWorkItem,
      state: "implement",
      stepRuns: [
        {
          ...baseStepRun,
          id: "srun-impl-1",
          step: "implement" as const,
          status: "failed" as const,
          executionDurationMs: firstAttemptMs,
          finishedAt: new Date("2026-07-14T08:02:00.000Z"),
        },
        {
          ...baseStepRun,
          id: "srun-impl-2",
          step: "implement" as const,
          status: "interrupted" as const,
          executionDurationMs: 60_000,
          finishedAt: new Date("2026-07-14T08:04:00.000Z"),
        },
        {
          ...baseStepRun,
          id: "srun-impl-3",
          step: "implement" as const,
          status: "running" as const,
          startedAt: new Date("2026-07-14T08:05:00.000Z"),
          finishedAt: null,
          executionDurationMs: secondAttemptMs,
        },
      ],
    } as WorkItemRecord

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "IMPLEMENT",
        label: "Build: Running",
        status: "RUNNING",
        durationMs: firstAttemptMs + 60_000 + secondAttemptMs,
      },
    ])
  })

  test("starts a first attempt at 0s with no prior runs", () => {
    const workItem = {
      ...baseWorkItem,
      state: "implement",
      stepRuns: [
        {
          ...baseStepRun,
          id: "srun-impl-1",
          step: "implement" as const,
          status: "running" as const,
          startedAt: new Date("2026-07-14T08:00:01.000Z"),
          finishedAt: null,
          executionDurationMs: 0,
        },
      ],
    } as WorkItemRecord

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "IMPLEMENT",
        label: "Build: Running",
        status: "RUNNING",
        durationMs: 0,
      },
    ])
  })

  test("does not blend durations across different lifecycle phases", () => {
    const workItem = {
      ...baseWorkItem,
      state: "review",
      stepRuns: [
        {
          ...baseStepRun,
          id: "srun-impl-1",
          step: "implement" as const,
          status: "succeeded" as const,
          executionDurationMs: 500_000,
        },
        {
          ...baseStepRun,
          id: "srun-review-1",
          step: "review" as const,
          status: "running" as const,
          finishedAt: null,
          executionDurationMs: 10_000,
        },
      ],
    } as WorkItemRecord

    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "IMPLEMENT",
        label: "Build: Succeeded",
        status: "SUCCEEDED",
        durationMs: 500_000,
      },
      {
        phase: "REVIEW",
        label: "Review: reviewing",
        status: "RUNNING",
        durationMs: 10_000,
      },
    ])
  })
})

describe("Commit running subphases", () => {
  const runningCommit = (
    reasonCode: string,
    reasonMessage: string,
  ): WorkItemRecord =>
    workItemWith({
      state: "commit",
      stepRuns: [
        {
          ...baseStepRun,
          step: "commit",
          status: "running",
          finishedAt: null,
          reasonCode,
          reasonMessage,
        },
      ],
    })

  test("surfaces generating publication copy as the live status message", () => {
    const workItem = runningCommit(
      STEP_RUN_REASON.copyGeneration,
      COMMIT_COPY_GENERATION_MESSAGE,
    )
    expect(workItemStatus(workItem)).toBe("running")
    expect(workItemStatusMessage(workItem)).toBe(COMMIT_COPY_GENERATION_MESSAGE)
    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "COMMIT",
        label: "Commit: Running",
        status: "RUNNING",
        durationMs: 2_315_000,
      },
    ])
  })

  test("surfaces running commit hooks as the live status message", () => {
    const workItem = runningCommit(
      STEP_RUN_REASON.commitHooks,
      COMMIT_HOOKS_MESSAGE,
    )
    expect(workItemStatusMessage(workItem)).toBe(COMMIT_HOOKS_MESSAGE)
  })

  test("surfaces repairing failed commit as the live status message", () => {
    const workItem = runningCommit(
      STEP_RUN_REASON.commitRepair,
      COMMIT_REPAIR_MESSAGE,
    )
    expect(workItemStatusMessage(workItem)).toBe(COMMIT_REPAIR_MESSAGE)
  })

  test("lets waiting for an Agent Turn slot take precedence over a Commit subphase", () => {
    const workItem = runningCommit(
      STEP_RUN_REASON.waitingForAgentTurn,
      WAITING_FOR_AGENT_TURN_MESSAGE,
      WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
    )
    expect(workItemStatus(workItem)).toBe("queued")
    expect(workItemStatusMessage(workItem)).toBe(WAITING_FOR_AGENT_TURN_MESSAGE)
    expect(lifecycleLabels(workItem)).toEqual([
      {
        phase: "COMMIT",
        label: "Commit: Queued",
        status: "QUEUED",
        durationMs: 2_315_000,
      },
    ])
  })
})

describe("workItemLatestStepRunDetail", () => {
  test("returns null when the latest Step Run has no persisted detail", () => {
    expect(workItemLatestStepRunDetail(baseWorkItem)).toBeNull()
  })

  test("parses the latest Step Run cause chain for operator display", () => {
    const failed = workItemWith({
      state: "implement",
      stepRuns: [
        {
          ...baseStepRun,
          step: "implement",
          status: "failed",
          reasonCode: "handler_failed",
          reasonMessage: 'Executable not found in $PATH: "claude"',
          reasonDetail: JSON.stringify({
            causeChain: [
              {
                name: "Error",
                code: "ENOENT",
                message: 'ENOENT: Executable not found in $PATH: "claude"',
              },
            ],
            code: "ENOENT",
          }),
        },
      ],
    })

    expect(workItemLatestStepRunDetail(failed)).toEqual({
      causeChain: [
        {
          name: "Error",
          code: "ENOENT",
          message: 'ENOENT: Executable not found in $PATH: "claude"',
        },
      ],
      code: "ENOENT",
    })
  })
})

describe("operator Retry eligibility and latest Step Run reason", () => {
  const implementFailedWithDetail = workItemWith({
    state: "implement",
    stepRuns: [
      {
        ...baseStepRun,
        step: "implement",
        status: "failed",
        reasonCode: "handler_failed",
        reasonMessage: "Claude Code failed to implement the Work Item issue",
        reasonDetail: JSON.stringify({
          causeChain: [
            {
              name: "ImplementOpenCodeError",
              message: "Claude Code failed to implement the Work Item issue",
            },
            {
              name: "Error",
              code: "ENOENT",
              message: 'ENOENT: Executable not found in $PATH: "claude"',
            },
          ],
          code: "ENOENT",
        }),
      },
    ],
  })

  const terminalIssueNotOpen = workItemWith({
    state: "failed",
    failureCode: "issue_not_open",
    failureMessage: "Issue is not open",
    stepRuns: [
      {
        ...baseStepRun,
        step: "close_issue",
        status: "failed",
        reasonCode: "issue_not_open",
        reasonMessage: "Issue is not open",
        reasonDetail: null,
      },
    ],
  })

  const retryableNeedsHuman = workItemWith({
    state: "needs_human",
    failureCode: "needs_human",
    failureMessage: "Human must review findings",
    stepRuns: [
      {
        ...baseStepRun,
        step: "review",
        status: "succeeded",
        reasonCode: "review_accepted",
        reasonMessage: "Human must review findings",
        reasonDetail: null,
      },
    ],
  })

  const interruptedWithoutDetail = workItemWith({
    state: "implement",
    stepRuns: [
      {
        ...baseStepRun,
        step: "implement",
        status: "interrupted",
        reasonCode: "interrupted",
        reasonMessage:
          "Lifecycle Step was interrupted before an outcome could be established",
        reasonDetail: null,
      },
    ],
  })

  test("Forge HTTP 401/403 Step Run is not retryable, including Autonomous Retry", () => {
    const mergePrAuthRejected = workItemWith({
      state: "merge_pr",
      stepRuns: [
        {
          ...baseStepRun,
          step: "merge_pr",
          status: "failed",
          reasonCode: STEP_RUN_REASON.forgeAuthRejected,
          reasonMessage:
            "Failed to merge pull request 42 for acme/widgets: HTTP 401 Unauthorized",
          reasonDetail: null,
        },
      ],
    })
    expect(workItemCanRetry(mergePrAuthRejected)).toBe(false)
    expect(workItemCanAutonomousRetry(mergePrAuthRejected)).toBe(false)
    expect(workItemLatestStepRunReason(mergePrAuthRejected)).toEqual({
      code: "forge_auth_rejected",
      message:
        "Failed to merge pull request 42 for acme/widgets: HTTP 401 Unauthorized",
      retryAt: null,
      detail: null,
    })
  })

  test("retryable failed Step Run keeps canRetry and structured reason with detail", () => {
    expect(workItemCanRetry(implementFailedWithDetail)).toBe(true)
    expect(workItemStatus(implementFailedWithDetail)).toBe("failed")
    expect(workItemLatestStepRunReason(implementFailedWithDetail)).toEqual({
      code: "handler_failed",
      message: "Claude Code failed to implement the Work Item issue",
      retryAt: null,
      detail: {
        causeChain: [
          {
            name: "ImplementOpenCodeError",
            message: "Claude Code failed to implement the Work Item issue",
          },
          {
            name: "Error",
            code: "ENOENT",
            message: 'ENOENT: Executable not found in $PATH: "claude"',
          },
        ],
        code: "ENOENT",
      },
    })
  })

  test("non-retryable terminal failure stays distinguishable from a retryable Step Run", () => {
    expect(workItemCanRetry(terminalIssueNotOpen)).toBe(false)
    expect(workItemStatus(terminalIssueNotOpen)).toBe("failed")
    expect(workItemLatestStepRunReason(terminalIssueNotOpen)).toEqual({
      code: "issue_not_open",
      message: "Issue is not open",
      detail: null,
      retryAt: null,
    })
  })

  test("Decision needed is Attention copy with Resume, not Retry", () => {
    const request =
      "**Choose:**\n\n1. Grant `write`.\n   - Once only.\n2. Decline."
    const decisionNeeded = workItemWith({
      state: "needs_human",
      failureCode: "decision_needed",
      failureMessage: request,
      stepRuns: [
        {
          ...baseStepRun,
          step: "implement",
          status: "succeeded",
          reasonCode: STEP_RUN_REASON.decisionNeeded,
          reasonMessage: request,
        },
      ],
    })
    expect(workItemCanRetry(decisionNeeded)).toBe(false)
    expect(workItemCanResume(decisionNeeded)).toBe(true)
    expect(workItemDecisionRequest(decisionNeeded)).toBe(request)
    expect(workItemStatusLabel(decisionNeeded)).toBe("Decision needed")
    expect(workItemStateLabel(decisionNeeded)).toBe("Decision needed")
    expect(workItemStatusMessage(decisionNeeded)).toBe(request)
    expect(
      workItemCanResume({
        ...decisionNeeded,
        stepRuns: [
          ...decisionNeeded.stepRuns,
          {
            ...baseStepRun,
            id: "srun-running",
            step: "implement",
            status: "running",
            reasonCode: null,
          },
        ],
      }),
    ).toBe(false)
  })

  test("a persisted Decide PR Merge handoff exposes Resume, not Retry", () => {
    const mergeHandoff = workItemWith({
      state: "needs_human",
      failureCode: "needs_human",
      failureMessage:
        "Merge would trigger production deployment despite issue #948’s deployment freeze",
      sessionId: "ses_e36fb3ecfffeh54NP6LygR24Ce",
      pullRequestNumber: 952,
      stepRuns: [
        {
          ...baseStepRun,
          step: "decide_pr_merge",
          status: "succeeded",
          reasonCode: null,
          reasonMessage: null,
        },
      ],
    })
    expect(workItemCanRetry(mergeHandoff)).toBe(false)
    expect(workItemCanResume(mergeHandoff)).toBe(true)
    expect(workItemDecisionRequest(mergeHandoff)).toBeNull()
    expect(workItemStatusMessage(mergeHandoff)).toContain("deployment freeze")
    expect(workItemStateLabel(mergeHandoff)).toBe("Needs human")
    expect(lifecycleLabels(mergeHandoff).at(-1)?.label).toBe(
      "Decide PR merge: Human review before merge",
    )
    expect(
      workItemCanResume({
        ...mergeHandoff,
        stepRuns: [
          ...mergeHandoff.stepRuns,
          {
            ...baseStepRun,
            id: "srun-running",
            step: "decide_pr_merge",
            status: "queued",
            reasonCode: null,
          },
        ],
      }),
    ).toBe(false)
    expect(
      workItemCanResume({
        ...mergeHandoff,
        failureCode: "issue_closing_pull_request_unowned",
      }),
    ).toBe(false)
    expect(
      workItemCanResume({
        ...mergeHandoff,
        stepRuns: [
          {
            ...baseStepRun,
            step: "merge_pr",
            status: "succeeded",
            reasonCode: null,
          },
        ],
      }),
    ).toBe(false)
  })

  test("retryable Needs Human handoff exposes canRetry and the latest Step Run reason", () => {
    expect(workItemCanRetry(retryableNeedsHuman)).toBe(true)
    expect(
      workItemCanRetry({
        ...retryableNeedsHuman,
        paused: true,
      }),
    ).toBe(true)
    expect(
      workItemCanAutonomousRetry({
        ...retryableNeedsHuman,
        paused: true,
      }),
    ).toBe(false)
    expect(workItemStatus(retryableNeedsHuman)).toBe("needs_human")
    expect(workItemLatestStepRunReason(retryableNeedsHuman)).toEqual({
      code: "review_accepted",
      message: "Human must review findings",
      detail: null,
      retryAt: null,
    })
  })

  test("missing-check Needs Human handoff is retryable", () => {
    const missingChecks = workItemWith({
      state: "needs_human",
      failureCode: "needs_human",
      failureMessage:
        "No status checks were reported for this pull request by the check-start deadline.",
      stepRuns: [
        {
          ...baseStepRun,
          step: "watch_pr_status_checks",
          status: "succeeded",
          reasonCode: "missing_successful_checks",
          reasonMessage:
            "No status checks were reported for this pull request by the check-start deadline.",
        },
      ],
    })
    expect(workItemCanRetry(missingChecks)).toBe(true)
    expect(
      workItemCanRetry({
        ...missingChecks,
        paused: true,
      }),
    ).toBe(true)
    expect(
      workItemCanAutonomousRetry({
        ...missingChecks,
        paused: true,
      }),
    ).toBe(false)
    expect(workItemLatestStepRunReason(missingChecks)).toEqual({
      code: "missing_successful_checks",
      message:
        "No status checks were reported for this pull request by the check-start deadline.",
      detail: null,
      retryAt: null,
    })
  })

  test("unavailable persisted detail stays null without inventing a cause chain", () => {
    expect(workItemCanRetry(interruptedWithoutDetail)).toBe(true)
    expect(workItemLatestStepRunReason(interruptedWithoutDetail)).toEqual({
      code: "interrupted",
      message:
        "Lifecycle Step was interrupted before an outcome could be established",
      detail: null,
      retryAt: null,
    })
  })

  test("returns null latest Step Run reason when no Step Run exists", () => {
    expect(
      workItemLatestStepRunReason(workItemWith({ stepRuns: [] })),
    ).toBeNull()
  })

  test("exposes a persisted provider hold on latestStepRunReason without clearing canRetry", () => {
    const retryAt = "2026-08-15T13:00:00.000Z"
    const held = workItemWith({
      state: "implement",
      stepRuns: [
        {
          ...baseStepRun,
          status: "failed",
          reasonCode: "handler_failed",
          reasonMessage: "rate limited",
          reasonDetail: JSON.stringify({
            causeChain: [{ message: "Too Many Requests" }],
            retryAt,
          }),
        },
        {
          ...baseStepRun,
          id: "srun-01J00000000000000000000001",
          status: "failed",
          reasonCode: "handler_failed",
          reasonMessage: "rate limited again",
          reasonDetail: JSON.stringify({
            causeChain: [{ message: "Too Many Requests" }],
            retryAt,
          }),
        },
      ],
    })
    expect(workItemCanRetry(held)).toBe(true)
    expect(workItemLatestStepRunReason(held)).toEqual({
      code: "handler_failed",
      message: "rate limited again",
      retryAt,
      detail: {
        causeChain: [{ message: "Too Many Requests" }],
        retryAt,
      },
    })
  })

  test("scheduled provider recovery is a waiting hold, not a manual failure", () => {
    const waiting = workItemWith({
      state: "investigate_pr_status_checks",
      stepRuns: [
        {
          ...baseStepRun,
          step: "investigate_pr_status_checks",
          status: "failed",
          reasonCode: "transient_provider_error",
          reasonMessage:
            "Selected model is at capacity. Please try a different model.",
        },
      ],
    })
    const episode = {
      status: "scheduled" as const,
      lifecycleStep: "investigate_pr_status_checks",
      providerId: "openai",
      providerLabel: "OpenAI",
      model: "gpt-5.5",
      providerCode: "server_overloaded",
      reasonMessage:
        "Selected model is at capacity. Please try a different model.",
      episodeStartedAt: Date.parse("2026-10-19T11:48:00.000Z"),
      attemptCount: 3,
      nextAttemptAt: Date.parse("2026-10-19T12:04:00.000Z"),
      escalated: false,
      exhaustedAt: null,
    }
    expect(workItemStatus(waiting, episode)).toBe("waiting_for_provider")
    expect(workItemStatusLabel(waiting, episode)).toBe("Waiting for provider")
    expect(workItemCanRetry(waiting)).toBe(true)
    expect(workItemStatus(waiting, null)).toBe("failed")
  })

  test("permanent billing failures stay failed without a provider countdown", () => {
    const billing = workItemWith({
      state: "implement",
      stepRuns: [
        {
          ...baseStepRun,
          step: "implement",
          status: "failed",
          reasonCode: "handler_failed",
          reasonMessage: "Billing is not active for this account.",
        },
      ],
    })
    expect(workItemStatus(billing, null)).toBe("failed")
    expect(workItemStatusLabel(billing, null)).toBe("Failed")
    expect(workItemStatusMessage(billing, { providerRecovery: null })).toBe(
      "Billing is not active for this account.",
    )
  })

  test("exhausted recovery is an actionable stop, and pause hides the countdown", () => {
    const stopped = workItemWith({
      state: "implement",
      stepRuns: [
        {
          ...baseStepRun,
          step: "implement",
          status: "failed",
          reasonCode: "provider_recovery_exhausted",
          reasonMessage: "capacity",
        },
      ],
    })
    const exhausted = {
      status: "exhausted" as const,
      lifecycleStep: "implement",
      providerId: null,
      providerLabel: null,
      model: "gpt-5.5",
      providerCode: "server_overloaded",
      reasonMessage: "capacity",
      episodeStartedAt: 0,
      attemptCount: 4,
      nextAttemptAt: null,
      escalated: true,
      exhaustedAt: 1,
    }
    expect(workItemStatus(stopped, exhausted)).toBe("failed")
    expect(workItemStatusLabel(stopped, exhausted)).toBe("Recovery stopped")
    expect(workItemCanRetry(stopped)).toBe(true)
    expect(
      workItemStatus(
        { ...stopped, paused: true },
        { ...exhausted, status: "cancelled" },
      ),
    ).toBe("needs_human_review")
  })
})
