import {
  type Locator,
  type Page,
  type TestInfo,
  expect as baseExpect,
} from "@playwright/test"
import {
  type ProbeRequest,
  installBrowserProbe,
  liveTopicCount,
  readTraffic,
} from "../support/browser-probe.ts"
import { graphqlRequest } from "../support/clear-repositories.ts"
import {
  dismissFirstRunSettingsIfPresent,
  ensureConfiguredDefaultBuildModel,
} from "../support/first-run-settings.ts"
import {
  BOARD_CARD_COUNT,
  COMPLETED_COUNT,
  EARLIER_REPOSITORY_IDS,
  HISTORY_TITLE,
  ISSUES,
  OTHER_PROJECT_PATH,
  REPOSITORY_COUNT,
  SAVED_PULL_REQUEST_COUNT,
  TARGET,
  clearResponsivenessFixture,
  pullRequestCountRequests,
  restartWithOfflineWork,
  seedResponsivenessFixture,
  setFakeGitHub,
  unexpectedGitHubRequests,
} from "../support/responsiveness-fixture.ts"
import { After, Given, Then, When } from "./fixtures.ts"

/** Everything here is local, so a missing card should fail well before 2 min. */
const TIMEOUT_MS = 20_000
const expect = baseExpect.configure({ timeout: TIMEOUT_MS })

const NEW_PULL_REQUEST_COUNT = 7
const RETITLED = "Retitled while refreshing"

const ACTIONS = {
  start: { issue: ISSUES.start, operation: "implementNow" },
  queue: { issue: ISSUES.queue, operation: "queue" },
} as const
type Action = keyof typeof ACTIONS

/** Reads whose size grows with finished Work Items. */
const HISTORY_READS = ["workItems", "completedWorkItems"]

type Issue = { readonly number: number; readonly title: string }

/** The action of the current scenario; every scenario has at most one. */
let current: (typeof ACTIONS)[Action] = ACTIONS.start
/** Page time of the latest click on the Pipeline tab. */
let returnedAt = 0
/** Page time at which work was last started by another client. */
let startedElsewhereAt = 0
/** Page time at which the burst of changes began. */
let burstStartedAt = 0

const board = (page: Page) =>
  page.getByRole("region", { name: "Lifecycle pipeline" })

const card = (within: Locator, issue: Issue) =>
  within.locator("li[data-lane]").filter({ hasText: issue.title })

const repositoryCard = (page: Page) =>
  page.locator("article").filter({
    has: page.getByRole("link", { name: TARGET.projectPath, exact: true }),
  })

const issueRow = (page: Page, issue: Issue) =>
  repositoryCard(page)
    .locator("li")
    .filter({ has: page.getByRole("link", { name: issue.title, exact: true }) })

const pageNow = (page: Page) => page.evaluate(() => performance.now())

const openTab = async (page: Page, name: "Pipeline" | "Repos") => {
  await page
    .getByRole("navigation", { name: "Jobs" })
    .getByRole("link", { name, exact: true })
    .click()
  if (name === "Repos") {
    await expect(issueRow(page, ISSUES.blocker)).toBeVisible()
  } else {
    await expect(board(page)).toBeVisible()
    returnedAt = await page.evaluate(() => window.e2eProbe.lastClickAt)
  }
}

const selectView = async (page: Page, view: string) => {
  const name = view === "All sources" ? view : TARGET.projectPath
  const filter = page.getByRole("button", { name, exact: true })
  await filter.click()
  await expect(filter).toHaveAttribute("aria-pressed", "true")
}

const hold = (page: Page, operation: string, phase: "request" | "response") =>
  page.evaluate(([name, at]) => window.e2eProbe.hold(name, at), [
    operation,
    phase,
  ] as const)

const untilHeld = (page: Page, operation: string) =>
  page.waitForFunction((name) => window.e2eProbe.isHeld(name), operation)

const release = (page: Page, operation: string) =>
  page.evaluate((name) => window.e2eProbe.release(name), operation)

const requests = (
  page: Page,
  operation?: string,
  since = 0,
): Promise<ProbeRequest[]> =>
  page.evaluate(
    ([name, from]) =>
      window.e2eProbe.requests.filter(
        ({ operations, sentAt }) =>
          sentAt >= from && (name === undefined || operations.includes(name)),
      ),
    [operation, since] as const,
  )

const boardReads = async (page: Page, since = 0) =>
  (await requests(page, "kanbanStatus", since)).length

/** Every request the page has sent, apart from held ones, is answered. */
const untilSettled = (page: Page) =>
  page.waitForFunction(() =>
    window.e2eProbe.requests.every(({ settledAt }) => settledAt !== null),
  )

const streams = (page: Page) =>
  page.evaluate(() => window.e2eProbe.streams.map((stream) => ({ ...stream })))

const eventsOn = async (page: Page, topic: string) =>
  (await streams(page))
    .filter((stream) => stream.topic === topic)
    .reduce((total, stream) => total + stream.events, 0)

const setDropEvents = (page: Page, drop: boolean) =>
  page.evaluate((value) => {
    window.e2eProbe.dropEvents = value
  }, drop)

const mutate = async (page: Page, mutation: string) => {
  const response = await page.request.post("/graphql", {
    data: { query: `mutation { ${mutation} }` },
  })
  const payload: { data?: Record<string, { id: string }>; errors?: unknown } =
    await response.json()
  expect(payload.errors).toBeUndefined()
  return Object.values(payload.data ?? {})[0]?.id ?? ""
}

/** The action as another client would send it, bypassing this page's cache. */
const startElsewhere = (page: Page, issue: Issue) =>
  mutate(
    page,
    `implementNow(repositoryId: "${TARGET.repositoryId}", nativeId: "${issue.number}") { id }`,
  )

const refreshElsewhere = (page: Page, repositoryId: string) =>
  mutate(page, `refreshRepository(repositoryId: "${repositoryId}") { id }`)

const refreshOnRepos = (page: Page) =>
  repositoryCard(page).getByRole("button", { name: "Refresh issues" }).click()

const untilCountStarted = (after: number) =>
  expect.poll(() => pullRequestCountRequests().started).toBeGreaterThan(after)

const act = async (page: Page, action: Action) => {
  current = ACTIONS[action]
  if (action === "start") {
    await issueRow(page, current.issue)
      .getByRole("button", { name: /^Implement issue/ })
      .click()
    return
  }
  await issueRow(page, current.issue)
    .getByRole("button", { name: /^Actions for issue/ })
    .click()
  await page.getByRole("menuitem", { name: "Queue", exact: true }).click()
}

const expectCard = async (page: Page, issue: Issue, lane: string) => {
  await expect(
    card(board(page).locator(`section[data-lane="${lane}"]`), issue),
  ).toBeVisible()
  await expect(card(board(page), issue)).toHaveCount(1)
}

/** Pipeline must be cheap however long the Work Item history grows. */
const expectNoHistoryRead = async (page: Page, since: number) => {
  for (const { operations, historyRows } of await requests(
    page,
    undefined,
    since,
  )) {
    expect(operations.filter((name) => HISTORY_READS.includes(name))).toEqual(
      [],
    )
    expect(historyRows).toBe(0)
  }
}

const expectLiveConnections = async (page: Page, opened: number) => {
  const all = await streams(page)
  expect(all).toHaveLength(opened)
  expect(all.filter(({ open }) => open)).toHaveLength(liveTopicCount)
}

/**
 * Attached to every scenario, and printed. Wall-clock times are for reading;
 * the scenarios themselves only assert order and request volume.
 */
const reportDiagnostics = async (page: Page, testInfo: TestInfo) => {
  const cards = await page.evaluate(
    (titles) =>
      Object.fromEntries(
        titles.map((title) => [title, window.e2eProbe.cardSeenAt(title)]),
      ),
    Object.values(ISSUES).map(({ title }) => title),
  )
  const [action] = await requests(page, current.operation)
  const seenAt = cards[current.issue.title]
  const since = Math.max(returnedAt, action?.settledAt ?? 0)
  const traffic = await readTraffic(page)
  const boardTraffic = traffic.filter(({ operations }) =>
    operations.includes("kanbanStatus"),
  )
  const elsewhereSeenAt = cards[ISSUES.elsewhere.title]
  const summary = {
    scenario: testInfo.title,
    cardVisibleMsAfterReturnOrAcknowledgement:
      seenAt && action ? Math.round(seenAt - since) : null,
    cardVisibleMsAfterChangeElsewhere:
      elsewhereSeenAt && startedElsewhereAt
        ? Math.round(elsewhereSeenAt - startedElsewhereAt)
        : null,
    boardReads: boardTraffic,
    streams: await streams(page),
  }
  console.log(`responsiveness ${JSON.stringify(summary)}`)
  await testInfo.attach("responsiveness-diagnostics", {
    body: JSON.stringify({ ...summary, cards, traffic }, null, 2),
    contentType: "application/json",
  })
}

Given(
  "nine Repositories with a long history and a small active board",
  async ({ page }) => {
    current = ACTIONS.start
    returnedAt = 0
    startedElsewhereAt = 0
    await seedResponsivenessFixture()
    // A row the database rejects is skipped silently, so check what is there.
    const seeded = await graphqlRequest<{
      repositories: readonly unknown[]
      completedWorkItems: { totalCount: number }
    }>("{ repositories { id } completedWorkItems { totalCount } }")
    expect(seeded.repositories).toHaveLength(REPOSITORY_COUNT)
    expect(seeded.completedWorkItems.totalCount).toBe(COMPLETED_COUNT)
    await ensureConfiguredDefaultBuildModel()
    page.setDefaultTimeout(TIMEOUT_MS)
    await installBrowserProbe(page, HISTORY_TITLE)
  },
)

Given(/^Pipeline is open showing (.+)$/, async ({ page }, view: string) => {
  await page.goto("/")
  await dismissFirstRunSettingsIfPresent(page)
  await expect(board(page).locator("li[data-lane]")).toHaveCount(
    BOARD_CARD_COUNT,
  )
  await expect
    .poll(async () => (await streams(page)).length)
    .toBe(liveTopicCount)
  await selectView(page, view)
  await untilSettled(page)
  await expectNoHistoryRead(page, 0)
  expect(await boardReads(page)).toBe(1)
})

/**
 * The server gives up on a count after ten seconds and asks GitHub one thing
 * at a time. Queueing two other Repositories first keeps GitHub pending for
 * up to half a minute, so a slow machine still observes the outage.
 */
Given("GitHub is holding pull request counts open", async ({ page }) => {
  await openTab(page, "Repos")
  setFakeGitHub("hold")
  for (const repositoryId of EARLIER_REPOSITORY_IDS) {
    await refreshElsewhere(page, repositoryId)
  }
  await refreshOnRepos(page)
  await untilCountStarted(0)
})

Given("GitHub is unavailable", async ({ page }) => {
  await openTab(page, "Repos")
  setFakeGitHub("unavailable")
  await refreshOnRepos(page)
  await untilCountStarted(0)
  await expect.poll(() => pullRequestCountRequests().pending).toBe(0)
})

Given("live notifications are being missed", async ({ page }) => {
  await setDropEvents(page, true)
})

When(
  /^I (start|queue) an Issue on Repos$/,
  async ({ page }, action: Action) => {
    await hold(page, ACTIONS[action].operation, "response")
    await act(page, action)
  },
)

Then(
  "Repos shows the action as pending until it is accepted",
  async ({ page }) => {
    const row = issueRow(page, current.issue)
    await expect(row.getByRole("status")).toHaveText("Starting...")
    await untilHeld(page, current.operation)
    await expect(row.getByRole("status")).toHaveText("Starting...")
    await release(page, current.operation)
    await expect(row.getByText("Starting...")).toHaveCount(0)
    // The accepted Work Item replaces the controls that created it.
    await expect(
      row.getByRole("button", { name: /^(Implement|Actions for) issue/ }),
    ).toHaveCount(0)
  },
)

When("I return to Pipeline", async ({ page }) => {
  await openTab(page, "Pipeline")
})

Then(/^its card is in the (\w+) lane$/, async ({ page }, lane: string) => {
  await expectCard(page, current.issue, lane)
  await untilSettled(page)
  await expectNoHistoryRead(page, returnedAt)
})

Then(
  /^its card is in the (\w+) lane while GitHub is still pending$/,
  async ({ page }, lane: string) => {
    await expectCard(page, current.issue, lane)
    // No request of the page's own may wait for the held counts. One that did
    // would settle too, but only by being cut off without an answer.
    await untilSettled(page)
    expect(
      (await requests(page)).filter(({ receivedAt }) => receivedAt === null),
    ).toEqual([])
    await expect.poll(() => pullRequestCountRequests().pending).toBe(1)
    await expectNoHistoryRead(page, returnedAt)
  },
)

Then(
  /^(All sources|the Repository alone) agrees about the card$/,
  async ({ page }, view: string) => {
    const lane = current === ACTIONS.start ? "build" : "queue"
    await selectView(page, view)
    await expectCard(page, current.issue, lane)
    await page
      .getByRole("button", { name: OTHER_PROJECT_PATH, exact: true })
      .click()
    await expect(card(board(page), current.issue)).toHaveCount(0)
  },
)

When("GitHub answers the pull request counts", async () => {
  setFakeGitHub(NEW_PULL_REQUEST_COUNT)
})

When("GitHub recovers and I refresh the Repository", async ({ page }) => {
  setFakeGitHub(NEW_PULL_REQUEST_COUNT)
  await openTab(page, "Repos")
  await refreshOnRepos(page)
})

Then("Repos shows the new pull request count", async ({ page }) => {
  await openTab(page, "Repos")
  await expect(
    repositoryCard(page).getByText(
      `${NEW_PULL_REQUEST_COUNT} open pull requests`,
    ),
  ).toBeAttached()
})

Then(
  "Repos still shows the last known pull request count",
  async ({ page }) => {
    await expect(
      repositoryCard(page).getByText(
        `${SAVED_PULL_REQUEST_COUNT} open pull requests`,
      ),
    ).toBeAttached()
  },
)

When(
  /^I (start|queue) an Issue on Repos and return before it is acknowledged$/,
  async ({ page }, action: Action) => {
    await openTab(page, "Repos")
    await hold(page, ACTIONS[action].operation, "request")
    await act(page, action)
    await untilHeld(page, current.operation)
    await openTab(page, "Pipeline")
  },
)

Then("Pipeline has no card for it yet", async ({ page }) => {
  await untilSettled(page)
  await expect(card(board(page), current.issue)).toHaveCount(0)
})

When("the action is acknowledged", async ({ page }) => {
  await release(page, current.operation)
})

When(
  "I start an Issue the Harness refuses and return to Pipeline",
  async ({ page }) => {
    await openTab(page, "Repos")
    await hold(page, "implementNow", "response")
    await issueRow(page, ISSUES.rejected)
      .getByRole("button", { name: /^Implement issue/ })
      .click()
    await untilHeld(page, "implementNow")
    await openTab(page, "Pipeline")
    await release(page, "implementNow")
  },
)

Then("no card appears for the refused Issue", async ({ page }) => {
  await untilSettled(page)
  await expect(card(board(page), ISSUES.rejected)).toHaveCount(0)
  await expect(board(page).locator("li[data-lane]")).toHaveCount(
    BOARD_CARD_COUNT,
  )
})

Then("Repos shows why it failed", async ({ page }) => {
  await openTab(page, "Repos")
  await expect(issueRow(page, ISSUES.rejected).getByRole("alert")).toBeVisible()
})

When("a board refresh is overtaken by a start", async ({ page }) => {
  await openTab(page, "Repos")
  await hold(page, "implementNow", "request")
  await act(page, "start")
  await untilHeld(page, "implementNow")
  await openTab(page, "Pipeline")

  // A change made elsewhere makes the board read a state without the start.
  await hold(page, "kanbanStatus", "response")
  await startElsewhere(page, ISSUES.elsewhere)
  await untilHeld(page, "kanbanStatus")
  // From here only the acknowledgement can ask for a newer board.
  await setDropEvents(page, true)
  await release(page, "implementNow")
  await expect
    .poll(async () => (await requests(page, "implementNow"))[0]?.settledAt)
    .not.toBeNull()
  await release(page, "kanbanStatus")
})

Then("the card appears after exactly one more board read", async ({ page }) => {
  await expectCard(page, ISSUES.start, "build")
  await expectCard(page, ISSUES.elsewhere, "queue")
  await untilSettled(page)
  const reads = await requests(page, "kanbanStatus", returnedAt)
  const [action] = await requests(page, "implementNow")
  expect(reads).toHaveLength(2)
  // The overtaken response was complete before the start was even sent.
  expect(reads[0]?.receivedAt).toBeLessThan(action?.sentAt ?? 0)
  expect(reads[0]?.settledAt).toBeGreaterThan(action?.settledAt ?? 0)
})

When(
  "the Harness restarts with work the page was never told about",
  async () => {
    await restartWithOfflineWork()
  },
)

Then("Pipeline reconnects once and shows that work", async ({ page }) => {
  await expectCard(page, ISSUES.offline, "build")
  await expect
    .poll(async () => (await streams(page)).filter(({ open }) => open).length)
    .toBe(liveTopicCount)
  await expectLiveConnections(page, 2 * liveTopicCount)
})

When("I switch between Repos and Pipeline four times", async ({ page }) => {
  for (let round = 0; round < 4; round += 1) {
    await openTab(page, "Repos")
    await openTab(page, "Pipeline")
  }
  await untilSettled(page)
})

Then(
  "the page kept its live connections and did not read the board again",
  async ({ page }) => {
    await expectLiveConnections(page, liveTopicCount)
    const warmReads = await boardReads(page)
    const [firstVisit] = await requests(page, "repositoryIssueCards")
    expect(await boardReads(page, firstVisit?.sentAt)).toBe(0)
    expect(warmReads).toBeGreaterThan(0)
  },
)

When("work started elsewhere appears on the open board", async ({ page }) => {
  startedElsewhereAt = await pageNow(page)
  await startElsewhere(page, ISSUES.elsewhere)
  await expectCard(page, ISSUES.elsewhere, "queue")
  await untilSettled(page)
})

When(
  "Issues and Work Items change many times during one board refresh",
  async ({ page }) => {
    const issueEvents = await eventsOn(page, "repositoryIssuesChanged")
    const workItemEvents = await eventsOn(page, "repositoryWorkItemsChanged")
    burstStartedAt = await pageNow(page)
    await hold(page, "kanbanStatus", "response")
    const workItemId = await startElsewhere(page, ISSUES.start)
    await untilHeld(page, "kanbanStatus")
    for (let round = 0; round < 5; round += 1) {
      await mutate(page, `pauseWorkItem(workItemId: "${workItemId}") { id }`)
      await mutate(page, `startWorkItem(workItemId: "${workItemId}") { id }`)
    }
    await mutate(page, `pauseWorkItem(workItemId: "${workItemId}") { id }`)
    setFakeGitHub(SAVED_PULL_REQUEST_COUNT, {
      [ISSUES.elsewhere.number]: RETITLED,
    })
    await refreshElsewhere(page, TARGET.repositoryId)
    await expect
      .poll(() => eventsOn(page, "repositoryWorkItemsChanged"))
      .toBeGreaterThanOrEqual(workItemEvents + 12)
    await expect
      .poll(() => eventsOn(page, "repositoryIssuesChanged"))
      .toBeGreaterThan(issueEvents)
    await release(page, "kanbanStatus")
  },
)

Then("one more board read shows the newest state", async ({ page }) => {
  const paused = card(board(page), ISSUES.start)
  await expect(paused.getByRole("button", { name: /^Interrupt/ })).toBeVisible()
  await expectCard(
    page,
    { number: ISSUES.elsewhere.number, title: RETITLED },
    "queue",
  )
  await untilSettled(page)
  expect(await boardReads(page, burstStartedAt)).toBe(2)
  await expectLiveConnections(page, liveTopicCount)
  await expectNoHistoryRead(page, returnedAt)
})

After({ tags: "@fake-github" }, async ({ page, $testInfo }) => {
  try {
    await reportDiagnostics(page, $testInfo)
    expect(unexpectedGitHubRequests()).toEqual([])
  } finally {
    // Later features on this worker share the database, even after a failure.
    await clearResponsivenessFixture()
  }
})
