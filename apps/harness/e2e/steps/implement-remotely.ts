/**
 * Implement remotely in the issue menu (BER-122), against the real Harness.
 * No scenario reaches AWS: these runs have no Keymaxxer, so the Harness refuses
 * every remote start. `issue-actions-menu.test.tsx` covers an accepted one.
 */

import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Page, expect } from "@playwright/test"
import { graphqlRequest } from "../support/clear-repositories.ts"
import { E2E_GRAPHQL_URL } from "../support/constants.ts"
import {
  CONTROL_FILES,
  readLiveHarnessState,
  writeControlFile,
} from "../support/live-harness-control.ts"
import { seedLiveHarnessAndRestart } from "../support/live-harness-seed.ts"
import { After, Given, Then, When } from "./fixtures.ts"

const model = "opencode/test-model-a"
const id = (prefix: string, number: number) =>
  `${prefix}-01KZW59REM0TE${String(number).padStart(13, "0")}`

const repositories = [
  { number: 1, name: "opencode", backend: "opencode", tracker: "github" },
  { number: 2, name: "grok", backend: "grok", tracker: "github" },
  { number: 3, name: "linear", backend: "opencode", tracker: "linear" },
] as const
/** Issue 501 is Actionable in each Repository. */
const displayId = (tracker: string) =>
  tracker === "linear" ? "FIX-501" : "501"
const MINUTE = 60_000
const REMOTE_ISSUE = 502
const REMOTE_TITLE = "Already running remotely"

let checkout: string | undefined

/**
 * Harness settings are shared with every later scenario. Keep a copy in the
 * database, so restoring them does not depend on Agent Model validation.
 */
const SAVE_CONFIG =
  "CREATE TABLE IF NOT EXISTS e2e_saved_config AS SELECT * FROM config;"
const RESTORE_CONFIG = `
  ${SAVE_CONFIG}
  DELETE FROM config;
  INSERT INTO config SELECT * FROM e2e_saved_config;
  DROP TABLE e2e_saved_config;
`

const git = (...args: string[]) =>
  execFileSync("git", [
    "-c",
    "user.name=E2E",
    "-c",
    "user.email=e2e@example.com",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ])

const insertIssue = (input: {
  readonly rowNumber: number
  readonly repository: (typeof repositories)[number]
  readonly number: number
  readonly title: string
  readonly now: number
}) => {
  const { repository, number, now } = input
  const display = number === 501 ? displayId(repository.tracker) : number
  return `INSERT INTO issue (
    id, repository_id, issue_number, issue_tracker, issue_native_id,
    issue_display_id, title, body, url, state, github_created_at,
    has_children, created_at, updated_at
  ) VALUES (
    '${id("issue", input.rowNumber)}', '${id("repo", repository.number)}',
    ${number}, '${repository.tracker}', '${number}', '${display}',
    '${input.title}', '', 'https://example.com/issues/${number}', 'OPEN',
    ${now}, 0, ${now}, ${now}
  );`
}

Given(
  "Repositories with OpenCode, with Grok Build and with a Linear tracker",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "rfa-e2e-remote-"))
    checkout = root
    const source = join(root, "source")
    const clone = join(root, "clone.git")
    git("init", "-b", "main", source)
    writeFileSync(join(source, "mise.toml"), '[tools]\nbun = "latest"\n')
    git("-C", source, "add", ".")
    git("-C", source, "commit", "--no-verify", "-m", "Without a bootstrap task")
    git("clone", "--bare", source, clone)
    const now = Date.now()
    const ids = repositories.map(({ number }) => `'${id("repo", number)}'`)
    await seedLiveHarnessAndRestart(`
      ${SAVE_CONFIG}
      UPDATE config SET
        remote_execution = NULL,
        selected_agent_backend = 'opencode',
        agent_backend_configured_at = ${now},
        default_model = '${model}',
        default_thinking_level = NULL,
        review_model = NULL,
        review_thinking_level = NULL;
      DELETE FROM remote_checkout_interval WHERE attempt_id = 'rfa-e2e-remote';
      DELETE FROM remote_checkout_attempt WHERE id = 'rfa-e2e-remote';
      DELETE FROM work_item WHERE repository_id IN (${ids});
      DELETE FROM issue WHERE repository_id IN (${ids});
      DELETE FROM repository WHERE id IN (${ids});
      ${repositories
        .map(
          (repository) => `INSERT INTO repository (
            id, forge, forge_host, project_path, local_path, is_bare, paused,
            issue_tracker, selected_agent_backend, default_model,
            issues_reconciled_at, created_at, updated_at
          ) VALUES (
            '${id("repo", repository.number)}', 'github', 'github.com',
            'e2e-remote/${repository.name}',
            '${repository.number === 1 ? clone : join(root, repository.name)}', 1, 1,
            '${repository.tracker}', '${repository.backend}', '${model}',
            ${now}, ${now}, ${now}
          );
          ${insertIssue({
            rowNumber: repository.number,
            repository,
            number: 501,
            title: `Work on ${repository.name}`,
            now,
          })}`,
        )
        .join("\n")}
      ${insertIssue({
        rowNumber: 4,
        repository: repositories[0],
        number: REMOTE_ISSUE,
        title: REMOTE_TITLE,
        now,
      })}
      INSERT INTO work_item (
        id, repository_id, issue_number, issue_tracker, issue_native_id,
        issue_display_id, issue_url, issue_title, agent_backend, remote, state,
        paused, state_ready_at, created_at, updated_at
      ) VALUES (
        '${id("wi", 1)}', '${id("repo", 1)}', ${REMOTE_ISSUE}, 'github',
        '${REMOTE_ISSUE}', '${REMOTE_ISSUE}', 'https://example.com/issues/502',
        '${REMOTE_TITLE}', 'opencode', 1, 'implement', 1, ${now}, ${now}, ${now}
      );
      INSERT INTO remote_checkout_attempt (
        id, work_item_id, settings, vcpu_second_usd, gb_second_usd, vm_id,
        state, started_at, terminated_at, created_at, updated_at
      ) VALUES (
        'rfa-e2e-remote', '${id("wi", 1)}',
        '{"profile":"runtime","region":"ap-southeast-2","architecture":"ARM_64","memoryMiB":4096,"lifetimeSeconds":28800}',
        0.000027996, 0.000003707, 'mvm-e2e', 'TERMINATED',
        ${now - 60 * MINUTE}, ${now}, ${now}, ${now}
      );
      INSERT INTO remote_checkout_interval (
        id, attempt_id, state, started_at, ended_at
      ) VALUES
        ('rci-e2e-1', 'rfa-e2e-remote', 'running', ${now - 60 * MINUTE}, ${now - 30 * MINUTE}),
        ('rci-e2e-2', 'rfa-e2e-remote', 'suspended', ${now - 30 * MINUTE}, ${now});
    `)
  },
)

const setRemoteExecution = async (remoteExecution: object) => {
  const { config } = await graphqlRequest<{ config: Record<string, unknown> }>(
    `query { config {
      selectedAgentBackend defaultModel defaultThinkingLevel reviewModel
      reviewThinkingLevel maxConcurrentAgentTurns maxConcurrentWorkItems
    } }`,
  )
  await graphqlRequest(
    `mutation ($input: UpdateConfigInput!) {
      updateConfig(input: $input) { defaultModel }
    }`,
    { input: { ...config, remoteExecution } },
  )
}

Given("remote execution is configured", async () => {
  writeControlFile(
    readLiveHarnessState(),
    CONTROL_FILES.awsConfig,
    "[profile runtime]\nregion = ap-southeast-2\n",
  )
  await setRemoteExecution({
    profile: "runtime",
    region: "ap-southeast-2",
    architecture: "ARM_64",
    memoryMiB: 4096,
    lifetimeSeconds: 28_800,
  })
})

After(async () => {
  if (checkout === undefined) return
  const root = checkout
  checkout = undefined
  // Clear the AWS profile first: nothing that fails below may leave it behind.
  writeControlFile(readLiveHarnessState(), CONTROL_FILES.awsConfig, "")
  writeControlFile(readLiveHarnessState(), CONTROL_FILES.experimental, "1")
  try {
    await seedLiveHarnessAndRestart(RESTORE_CONFIG)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const restartHarness = async (experimental: boolean) => {
  writeControlFile(
    readLiveHarnessState(),
    CONTROL_FILES.experimental,
    experimental ? "1" : "0",
  )
  await seedLiveHarnessAndRestart("")
}

When("the Harness restarts without --experimental", () => restartHarness(false))
When("the Harness restarts with --experimental", () => restartHarness(true))

const openSettings = async (page: Page) => {
  await page.goto("/settings")
  const dialog = page.getByRole("dialog", { name: "Harness settings" })
  await expect(
    dialog.getByRole("button", { name: "Save settings" }),
  ).toBeEnabled()
  return dialog
}

Then(
  "Settings omits remote execution and keeps the saved configuration on Save",
  async ({ page }) => {
    const dialog = await openSettings(page)
    await expect(
      dialog.getByLabel("Configure AWS Lambda MicroVMs"),
    ).toHaveCount(0)
    await expect(dialog.getByLabel("AWS profile")).toHaveCount(0)
    await dialog.getByRole("button", { name: "Save settings" }).click()
    await expect(dialog).toBeHidden()
  },
)

Then(
  "Settings shows the saved remote execution configuration",
  async ({ page }) => {
    const dialog = await openSettings(page)
    await expect(
      dialog.getByLabel("Configure AWS Lambda MicroVMs"),
    ).toBeChecked()
    await expect(dialog.getByLabel("AWS profile")).toHaveValue("runtime")
  },
)

const openMenu = async (
  page: Page,
  repository: (typeof repositories)[number],
) => {
  const row = page
    .getByRole("listitem")
    .filter({ hasText: `Work on ${repository.name}` })
    .last()
  await row.getByRole("button", { name: /^Actions for issue/ }).click()
  const menu = page.getByRole("menu")
  await expect(menu.getByRole("menuitem", { name: "Build only" })).toBeVisible()
  return {
    row,
    remote: menu.getByRole("menuitem", { name: "Implement remotely" }),
  }
}

Then("no Repository offers Implement remotely", async ({ page }) => {
  for (const repository of repositories) {
    const { remote } = await openMenu(page, repository)
    await expect(remote).toHaveCount(0)
    await page.keyboard.press("Escape")
  }
})

Then(
  "only the OpenCode Repository offers Implement remotely, disabled for its missing bootstrap task",
  async ({ page }) => {
    const [openCode, ...others] = repositories
    const { remote } = await openMenu(page, openCode)
    await expect(remote).toHaveAccessibleDescription(
      /declaring a bootstrap task/,
    )
    await expect(remote).toBeDisabled()
    await page.keyboard.press("Escape")
    for (const repository of others) {
      const menu = await openMenu(page, repository)
      await expect(menu.remote).toHaveCount(0)
      await page.keyboard.press("Escape")
    }
  },
)

Then(
  "its earlier remote Work Item has a Remote badge on Repos and Pipeline",
  async ({ page }) => {
    const badge = page
      .getByRole("listitem")
      .filter({ hasText: REMOTE_TITLE })
      .getByText("Remote", { exact: true })
    await expect(badge).toBeVisible()
    await page.goto("/")
    await expect(badge).toBeVisible()
  },
)

Then(
  "the badge shows the MicroVM details and estimated AWS cost",
  async ({ page }) => {
    await page
      .getByRole("listitem")
      .filter({ hasText: REMOTE_TITLE })
      .getByRole("button", { name: "Remote", exact: true })
      .click()
    const dialog = page.getByRole("dialog", { name: "Estimated AWS cost" })
    for (const row of [
      "Region ap-southeast-2",
      "Architecture ARM64",
      "MicroVM state TERMINATED",
      "Running time 30m",
      "Suspended time 30m",
      "Remaining lifetime 0s",
      /^Estimated baseline compute USD\s0\.1275$/,
      /^Estimated gross suspension savings USD\s0\.1275$/,
    ])
      await expect(dialog.getByRole("row", { name: row })).toBeVisible()
    await dialog.getByRole("button", { name: "Close" }).click()
    await expect(dialog).toBeHidden()
  },
)

Then("Statistics shows the remote execution costs", async ({ page }) => {
  await page.goto("/statistics?window=all")
  const remote = page.getByRole("region", { name: "Remote execution" })
  await expect(remote).toContainText(/Estimated AWS spendUSD\s0\.1275/)
  await expect(remote).toContainText(/suspension savingsUSD\s0\.1275/)
  await expect(remote).toContainText("Running time30m")
  await expect(remote).toContainText("Suspended time30m")
  await expect(remote).toContainText(
    "No remote Work Item completed in these dates",
  )
})

Given(
  "the menu's check finds the OpenCode Repository ready",
  async ({ page }) => {
    await page.route(E2E_GRAPHQL_URL, (route) =>
      route.request().postData()?.includes("remoteExecutionProblem")
        ? route.fulfill({ json: { data: { remoteExecutionProblem: null } } })
        : route.fallback(),
    )
  },
)

When("I choose Implement remotely", async ({ page }) => {
  const { remote } = await openMenu(page, repositories[0])
  await expect(remote).toBeEnabled()
  await remote.click()
})

Then(
  "Repos shows the Harness's reason and the Issue can still be started",
  async ({ page }) => {
    const row = page
      .getByRole("listitem")
      .filter({ hasText: "Work on opencode" })
      .last()
    await expect(row.getByRole("alert")).toContainText(
      "declaring a bootstrap task",
    )
    await expect(
      row.getByRole("button", { name: "Implement issue #501" }),
    ).toBeEnabled()
  },
)
