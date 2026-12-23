/**
 * Playwright-BDD steps for routed Harness Settings history
 * (issues #840 / #1146).
 */
import { type Page, expect } from "@playwright/test"
import {
  ensureConfiguredDefaultBuildModel,
  settingsDialog,
} from "../support/first-run-settings.ts"
import {
  CONTROL_FILES,
  readLiveHarnessState,
  writeControlFile,
} from "../support/live-harness-control.ts"
import { Given, Then, When } from "./fixtures.ts"

const awaitCatalogSettled = async (
  dialog: ReturnType<typeof settingsDialog>,
) => {
  await expect(dialog.getByText("Loading settings...")).toHaveCount(0, {
    timeout: 30_000,
  })
  await expect(dialog.getByText("Loading catalog…")).toHaveCount(0, {
    timeout: 30_000,
  })
}

const maxConcurrentTurnsInput = (page: Page) =>
  settingsDialog(page).locator('input[name="maxConcurrentAgentTurns"]')

const modelConcurrencyInput = (page: Page) =>
  settingsDialog(page).getByLabel("Model concurrency")
const localConcurrencyInput = (page: Page) =>
  settingsDialog(page).getByLabel("Local machine concurrency")

/** Match `/settings` optionally with search params. */
const settingsPathPattern = /\/settings\/?(?:\?.*)?$/
const reposPathPattern = /\/repos\/?(?:\?.*)?$/

type UpdateConfigIntercept = {
  failNext: boolean
  delay: { resolve: () => void; promise: Promise<void> } | null
}

const interceptByPage = new WeakMap<Page, UpdateConfigIntercept>()

const interceptFor = (page: Page): UpdateConfigIntercept => {
  let state = interceptByPage.get(page)
  if (state === undefined) {
    state = { failNext: false, delay: null }
    interceptByPage.set(page, state)
  }
  return state
}

const installUpdateConfigRoute = async (page: Page) => {
  // Replace any prior handler for this page so scenario flags apply.
  await page.unroute("**/graphql").catch(() => {})
  await page.route("**/graphql", async (route) => {
    const request = route.request()
    if (request.method() !== "POST") {
      await route.continue()
      return
    }
    let query = ""
    try {
      const body = request.postDataJSON() as { query?: string }
      query = body.query ?? ""
    } catch {
      await route.continue()
      return
    }
    if (!query.includes("updateConfig")) {
      await route.continue()
      return
    }

    const state = interceptFor(page)
    if (state.failNext) {
      state.failNext = false
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          errors: [{ message: "Simulated settings save failure" }],
        }),
      })
      return
    }

    if (state.delay !== null) {
      const gate = state.delay
      await gate.promise
      await route.continue()
      return
    }

    await route.continue()
  })
}

/**
 * Savable Harness Config for Save-history scenarios. Complements zero-repo
 * Givens that dismiss first-run without choosing a build model.
 */
Given("the Harness has a configured default build model", async () => {
  await ensureConfiguredDefaultBuildModel()
})

When("I open the home page with theme dark", async ({ page }) => {
  await page.goto("/?theme=dark")
  await expect(page).toHaveURL(/theme=dark/)
})

When("I open Harness settings from the masthead", async ({ page }) => {
  await installUpdateConfigRoute(page)
  await page.getByRole("button", { name: "Settings" }).first().click()
  const dialog = settingsDialog(page)
  await expect(dialog).toBeVisible()
  await awaitCatalogSettled(dialog)
})

When("I open the settings path directly", async ({ page }) => {
  await installUpdateConfigRoute(page)
  await page.goto("/settings")
  await expect(page).toHaveURL(settingsPathPattern)
  const dialog = settingsDialog(page)
  await expect(dialog).toBeVisible({ timeout: 30_000 })
  await awaitCatalogSettled(dialog)
})

When("I cancel the Harness settings dialog", async ({ page }) => {
  const dialog = settingsDialog(page)
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await expect(dialog).toBeHidden()
})

When("I press Escape in the Harness settings dialog", async ({ page }) => {
  const dialog = settingsDialog(page)
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
})

When(
  "I change the max concurrent Agent Turns draft to {string}",
  async ({ page }, value: string) => {
    const input = maxConcurrentTurnsInput(page)
    await expect(input).toBeVisible()
    await input.fill(value)
    await expect(input).toHaveValue(value)
  },
)

When("I go back in the browser", async ({ page }) => {
  await page.goBack()
})

When("I go forward in the browser", async ({ page }) => {
  await page.goForward()
})

When("I go back in the browser while Save is pending", async ({ page }) => {
  // useBlocker prevents the history transition; do not wait for a navigation.
  await page.evaluate(() => {
    window.history.back()
  })
  // Poll for stability instead of a fixed sleep (blocker must keep /settings).
  await expect(page).toHaveURL(settingsPathPattern)
  await expect
    .poll(
      async () => {
        const dialog = settingsDialog(page)
        const dialogOpen = await dialog.isVisible()
        const saving = await dialog
          .getByRole("button", { name: "Saving…" })
          .isVisible()
          .catch(() => false)
        const onSettings = settingsPathPattern.test(
          new URL(page.url()).pathname,
        )
        return dialogOpen && saving && onSettings
      },
      { timeout: 5_000 },
    )
    .toBe(true)
})

When("I refresh the page", async ({ page }) => {
  await page.reload()
})

When("I save Harness settings without changing values", async ({ page }) => {
  const dialog = settingsDialog(page)
  await awaitCatalogSettled(dialog)
  const save = dialog.getByRole("button", { name: "Save settings" })
  await expect(save).toBeEnabled({ timeout: 15_000 })
  await save.click()
  await expect(dialog).toBeHidden({ timeout: 60_000 })
})

When("Harness settings Save is forced to fail", async ({ page }) => {
  interceptFor(page).failNext = true
  await installUpdateConfigRoute(page)
})

When("I save Harness settings expecting failure", async ({ page }) => {
  const dialog = settingsDialog(page)
  await awaitCatalogSettled(dialog)
  const save = dialog.getByRole("button", { name: "Save settings" })
  await expect(save).toBeEnabled({ timeout: 15_000 })
  await save.click()
  // Failed Save must keep the dialog open.
  await expect(dialog).toBeVisible()
})

When("Harness settings Save is delayed", async ({ page }) => {
  let resolveGate = () => {}
  const promise = new Promise<void>((resolve) => {
    resolveGate = resolve
  })
  interceptFor(page).delay = { resolve: resolveGate, promise }
  await installUpdateConfigRoute(page)
})

When("I start saving Harness settings", async ({ page }) => {
  const dialog = settingsDialog(page)
  await awaitCatalogSettled(dialog)
  const save = dialog.getByRole("button", { name: "Save settings" })
  await expect(save).toBeEnabled({ timeout: 15_000 })
  await save.click()
  await expect(dialog.getByRole("button", { name: "Saving…" })).toBeVisible({
    timeout: 15_000,
  })
})

When("the delayed Harness settings Save completes", async ({ page }) => {
  const state = interceptFor(page)
  const gate = state.delay
  state.delay = null
  gate?.resolve()
  const dialog = settingsDialog(page)
  await expect(dialog).toBeHidden({ timeout: 60_000 })
})

Then("the browser location is the settings path", async ({ page }) => {
  await expect(page).toHaveURL(settingsPathPattern)
})

Then(
  "the browser location is the settings path with theme dark",
  async ({ page }) => {
    await expect(page).toHaveURL(/\/settings\/?\?theme=dark$/)
  },
)

Then("the browser location is the home path", async ({ page }) => {
  await expect(page).not.toHaveURL(settingsPathPattern)
  const url = new URL(page.url())
  expect(url.pathname === "/" || url.pathname === "").toBe(true)
})

Then("the browser location is the repos path", async ({ page }) => {
  await expect(page).toHaveURL(reposPathPattern)
})

Then(
  "the max concurrent Agent Turns field shows the saved value not {string}",
  async ({ page }, draft: string) => {
    const dialog = settingsDialog(page)
    await awaitCatalogSettled(dialog)
    const input = maxConcurrentTurnsInput(page)
    await expect(input).toBeVisible()
    await expect(input).not.toHaveValue(draft)
    // Default concurrency is 2 agent turns in a fresh harness.
    await expect(input).toHaveValue("2")
  },
)

Then(
  "the Pipeline blank slate remains visible under the dialog",
  async ({ page }) => {
    await expect(settingsDialog(page)).toBeVisible()
    await expect(
      page.getByRole("heading", { name: "No repositories configured" }),
    ).toBeVisible()
    await expect(
      page.getByRole("region", { name: "Add a repository" }),
    ).toBeVisible()
  },
)

Then("Completed remains visible under the dialog", async ({ page }) => {
  await expect(settingsDialog(page)).toBeVisible()
  await expect(
    page.getByRole("navigation", { name: "Completed work items pagination" }),
  ).toBeVisible()
})

Then(
  "Completed page 2 remains visible under the Harness settings dialog",
  async ({ page }) => {
    await expect(settingsDialog(page)).toBeVisible()
    await expect(
      page.getByRole("navigation", { name: "Completed work items pagination" }),
    ).toContainText("Page 2 of")
  },
)

Then("a settings save error is shown", async ({ page }) => {
  const dialog = settingsDialog(page)
  // Settings also shows per-backend Unavailable alerts (e.g. Codex NotFound
  // in CI). Target the save-failure alert so Playwright strict mode stays
  // unique when those banners are present.
  const saveError = dialog.getByRole("alert").filter({
    hasText: /Simulated settings save failure|could not be saved/i,
  })
  await expect(saveError).toBeVisible()
})

Then("remote execution has no AWS profiles available", async ({ page }) => {
  const dialog = settingsDialog(page)
  await dialog.getByLabel("Configure AWS Lambda MicroVMs").check()
  await expect(
    dialog.getByText(/Configure an AWS profile on the Harness host/),
  ).toBeVisible()
})

When("I add an AWS profile on the Harness host", async () => {
  writeControlFile(
    readLiveHarnessState(),
    CONTROL_FILES.awsConfig,
    "[profile remote-test]\nregion = us-east-1\n",
  )
})

When(
  "I configure remote execution for a trusted repository",
  async ({ page }) => {
    const dialog = settingsDialog(page)
    const toggle = dialog.getByLabel("Configure AWS Lambda MicroVMs")
    await expect(toggle).not.toBeChecked()
    await toggle.check()
    const save = dialog.getByRole("button", { name: "Save settings" })
    await expect(save).toBeDisabled()
    await expect(dialog.getByLabel("AWS region")).toHaveValue("ap-southeast-2")
    await expect(dialog.getByLabel("Architecture")).toHaveValue("ARM_64")
    await expect(dialog.getByLabel("Baseline capacity")).toHaveValue("4096")
    const lifetime = dialog.getByLabel("Maximum lifetime")
    await expect(lifetime).toHaveValue("28800")
    await expect(dialog.getByText(/burst to 8 vCPU/)).toBeVisible()
    await expect(
      dialog.getByText(/GitHub token.*after the VM expires.*outbound internet/),
    ).toBeVisible()
    await expect(
      dialog.getByRole("option", { name: "remote-test" }),
    ).toHaveCount(1, { timeout: 5000 })
    await dialog.getByLabel("AWS profile").selectOption("remote-test")
    await lifetime.fill("28801")
    await expect(save).toBeDisabled()
    await lifetime.fill("3600")
    await dialog.getByLabel("Baseline capacity").selectOption("2048")
    await dialog.getByLabel("Architecture").selectOption("X86_64")
    await dialog.getByLabel("AWS region").selectOption("eu-west-2")
  },
)

When(
  "another tab sets the remote lifetime to {string}",
  async ({ browser, baseURL }, seconds: string) => {
    // Each page holds open GraphQL subscriptions. Give the second page its
    // own HTTP connection pool so neither page queues behind those streams.
    const other = await browser.newPage({ baseURL })
    try {
      await other.goto("/settings")
      const dialog = settingsDialog(other)
      await dialog.getByLabel("Maximum lifetime").fill(seconds)
      await dialog.getByRole("button", { name: "Save settings" }).click()
      await expect(dialog).toBeHidden()
    } finally {
      await other.close()
    }
  },
)

Then("the remote lifetime is {string}", async ({ page }, seconds: string) => {
  await expect(settingsDialog(page).getByLabel("Maximum lifetime")).toHaveValue(
    seconds,
  )
})

When("I remove the AWS profile from the Harness host", async () => {
  writeControlFile(readLiveHarnessState(), CONTROL_FILES.awsConfig, "")
})

Then("the saved AWS profile is unavailable", async ({ page }) => {
  await expect(
    settingsDialog(page).getByText(
      /Configure an AWS profile on the Harness host/,
    ),
  ).toBeVisible()
})

When("I disable remote execution", async ({ page }) => {
  await settingsDialog(page)
    .getByLabel("Configure AWS Lambda MicroVMs")
    .uncheck()
})

Then("the saved remote execution settings are shown", async ({ page }) => {
  const dialog = settingsDialog(page)
  await expect(dialog.getByLabel("AWS profile")).toHaveValue("remote-test")
  await expect(dialog.getByLabel("AWS region")).toHaveValue("eu-west-2")
  await expect(dialog.getByLabel("Architecture")).toHaveValue("X86_64")
  await expect(dialog.getByLabel("Baseline capacity")).toHaveValue("2048")
  await expect(dialog.getByLabel("Maximum lifetime")).toHaveValue("3600")
})

Then(
  "Settings explains model and local machine concurrency",
  async ({ page }) => {
    const dialog = settingsDialog(page)
    await expect(modelConcurrencyInput(page)).toBeVisible()
    await expect(localConcurrencyInput(page)).toBeVisible()
    await expect(dialog).toContainText(
      "Maximum simultaneous agent interactions across local and remote workers. Lower this if you're hitting model provider rate limits.",
    )
    await expect(dialog).toContainText(
      "Limits how many agents can code, build or test on this machine at once. Each pre-commit check shares that limit. Read-only reviews, worktree creation and direct dependency installs can proceed while all local slots are busy.",
    )
  },
)

When(
  "I set model concurrency to {string} and local machine concurrency to {string}",
  async ({ page }, model: string, local: string) => {
    await modelConcurrencyInput(page).fill(model)
    await localConcurrencyInput(page).fill(local)
  },
)

Then(
  "model concurrency is {string} and local machine concurrency is {string}",
  async ({ page }, model: string, local: string) => {
    await expect(modelConcurrencyInput(page)).toHaveValue(model)
    await expect(localConcurrencyInput(page)).toHaveValue(local)
  },
)
