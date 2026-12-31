import { renderToStaticMarkup } from "react-dom/server"
import { CompletedWorkItemRow } from "../src/completed-work-item-row.js"
import type { WorkItem } from "../src/home-page-content.js"
import { describe, expect, test } from "bun:test"

const specUrl = "https://linear.app/acme/issue/BER-187/spec"
const commentUrl = `${specUrl}#comment-abc123`

const completed = {
  id: "wi-01J00000000000000000000000",
  repositoryId: "repo-1",
  origin: "SPEC_VALIDATION",
  issueNumber: null,
  ciRepairDefaultBranch: null,
  ciRepairHeadSha: null,
  ciRepairFailingRuns: [],
  issueSource: {
    tracker: "linear",
    nativeId: "native-187",
    displayId: "BER-187",
    url: specUrl,
  },
  issueTitle: "Validate the Spec",
  pullRequestNumber: null,
  agentBackend: { id: "opencode", label: "OpenCode" },
  remote: false,
  executionProfile: null,
  mergeMode: "ORDINARY",
  mergePolicy: null,
  pauseBeforeStep: null,
  providerRecovery: null,
  canResume: false,
  decisionRequest: null,
  specWaiverDecision: null,
  state: "COMPLETE",
  stateLabel: "Complete",
  status: "COMPLETE",
  statusLabel: "Complete",
  statusMessage: null,
  latestStepRunDetail: null,
  postponedUntil: null,
  paused: false,
  hasActiveStepRun: false,
  canRetry: false,
  isTerminal: true,
  failureCode: null,
  sessionId: null,
  worktreePath: null,
  completionSummary: null,
  createdAt: "2026-08-07T11:00:00.000Z",
  stateReadyAt: "2026-08-07T11:30:00.000Z",
  lifecycleLabels: [],
  ciRepair: { canAuthorize: false, active: null, history: [] },
} satisfies WorkItem

const render = (overrides: Partial<WorkItem>) =>
  renderToStaticMarkup(
    <CompletedWorkItemRow
      workItem={{ ...completed, ...overrides }}
      repository={undefined}
      issue={undefined}
      onOpenSession={() => {}}
    />,
  )

const longFindings = [
  ...Array.from({ length: 30 }, (_, index) =>
    [
      `### ${index < 28 ? "MET" : "UNMET"} — Requirement ${index}`,
      `Requirement: \`requirement-${index}\` (local)`,
      `- delivery (local): ${"observed evidence ".repeat(20)}`,
    ].join("\n\n"),
  ),
  "Follow-up tickets:\n- [fix: route](<https://linear.app/acme/issue/BER-200/fix>)",
].join("\n\n")
const counts = "28 met · 2 unmet · 1 follow-up"

describe("CompletedWorkItemRow Spec Validation", () => {
  test("shows counts and the report comment instead of a long report", () => {
    const html = render({
      completionSummary: `Report: ${commentUrl}\n\nSpec: ${specUrl}\n\n${longFindings}`,
    })

    expect(html).toContain(counts)
    expect(html).toContain(`href="${commentUrl}"`)
    expect(html).toContain("View full report on Linear ↗")
    expect(html).not.toContain("observed evidence")
    expect(html).not.toContain("<details")
  })

  test("falls back to the Spec link for older records", () => {
    const html = render({
      issueSource: null,
      completionSummary: `Spec: ${specUrl}\n\n${longFindings}`,
    })

    expect(html).toContain(counts)
    expect(html).toContain(`href="${specUrl}"`)
    expect(html).toContain("View full report on Linear ↗")
    expect(html).not.toContain("observed evidence")
  })

  test("collapses the full findings when there is no link", () => {
    const html = render({ completionSummary: longFindings })

    expect(html).toContain(counts)
    expect(html).not.toContain("View full report")
    const [visible, disclosed] = html.split("<details")
    expect(visible).not.toContain("observed evidence")
    expect(disclosed).not.toMatch(/^[^>]*\bopen\b/)
    expect(disclosed).toContain("Full findings</summary>")
    expect(disclosed).toContain("Requirement 29")
    // Opening it must not stretch the row either.
    expect(disclosed).toMatch(/max-h-\S+ overflow-y-auto/)
    // Keyboard users can focus the box to scroll it.
    expect(disclosed).toMatch(/<section[^>]*tabindex="0"/i)
  })

  test("clamps a report with neither a link nor counts", () => {
    const html = render({
      completionSummary: "Unstructured finding.\n".repeat(200),
    })

    const [visible, disclosed] = html.split("<details")
    expect(visible).toContain("line-clamp-3")
    expect(disclosed).toContain("Unstructured finding.")
  })

  test("keeps no-change summaries and ordinary completions unchanged", () => {
    const noChange = render({
      origin: "ISSUE",
      completionSummary: "Already covered.",
    })
    expect(noChange).toContain("“Already covered.”")
    expect(noChange).toContain("No change")

    const ordinary = render({ origin: "ISSUE", pullRequestNumber: 17 })
    for (const html of [noChange, ordinary]) {
      expect(html).not.toContain("Spec validation findings")
      expect(html).not.toContain("<details")
    }
  })
})
