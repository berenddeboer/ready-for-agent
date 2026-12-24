import {
  type Browser,
  type Page,
  type Request,
  expect as baseExpect,
  firefox,
} from "@playwright/test"
import { graphqlRequest } from "../support/clear-repositories.ts"
import { dismissFirstRunSettingsIfPresent } from "../support/first-run-settings.ts"
import {
  BOARD_CARD_COUNT,
  ISSUES,
  TARGET,
  clearResponsivenessFixture,
} from "../support/responsiveness-fixture.ts"
import { After, Then, When } from "./fixtures.ts"

/** A starved window stays blank until the other closes, so fail well before. */
const expect = baseExpect.configure({ timeout: 20_000 })

type FirefoxWindow = {
  readonly page: Page
  /** Live connections the window has open right now. */
  readonly live: Set<Request>
}

let browser: Browser | undefined
let windows: readonly FirefoxWindow[] = []

const windowAt = (index: number): FirefoxWindow => {
  const found = windows[index]
  if (found === undefined) throw new Error(`Firefox window ${index} is missing`)
  return found
}

const cards = (page: Page) =>
  page
    .getByRole("region", { name: "Lifecycle pipeline" })
    .locator("li[data-lane]")

const expectFullBoard = async ({ page }: FirefoxWindow) => {
  await expect(cards(page)).toHaveCount(BOARD_CARD_COUNT)
}

const startElsewhere = (issue: { readonly number: number }) =>
  graphqlRequest(
    `mutation { implementNow(repositoryId: "${TARGET.repositoryId}", nativeId: "${issue.number}") { id } }`,
  )

const expectCard = async (
  { page }: FirefoxWindow,
  issue: { readonly title: string },
) => {
  await expect(cards(page).filter({ hasText: issue.title })).toHaveCount(1)
}

When("I open Pipeline in two Firefox windows", async ({ baseURL }) => {
  browser = await firefox.launch()
  // Pages of one context share cookies and the connection pool, as the
  // windows of one Firefox profile do.
  const context = await browser.newContext({ baseURL })
  context.setDefaultTimeout(20_000)
  const opened: FirefoxWindow[] = []
  windows = opened
  for (let index = 0; index < 2; index += 1) {
    const page = await context.newPage()
    const live = new Set<Request>()
    page.on("request", (request) => {
      if (request.headers().accept === "text/event-stream") live.add(request)
    })
    page.on("requestfailed", (request) => live.delete(request))
    page.on("requestfinished", (request) => live.delete(request))
    const window = { page, live }
    opened.push(window)
    await page.goto("/?theme=light", { waitUntil: "commit" })
    if (index === 0) await dismissFirstRunSettingsIfPresent(page)
    // The first window is settled, with its live updates on, before the second.
    await expectFullBoard(window)
    await expect.poll(() => live.size).toBeGreaterThan(0)
  }
})

Then("both windows show the full board over HTTP\\/1.1", async () => {
  for (const window of windows) {
    await expectFullBoard(window)
    expect(
      await window.page.evaluate(() =>
        performance
          .getEntriesByType("navigation")
          .map((entry) => entry.toJSON().nextHopProtocol),
      ),
    ).toEqual(["http/1.1"])
  }
})

When("I reload each window in turn", async () => {
  for (const window of windows) {
    await window.page.reload({ waitUntil: "commit" })
    await expectFullBoard(window)
  }
})

Then("each window holds one live connection", async () => {
  for (const { live } of windows) {
    await expect.poll(() => live.size).toBe(1)
  }
})

When("work is started elsewhere", async () => {
  await startElsewhere(ISSUES.elsewhere)
})

Then("both windows show its card", async () => {
  for (const window of windows) await expectCard(window, ISSUES.elsewhere)
})

When(
  "I close the first window and more work is started elsewhere",
  async () => {
    await windowAt(0).page.close()
    await startElsewhere(ISSUES.start)
  },
)

Then("the second window shows that card too", async () => {
  await expectCard(windowAt(1), ISSUES.start)
})

After({ tags: "@firefox" }, async () => {
  try {
    await browser?.close()
  } finally {
    browser = undefined
    windows = []
    await clearResponsivenessFixture()
  }
})
