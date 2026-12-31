import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Window } from "happy-dom"
import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import {
  type WorkItem,
  WorkItemLifecycleStatus,
} from "../src/home-page-content.js"
import { PipelineTicket } from "../src/kanban-board.js"
import { ui } from "../src/ui.js"
import { describe, expect, spyOn, test } from "bun:test"

const waitingForGitHubWorkItem = {
  id: "wi-01J00000000000000000000000",
  repositoryId: "repo-1",
  origin: "ISSUE",
  issueNumber: 874,
  ciRepairDefaultBranch: null,
  ciRepairHeadSha: null,
  ciRepairFailingRuns: [],
  issueSource: {
    tracker: "github",
    nativeId: "874",
    displayId: "874",
    url: "https://github.com/acme/widgets/issues/874",
  },
  issueTitle: "Model Postponed Step Runs and Waiting for GitHub",
  pullRequestNumber: 42,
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
  state: "WATCH_PR_STATUS_CHECKS",
  stateLabel: "Status checks",
  status: "WAITING_FOR_GITHUB",
  statusLabel: "Waiting for GitHub",
  statusMessage: "Waiting for GitHub until 2026-08-07T12:00:00.000Z",
  latestStepRunDetail: null,
  postponedUntil: "2026-08-07T12:00:00.000Z",
  paused: false,
  hasActiveStepRun: false,
  canRetry: false,
  isTerminal: false,
  failureCode: null,
  sessionId: null,
  worktreePath: null,
  completionSummary: null,
  createdAt: "2026-08-07T11:00:00.000Z",
  stateReadyAt: "2026-08-07T11:00:00.000Z",
  lifecycleLabels: [
    {
      phase: "GITHUB_STATUS_CHECKS",
      label: "Status checks: Postponed",
      status: "POSTPONED",
      durationMs: 0,
    },
  ],
  ciRepair: {
    canAuthorize: false,
    active: null,
    history: [],
  },
} satisfies WorkItem

describe("WorkItemLifecycleStatus", () => {
  test("idle tickets only wake when their age changes and pause in hidden tabs", async () => {
    const client = new QueryClient()
    const intervals = spyOn(globalThis, "setInterval")
    const timeouts = spyOn(globalThis, "setTimeout")
    const clear = spyOn(globalThis, "clearTimeout")
    const now = spyOn(Date, "now").mockReturnValue(
      Date.parse("2026-08-07T11:45:20Z"),
    )
    try {
      await renderInDom(
        <QueryClientProvider client={client}>
          <WorkItemLifecycleStatus
            compact
            workItem={waitingForGitHubWorkItem}
          />
        </QueryClientProvider>,
        (card) => {
          expect(card.textContent).toContain("Started 45 min ago")
          expect(intervals.mock.calls.some(([, ms]) => ms === 1000)).toBe(false)
          const tick = timeouts.mock.calls.findIndex(([, ms]) => ms === 40_000)
          expect(tick).toBeGreaterThanOrEqual(0)
          const doc = card.ownerDocument
          const view = doc.defaultView
          if (!view) throw new Error("Ticket has no window")
          Object.defineProperty(doc, "visibilityState", {
            configurable: true,
            value: "hidden",
          })
          doc.dispatchEvent(new view.Event("visibilitychange"))
          expect(clear).toHaveBeenCalledWith(timeouts.mock.results[tick]?.value)
          now.mockReturnValue(Date.parse("2026-08-07T13:00:00Z"))
          Object.defineProperty(doc, "visibilityState", { value: "visible" })
          flushSync(() => {
            doc.dispatchEvent(new view.Event("visibilitychange"))
          })
          expect(card.textContent).toContain("Started 2 hours ago")
        },
      )
    } finally {
      now.mockRestore()
      clear.mockRestore()
      timeouts.mockRestore()
      intervals.mockRestore()
      client.clear()
    }
  })

  test("a running step still updates its duration every second", async () => {
    const client = new QueryClient()
    const timers = spyOn(globalThis, "setTimeout")
    try {
      await renderInDom(
        <QueryClientProvider client={client}>
          <WorkItemLifecycleStatus
            compact
            workItem={{
              ...waitingForGitHubWorkItem,
              status: "RUNNING",
              lifecycleLabels: [
                {
                  phase: "REVIEW",
                  label: "Review: Running",
                  status: "RUNNING",
                  durationMs: 1_000,
                },
              ],
            }}
          />
        </QueryClientProvider>,
        () => {
          expect(timers.mock.calls.some(([, ms]) => ms === 1000)).toBe(true)
        },
      )
    } finally {
      timers.mockRestore()
      client.clear()
    }
  })

  test("Resume shows a server refusal on the still-visible ticket", async () => {
    const client = new QueryClient()
    const request = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ errors: [{ message: "Decision already resolved" }] }),
    )
    try {
      await renderInDom(
        <QueryClientProvider client={client}>
          <WorkItemLifecycleStatus
            compact
            workItem={{
              ...waitingForGitHubWorkItem,
              state: "NEEDS_HUMAN",
              status: "NEEDS_HUMAN",
              canResume: true,
              failureCode: "decision_needed",
            }}
          />
        </QueryClientProvider>,
        async (card) => {
          const resume = [...card.querySelectorAll("button")].find(
            (button) => button.textContent === "Resume",
          )
          if (!resume) throw Error("Missing Resume")
          resume.click()
          for (let i = 0; i < 100 && !card.querySelector('[role="alert"]'); i++)
            await Bun.sleep(10)
          expect(request.mock.calls[0]?.[1]?.body).toContain("resumeWorkItem")
          expect(card.querySelector('[role="alert"]')?.textContent).toContain(
            "Decision already resolved",
          )
        },
      )
    } finally {
      request.mockRestore()
      client.clear()
    }
  })

  test("shows what a waiting Review will do and which limit it waits for", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus
          compact
          workItem={{
            ...waitingForGitHubWorkItem,
            state: "REVIEW",
            stateLabel: "Review",
            status: "QUEUED",
            statusLabel: "Queued",
            statusMessage: "Waiting for local machine concurrency",
            postponedUntil: null,
            hasActiveStepRun: true,
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: Waiting to apply findings",
                status: "QUEUED",
                durationMs: 120_000,
              },
            ],
          }}
        />
      </QueryClientProvider>,
    )
    expect(html).toContain("Review: Waiting to apply findings")
    expect(html).toContain("Waiting for local machine concurrency")
  })

  test("shows Decision needed and Resume without an answer form or Retry", () => {
    const request = [
      "**High finding fixed.** The regression test passed.",
      "",
      "**Medium finding remains open.** Verification requires `ssm:PutParameter`.",
      "",
      "Please authorize one option:",
      "",
      "1. **Recommended:** Grant narrowly scoped access.",
      "2. Authorize a one-time write.",
      "",
      "No production changes were made.",
      "",
      '<img src="x" onerror="alert(1)">',
      "",
      "[unsafe](javascript:alert) ![pixel](https://example.org/pixel)",
    ].join("\n")
    const decisionNeeded = {
      ...waitingForGitHubWorkItem,
      state: "NEEDS_HUMAN",
      stateLabel: "Decision needed",
      status: "NEEDS_HUMAN",
      statusLabel: "Decision needed",
      statusMessage: request,
      canResume: true,
      canRetry: false,
      isTerminal: true,
      failureCode: "decision_needed",
      decisionRequest: request,
      sessionId: "ses_decision",
    } satisfies WorkItem
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={decisionNeeded} compact />
      </QueryClientProvider>,
    )
    expect(html).toContain("Decision needed")
    expect(html).toContain("<p><strong>High finding fixed.</strong>")
    expect(html).toContain("<p><strong>Medium finding remains open.</strong>")
    expect(html).toContain("<code>ssm:PutParameter</code>")
    expect(html).toContain("<ol>")
    expect(html).toContain("<li><strong>Recommended:</strong>")
    expect(html).toContain("<li>Authorize a one-time write.</li>")
    expect(html).toContain("<p>No production changes were made.</p>")
    expect(html).not.toContain("<img")
    expect(html).not.toContain("onerror")
    expect(html).not.toContain("javascript:")
    expect(html).toContain(">Resume<")
    expect(html).not.toContain(">Retry<")
    expect(html).not.toContain("<textarea")
    expect(html).not.toContain("Approve")
  })

  test("shows Resume for a Decide PR Merge handoff without Retry or an answer form", () => {
    const mergeHandoff = {
      ...waitingForGitHubWorkItem,
      state: "NEEDS_HUMAN",
      stateLabel: "Needs human",
      status: "NEEDS_HUMAN",
      statusLabel: "Needs human",
      statusMessage:
        "Merge would trigger production deployment despite the **deployment freeze**",
      canResume: true,
      canRetry: false,
      isTerminal: true,
      failureCode: "needs_human",
      decisionRequest: null,
      sessionId: "ses_merge_assessment",
    } satisfies WorkItem
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={mergeHandoff} compact />
      </QueryClientProvider>,
    )
    expect(html).toContain("**deployment freeze**")
    expect(html).toContain(">Resume<")
    expect(html).not.toContain(">Retry<")
    expect(html).not.toContain("<textarea")
    expect(html).not.toContain("Approve")
  })

  test("renders the GitHub hold, retry deadline, and Postponed history without Retry", () => {
    const queryClient = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <WorkItemLifecycleStatus workItem={waitingForGitHubWorkItem} compact />
      </QueryClientProvider>,
    )

    expect(html).toContain("Waiting for GitHub")
    expect(html).toContain("Waiting for GitHub until 2026-08-07T12:00:00.000Z")
    expect(html).toContain("Status checks: Postponed")
    expect(html).not.toContain(">Retry<")
    expect(html).not.toContain("Cause chain")
    expect(html).not.toContain("Explicit Work Item Execution Profile")
  })

  test("renders the CI retry wait without an active Build fill or poll timer", () => {
    const waitLabel = "Waiting for CI to finish"
    const explanation =
      "Failed jobs will be retried when the remaining jobs finish."
    const createdAt = new Date().toISOString()
    const renderWaitingCard = (durationMs: number) =>
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <PipelineTicket
            workItem={{
              ...waitingForGitHubWorkItem,
              origin: "CI_REPAIR",
              issueNumber: null,
              issueSource: null,
              issueTitle: "Repair CI on main",
              pullRequestNumber: null,
              state: "IMPLEMENT",
              stateLabel: "Build",
              status: "WAITING_FOR_CI_TO_FINISH",
              statusLabel: waitLabel,
              statusMessage: explanation,
              postponedUntil: null,
              hasActiveStepRun: true,
              createdAt,
              lifecycleLabels: [
                {
                  phase: "IMPLEMENT",
                  label: `Build: ${waitLabel}`,
                  status: "WAITING_FOR_CI_TO_FINISH",
                  durationMs,
                },
              ],
            }}
            laneId="build"
            repository={undefined}
            issue={undefined}
            onOpenSession={() => {}}
          />
        </QueryClientProvider>,
      )
    const html = renderWaitingCard(1_000)
    expect(html).toContain(`>${waitLabel}<`)
    expect(html).toContain(explanation)
    expect(html).toContain(`title="Build: ${waitLabel}"`)
    expect(html).toContain(ui.statusTagHold)
    expect(html).not.toContain("Build: Queued")
    expect(html).not.toContain(ui.legRun)
    expect(renderWaitingCard(30_000)).toBe(html)
  })

  test("keeps PR checks and the PR link visible while publication successes are in Build history", async () => {
    const investigating = {
      ...waitingForGitHubWorkItem,
      state: "INVESTIGATE_PR_STATUS_CHECKS",
      stateLabel: "Addressing status check findings",
      status: "RUNNING",
      statusLabel: "Running",
      statusMessage: null,
      postponedUntil: null,
      hasActiveStepRun: true,
      lifecycleLabels: [
        {
          phase: "IMPLEMENT",
          label: "Build: Succeeded",
          status: "SUCCEEDED",
          durationMs: 10_000,
        },
        {
          phase: "REVIEW",
          label: "Review: Succeeded",
          status: "SUCCEEDED",
          durationMs: 20_000,
        },
        {
          phase: "COMMIT",
          label: "Commit: Succeeded",
          status: "SUCCEEDED",
          durationMs: 23_000,
        },
        {
          phase: "CREATE_PR",
          label: "Create pr: Succeeded",
          status: "SUCCEEDED",
          durationMs: 21_000,
        },
        {
          phase: "GITHUB_STATUS_CHECKS",
          label: "Addressing status check findings: Running",
          status: "RUNNING",
          durationMs: 45_000,
        },
      ],
    } satisfies WorkItem
    const pullRequestUrl = "https://github.com/acme/widgets/pull/42"

    await renderInDom(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus
          workItem={investigating}
          compact
          collapseEarlierLanes
          pullRequestUrl={pullRequestUrl}
        />
      </QueryClientProvider>,
      (card) => {
        const summaries = [...card.querySelectorAll("button")].filter(
          (button) => button.hasAttribute("aria-expanded"),
        )
        const [build, review] = summaries
        expect(summaries.map((button) => button.textContent)).toEqual([
          "▸Build· 54s",
          "▸Review· 20s",
        ])
        expect(build?.getAttribute("aria-expanded")).toBe("false")
        expect(card.textContent).not.toContain("Commit: Succeeded")
        expect(card.textContent).not.toContain("Create pr: Succeeded")
        expect(card.textContent).not.toContain("Status checks")
        expect(card.textContent).not.toContain("Retry")
        expect(
          card.querySelector('[aria-label="Current lifecycle steps"]')
            ?.textContent,
        ).toContain("Addressing status check findings: Running")
        expect(
          card
            .querySelector('a[aria-label="Open pull request #42"]')
            ?.getAttribute("href"),
        ).toBe(pullRequestUrl)

        flushSync(() => build?.click())

        expect(build?.getAttribute("aria-expanded")).toBe("true")
        expect(build?.textContent).toBe("▾Build· 54s")
        expect(review?.getAttribute("aria-expanded")).toBe("false")
        expect(
          [
            ...card.querySelectorAll(
              '[aria-label="Build lifecycle steps"] li [title]',
            ),
          ].map((chip) => chip.getAttribute("title")),
        ).toEqual([
          "Build: Succeeded · 10s",
          "Commit: Succeeded · 23s",
          "Create pr: Succeeded · 21s",
        ])
      },
    )
  })

  test("shows an Explicit Work Item Execution Profile on Work Item detail", () => {
    const profiled = {
      ...waitingForGitHubWorkItem,
      executionProfile: {
        backend: { id: "opencode", label: "OpenCode" },
        buildModel: "big-pickle",
        buildThinkingLevel: "high",
        reviewSameAsBuild: true,
        reviewModel: "big-pickle",
        reviewThinkingLevel: "high",
      },
    } satisfies WorkItem
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={profiled} />
      </QueryClientProvider>,
    )
    expect(html).toContain("Explicit Work Item Execution Profile")
    expect(html).toContain("Build big-pickle · High")
    expect(html).toContain("Review Same as build")
  })

  test("hides the cause chain behind a collapsed disclosure on a failed card", () => {
    const failedWorkItem = {
      ...waitingForGitHubWorkItem,
      state: "IMPLEMENT",
      stateLabel: "Build",
      status: "FAILED",
      statusLabel: "Failed",
      statusMessage: 'Executable not found in $PATH: "claude"',
      postponedUntil: null,
      canRetry: true,
      latestStepRunDetail: {
        code: "ENOENT",
        causeChain: [
          {
            name: "Error",
            code: "ENOENT",
            message: 'ENOENT: Executable not found in $PATH: "claude"',
          },
        ],
      },
      lifecycleLabels: [
        {
          phase: "IMPLEMENT",
          label: "Build: Failed",
          status: "FAILED",
          durationMs: 1200,
        },
      ],
    } satisfies WorkItem

    const queryClient = new QueryClient()
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <WorkItemLifecycleStatus workItem={failedWorkItem} compact />
      </QueryClientProvider>,
    )

    expect(html).toContain("Executable not found in $PATH: &quot;claude&quot;")
    expect(html).toContain("Cause chain")
    expect(html).toContain("<details")
    expect(html).not.toMatch(/<details[^>]*\sopen/)
    expect(html).toContain("Error ENOENT")
    expect(html).toContain("Code: ENOENT")
  })

  test("renders identically labeled cause-chain links without a duplicate-key warning", async () => {
    const failedWorkItem = {
      ...waitingForGitHubWorkItem,
      state: "IMPLEMENT",
      stateLabel: "Build",
      status: "FAILED",
      statusLabel: "Failed",
      statusMessage: "Agent timed out",
      postponedUntil: null,
      canRetry: true,
      latestStepRunDetail: {
        code: "TIMEOUT",
        causeChain: [
          {
            name: "TimeoutError",
            code: "TIMEOUT",
            message: null,
          },
          {
            name: "TimeoutError",
            code: "TIMEOUT",
            message: null,
          },
        ],
      },
      lifecycleLabels: [
        {
          phase: "IMPLEMENT",
          label: "Build: Failed",
          status: "FAILED",
          durationMs: 1200,
        },
      ],
    } satisfies WorkItem

    const tree = (
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={failedWorkItem} compact />
      </QueryClientProvider>
    )
    const html = renderToStaticMarkup(tree)
    expect(html).toContain("Cause chain")
    expect(causeChainLabels(html)).toEqual([
      "TimeoutError TIMEOUT",
      "TimeoutError TIMEOUT",
    ])

    const warnings = await renderInDom(tree)
    expect(warnings.join("\n")).not.toMatch(
      /Encountered two children with the same key/,
    )
  })

  test("shows active and historical CI Gate Bypass without Skip CI, Force merge, or a CI Repair badge", () => {
    const repairing = {
      ...waitingForGitHubWorkItem,
      status: "RUNNING",
      statusLabel: "Running",
      statusMessage: null,
      postponedUntil: null,
      hasActiveStepRun: true,
      ciRepair: {
        canAuthorize: false,
        active: {
          authorizedAt: "2026-09-07T12:00:00.000Z",
          sourceAction: "AUTHORIZE_CI_GATE_BYPASS" as const,
          incident: {
            id: "cfi-1",
            status: "OPEN" as const,
            summary: "CI Gate closed: CI failed.",
          },
        },
        history: [
          {
            authorizedAt: "2026-09-07T11:00:00.000Z",
            sourceAction: "IMPLEMENT_CI_GATE_BYPASS" as const,
            incident: {
              id: "cfi-0",
              status: "RESOLVED" as const,
              summary: "CI Gate closed: CI failed.",
            },
          },
          {
            authorizedAt: "2026-09-07T12:00:00.000Z",
            sourceAction: "AUTHORIZE_CI_GATE_BYPASS" as const,
            incident: {
              id: "cfi-1",
              status: "OPEN" as const,
              summary: "CI Gate closed: CI failed.",
            },
          },
        ],
      },
    } satisfies WorkItem
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={repairing} compact />
      </QueryClientProvider>,
    )
    expect(html).toContain("CI Gate Bypass for CI Gate closed: CI failed.")
    expect(html).toContain("CI Gate Bypass authorization history")
    expect(html).toContain("Implement CI Gate Bypass")
    expect(html).toContain("Authorize CI Gate Bypass")
    expect(html).toContain("(resolved)")
    expect(html).not.toContain("Skip CI")
    expect(html).not.toContain("Force merge")
    expect(html).not.toContain(">CI Repair<")
  })

  test("offers Authorize CI Gate Bypass while the incident is Closed and the Work Item is unfinished", () => {
    const held = {
      ...waitingForGitHubWorkItem,
      status: "WAITING_FOR_CI_REPAIR",
      statusLabel: "Waiting for CI Repair",
      statusMessage: "Waiting for CI Repair: CI Gate closed: CI failed.",
      postponedUntil: null,
      ciRepair: {
        canAuthorize: true,
        active: null,
        history: [],
      },
    } satisfies WorkItem
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={held} compact />
      </QueryClientProvider>,
    )
    expect(html).toContain("Authorize CI Gate Bypass")
    expect(html).not.toContain("Skip CI")
    expect(html).not.toContain("Force merge")
  })

  test("a running CI Repair card never offers bypass authorize, revoke, or a prompt", () => {
    const runningRepair = {
      ...waitingForGitHubWorkItem,
      repositoryId: "PROCESSFOCUS/MONOREPO",
      origin: "CI_REPAIR" as const,
      issueTitle: "Repair CI on trunk",
      issueNumber: null,
      issueSource: null,
      state: "IMPLEMENT" as const,
      stateLabel: "Build",
      status: "RUNNING" as const,
      statusLabel: "Running",
      statusMessage: null,
      postponedUntil: null,
      hasActiveStepRun: true,
      isTerminal: false,
      ciRepairDefaultBranch: "trunk",
      ciRepairHeadSha: "abc123",
      ciRepairFailingRuns: [
        {
          runIdentity: "10:1",
          htmlUrl: "https://ci.example/10",
          displayLabel: "Build",
        },
      ],
      lifecycleLabels: [
        {
          phase: "IMPLEMENT",
          label: "Build: Running",
          status: "RUNNING" as const,
          durationMs: 45_000,
        },
      ],
      // Stale closed-gate flag. Origin still hides the action.
      ciRepair: {
        canAuthorize: true,
        active: null,
        history: [],
      },
    } satisfies WorkItem

    const card = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PipelineTicket
          workItem={runningRepair}
          repository={undefined}
          issue={undefined}
          laneId="build"
          onOpenSession={() => undefined}
        />
      </QueryClientProvider>,
    )
    expect(card).toContain("PROCESSFOCUS/MONOREPO")
    expect(card).toContain("Repair CI on trunk")
    expect(card).toContain("CI Repair")
    expect(card).toContain("Build: Running")
    expect(card).not.toContain("Authorize CI Gate Bypass")
    expect(card).not.toContain("Revoke CI Gate Bypass")
    expect(card).not.toContain("authorization prompt")
    expect(card).not.toContain("<dialog")

    const detail = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <WorkItemLifecycleStatus workItem={runningRepair} />
      </QueryClientProvider>,
    )
    expect(detail).toContain("Build: Running")
    expect(detail).not.toContain("Authorize CI Gate Bypass")
    expect(detail).not.toContain("Revoke CI Gate Bypass")
    expect(detail).not.toContain("<dialog")
  })

  test("CI Repair hides bypass actions in every lifecycle state even when canAuthorize is stale", () => {
    for (const state of [
      "IMPLEMENT",
      "NEEDS_HUMAN",
      "COMPLETE",
      "WATCH_PR_STATUS_CHECKS",
    ] as const) {
      const repair = {
        ...waitingForGitHubWorkItem,
        origin: "CI_REPAIR" as const,
        issueTitle: "Repair CI on trunk",
        state,
        ciRepair: {
          canAuthorize: true,
          active: null,
          history: [],
        },
      } satisfies WorkItem
      const html = renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <WorkItemLifecycleStatus workItem={repair} compact />
        </QueryClientProvider>,
      )
      expect(html).not.toContain("Authorize CI Gate Bypass")
      expect(html).not.toContain("Revoke CI Gate Bypass")
    }
  })
})

function causeChainLabels(html: string): readonly string[] {
  const section = html.match(/Cause chain<\/summary>([\s\S]*?)<\/details>/)
  if (section === null) {
    return []
  }
  return [...section[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map(
    (match) => match[1],
  )
}

const INSTALLED_GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "DocumentFragment",
  "SVGElement",
  "navigator",
  "getComputedStyle",
  "IS_REACT_ACT_ENVIRONMENT",
] as const

async function renderInDom(
  tree: ReactNode,
  inspect?: (
    container: ReturnType<Window["document"]["createElement"]>,
  ) => void | Promise<void>,
): Promise<readonly string[]> {
  const previous = new Map<string, { had: boolean; value: unknown }>()
  const g = globalThis as unknown as Record<string, unknown>
  for (const key of INSTALLED_GLOBAL_KEYS) {
    previous.set(key, { had: Object.hasOwn(g, key), value: g[key] })
  }
  const happyWindow = new Window({ url: "https://localhost/" })
  g.window = happyWindow
  g.document = happyWindow.document
  g.HTMLElement = happyWindow.HTMLElement
  g.Element = happyWindow.Element
  g.Node = happyWindow.Node
  g.DocumentFragment = happyWindow.DocumentFragment
  g.SVGElement = happyWindow.SVGElement
  g.navigator = happyWindow.navigator
  g.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow)
  g.IS_REACT_ACT_ENVIRONMENT = false

  const container = happyWindow.document.createElement("div")
  happyWindow.document.body.appendChild(container)
  const warnings: string[] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "))
  }
  const root = createRoot(container as unknown as HTMLElement)
  try {
    flushSync(() => {
      root.render(tree)
    })
    await inspect?.(container)
    return warnings
  } finally {
    flushSync(() => {
      root.unmount()
    })
    // React may schedule a NormalPriority callback that reads `window.event`.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    console.error = originalError
    happyWindow.close()
    for (const [key, entry] of previous) {
      if (entry.had) {
        g[key] = entry.value
      } else {
        delete g[key]
      }
    }
  }
}
