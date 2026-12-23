/**
 * Fresh-browser proof that View session in OpenCode lands on the requested Session.
 *
 * Isolated OpenCode servers only (`serve`, private XDG dirs). The production
 * Harness is a child process with its own database. Nothing here writes the
 * operator's service registration, configuration, or live Work Items.
 */
import { type ChildProcess, spawn } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { type BrowserContext, chromium, expect } from "@playwright/test"
import {
  mintOpenCodeSessionHandoff,
  openCodeBasicAuthHeaders,
  resolveOpenCodeWebServer,
  selectOpenCodeHandoffServer,
} from "@ready-for-agent/opencode"
import { Database } from "bun:sqlite"

const harnessRoot = resolve(import.meta.dir, "..")
const distServer = resolve(harnessRoot, "dist/server/server.js")

if (!existsSync(distServer)) {
  console.error(
    `Production build missing at ${distServer}. Run harness:build before this test.`,
  )
  process.exit(1)
}

const passwordFor = () => `handoff-${crypto.randomUUID()}`

const reservePort = (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        server.close()
        reject(new Error("could not reserve a port"))
        return
      }
      const { port } = address
      server.close(() => resolvePort(port))
    })
  })

type IsolatedServer = {
  readonly baseUrl: string
  readonly password: string
  readonly stop: () => Promise<void>
}

const startOpenCode = async (label: string): Promise<IsolatedServer> => {
  const root = mkdtempSync(join(tmpdir(), `rfa-handoff-${label}-`))
  const port = await reservePort()
  const password = passwordFor()
  const env = {
    ...process.env,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_SERVER_PASSWORD: password,
  }
  for (const dir of [
    env.HOME,
    env.XDG_CONFIG_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
    join(root, "proj"),
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  const proc = spawn(
    "opencode",
    ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: join(root, "proj"),
      env,
      stdio: "ignore",
    },
  )
  const baseUrl = `http://127.0.0.1:${String(port)}`
  const headers = openCodeBasicAuthHeaders(password)
  const deadline = Date.now() + 20_000
  let ready = false
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/info`, { headers })
      if (response.ok) {
        ready = true
        break
      }
    } catch {
      // starting
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200))
  }
  if (!ready) {
    proc.kill()
    throw new Error(`${label} OpenCode server did not become ready`)
  }
  return {
    baseUrl,
    password,
    stop: async () => {
      proc.kill()
      await new Promise((resolveWait) =>
        proc.once("exit", () => resolveWait(undefined)),
      )
    },
  }
}

const createSession = async (
  server: IsolatedServer,
  title: string,
  location?: { directory: string },
) => {
  const response = await fetch(`${server.baseUrl}/api/session`, {
    method: "POST",
    headers: {
      ...openCodeBasicAuthHeaders(server.password),
      "content-type": "application/json",
    },
    body: JSON.stringify({ title, location }),
  })
  if (!response.ok) {
    throw new Error(`create session failed ${response.status}`)
  }
  const body = (await response.json()) as {
    data?: { id?: string; projectID?: string }
  }
  const { id, projectID } = body.data ?? {}
  if (!id?.startsWith("ses_") || !projectID) {
    throw new Error("isolated server did not return session and project IDs")
  }
  return { id, projectID }
}

const homeAction = /^(Search sessions|Add project|New session)$/

// OpenCode 2.4 sets a cookie on redirect; 2.6 finishes signing in within
// OpenCode Web. Wait for the app to load its authenticated session list.
const signedIn = (context: BrowserContext, origin: string) =>
  context.waitForEvent("response", (response) => {
    const url = new URL(response.url())
    return (
      url.origin === origin && url.pathname === "/api/session" && response.ok()
    )
  })

const redeemInFreshBrowser = async (input: {
  readonly connectUrl: string
  readonly sessionUrl: string
  readonly sessionId: string
  readonly title: string
  readonly targetOrigin: string
}): Promise<void> => {
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const ready = signedIn(context, input.targetOrigin)
    await page.goto(input.connectUrl).catch(() => {
      throw new Error("Could not open OpenCode sign-in")
    })
    await ready
    await page.getByText(homeAction).first().waitFor()
    await page.goto(input.sessionUrl)
    await page.getByText(input.title, { exact: true }).first().waitFor()
    if (
      page.url() !== input.sessionUrl ||
      !page.url().endsWith(input.sessionId)
    ) {
      throw new Error("Wrong OpenCode session")
    }
  } finally {
    await browser.close()
  }
}

const assertMode = async (input: {
  readonly mode: "owned" | "explicit" | "shared"
  readonly target: IsolatedServer
  readonly decoy: IsolatedServer
  readonly sessionId: string
}): Promise<void> => {
  const headers = openCodeBasicAuthHeaders(input.target.password)
  const selected = selectOpenCodeHandoffServer({
    connection:
      input.mode === "owned"
        ? {
            kind: "dedicated",
            baseUrl: input.target.baseUrl,
            headers,
          }
        : input.mode === "explicit"
          ? {
              kind: "explicit",
              baseUrl: input.target.baseUrl,
              headers,
            }
          : { kind: "default" },
    discovered:
      input.mode === "shared"
        ? { baseUrl: input.target.baseUrl, headers }
        : {
            baseUrl: input.decoy.baseUrl,
            headers: openCodeBasicAuthHeaders(input.decoy.password),
          },
  })
  const handoff = await mintOpenCodeSessionHandoff({
    server: await resolveOpenCodeWebServer(selected),
    sessionId: input.sessionId,
  })
  if (handoff.kind !== "ready") {
    throw new Error(`${input.mode} handoff unavailable: ${handoff.message}`)
  }
  if (!handoff.launch.connectUrl.startsWith(input.target.baseUrl)) {
    throw new Error(`${input.mode} connect URL pointed at the wrong server`)
  }
  if (handoff.launch.connectUrl.includes(input.target.password)) {
    throw new Error(`${input.mode} connect URL contained the server password`)
  }
  await redeemInFreshBrowser({
    ...handoff.launch,
    sessionId: input.sessionId,
    title: "handoff fixture",
    targetOrigin: input.target.baseUrl,
  })
}

const seedWorkItem = (
  dbPath: string,
  sessionId: string,
  repo: 1 | 2,
): string => {
  const workItemId = `wi-01KZD5HAND0FF000000000000${repo}`
  const repositoryId = `repo-01KZD5HAND0FF00000000000${repo}`
  const issueId = `issue-01KZD5HAND0FF0000000000${repo}`
  const db = new Database(dbPath)
  const now = Date.now()
  db.exec(`
    INSERT OR IGNORE INTO config (
      id, selected_agent_backend, default_model, default_thinking_level,
      review_model, review_thinking_level, backend_model_prefs,
      max_concurrent_agent_turns, max_concurrent_work_items,
      created_at, updated_at
    ) VALUES (
      'default', 'opencode', 'test-model-a', NULL, NULL, NULL, '{}', 2, 5, ${now}, ${now}
    );
    UPDATE config SET default_model = 'test-model-a' WHERE id = 'default';
    INSERT INTO repository (
      id, forge, forge_host, project_path, local_path, is_bare, paused,
      issues_reconciled_at, created_at, updated_at
    ) VALUES (
      '${repositoryId}', 'github', 'github.com', 'e2e/opencode-handoff-${repo}',
      '/tmp/${repositoryId}', 0, 1, ${now}, ${now}, ${now}
    );
    INSERT INTO issue (
      id, repository_id, issue_number, issue_tracker, issue_native_id,
      issue_display_id, title, body, url, state,
      github_created_at, has_children, created_at, updated_at
    ) VALUES (
      '${issueId}', '${repositoryId}', 901, 'github', '901', '901',
      'OpenCode handoff fixture', '', 'https://example.invalid/issues/901',
      'OPEN', ${now}, 0, ${now}, ${now}
    );
    INSERT INTO work_item (
      id, repository_id, issue_number, issue_tracker, issue_native_id,
      issue_display_id, issue_url, issue_title, agent_backend,
      state, state_ready_at, paused, session_id,
      created_at, updated_at
    ) VALUES (
      '${workItemId}', '${repositoryId}', 901, 'github', '901', '901',
      'https://example.invalid/issues/901', 'OpenCode handoff fixture', 'opencode',
      'implement', ${now}, 0, '${sessionId}', ${now}, ${now}
    );
  `)
  db.close()
  return workItemId
}

const waitForHealth = async (url: string): Promise<void> => {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "query { health }" }),
      })
      if (response.ok) {
        const body = (await response.json()) as { data?: { health?: boolean } }
        if (body.data?.health === true) return
      }
    } catch {
      // starting
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  throw new Error("production Harness did not become ready")
}

const run = async (): Promise<void> => {
  const target = await startOpenCode("target")
  const decoy = await startOpenCode("decoy")
  let harness: ChildProcess | undefined
  try {
    const runDir = mkdtempSync(join(tmpdir(), "rfa-handoff-harness-"))
    const { id: sessionId, projectID } = await createSession(
      target,
      "handoff fixture",
    )
    const { id: secondId } = await createSession(target, "second fixture")
    const { id: otherRepoSession, projectID: otherProjectID } =
      await createSession(target, "other repository", {
        directory: mkdtempSync(join(runDir, "other-repo-")),
      })
    expect(otherProjectID).not.toBe(projectID)
    await createSession(decoy, "decoy session")

    for (const mode of ["owned", "explicit", "shared"] as const) {
      await assertMode({ mode, target, decoy, sessionId })
    }

    const dbPath = join(runDir, "harness.db")
    const binDir = join(runDir, "bin")
    const stateDir = join(runDir, "state")
    mkdirSync(binDir)
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(runDir, "home"), { recursive: true })
    writeFileSync(
      join(binDir, "opencode"),
      `#!/usr/bin/env bash
set -u
if [ "\${1-}" = "--version" ]; then
  echo "opencode v2.0.32"
  exit 0
fi
if [ "\${1-}" = "service" ]; then
  echo "http://127.0.0.1:9"
  exit 0
fi
echo "[]"
exit 0
`,
    )
    chmodSync(join(binDir, "opencode"), 0o755)
    const port = await reservePort()
    const harnessUrl = `http://127.0.0.1:${String(port)}`
    harness = spawn(
      process.execPath,
      [
        "--conditions",
        "@ready-for-agent/source",
        resolve(harnessRoot, "server.ts"),
      ],
      {
        cwd: harnessRoot,
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          KEYMAXXER_ENABLED: "false",
          KEYMAXXER_SIDECAR_URL: "",
          SQLITE_DATABASE_PATH: dbPath,
          PORT: String(port),
          NO_BROWSER: "1",
          HOME: join(runDir, "home"),
          XDG_STATE_HOME: stateDir,
          READY_FOR_AGENT_OPENCODE_SERVER: target.baseUrl,
          OPENCODE_PASSWORD: target.password,
        },
        stdio: "ignore",
      },
    )
    await waitForHealth(`${harnessUrl}/graphql`)
    const workItemId = seedWorkItem(dbPath, sessionId, 1)
    const otherWorkItemId = seedWorkItem(dbPath, otherRepoSession, 2)

    const browser = await chromium.launch({ headless: true })
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      await page.goto(`${harnessUrl}/`)
      await page.waitForLoadState("domcontentloaded")
      const homeText = await page.locator("body").textContent()
      if (homeText?.includes("View session")) {
        throw new Error("main page shows View session outside the dialog")
      }
      let pairRequests = 0
      page.on("request", (request) => {
        if (request.postData()?.includes("openOpenCodeSession")) pairRequests++
      })
      await page.goto(`${harnessUrl}/session/${workItemId}/telemetry`)
      const usage = page.getByRole("dialog")
      const link = usage.getByRole("link", { name: "View session" })
      const close = usage.getByRole("button", { name: "Close" })
      const footer = link.locator("..")
      const connectButton = usage.locator("details").getByRole("button", {
        name: "Connect to OpenCode",
      })
      const help = usage.getByText("Need help signing in?", { exact: true })
      const guidance = usage.getByText(
        /In this browser profile, one sign-in works across repositories/,
      )
      await expect(link).toBeVisible()
      await expect(footer).toHaveCSS("justify-content", /^(flex-|flow-)?end$/)
      await expect(footer).toHaveCSS("flex-wrap", "nowrap")
      await expect(footer.locator(":scope > *")).toHaveText([
        "View session",
        "Close",
      ])
      await expect(connectButton).toBeHidden()
      await expect(usage).not.toContainText("First time using this server")
      await expect(help).toBeVisible()
      await expect(guidance).toBeHidden()
      await close.focus()
      await page.keyboard.press("Shift+Tab")
      await expect(link).toBeFocused()
      await page.keyboard.press("Shift+Tab")
      await expect(help).toBeFocused()
      await page.keyboard.press("Enter")
      await expect(guidance).toBeVisible()
      await expect(connectButton).toBeVisible()
      await expect(guidance).toContainText("same OpenCode server")
      await expect(guidance).toContainText(
        "Connect to OpenCode, sign in, then return here and choose View session",
      )
      await page.keyboard.press("Space")
      await expect(guidance).toBeHidden()
      await expect(connectButton).toBeHidden()
      expect(pairRequests).toBe(0)

      const connect = async () => {
        await expect(connectButton).toBeHidden()
        await help.click()
        const ready = signedIn(context, target.baseUrl)
        const opened = context.waitForEvent("page")
        await connectButton.click()
        const signIn = await opened
        await ready
        await signIn.getByText(homeAction).first().waitFor()
        await signIn.close()
      }
      const open = async (
        id: string,
        title: string,
        expectedRequests: number,
        clearSiteData = false,
      ) => {
        const expected = await link.getAttribute("href")
        const key = Buffer.from(target.baseUrl).toString("base64url")
        if (
          expected !== `${target.baseUrl}/server/${key}/session/${id}` &&
          expected !== `${target.baseUrl}/?session=${id}`
        ) {
          throw new Error("Wrong session link")
        }
        const opened = context.waitForEvent("page")
        await link.click()
        const session = await opened
        await session.getByText(title, { exact: true }).first().waitFor()
        if (session.url() !== expected || pairRequests !== expectedRequests) {
          throw new Error(
            "Session changed or an unexpected pairing was requested",
          )
        }
        // Simulate clearing site data on both cookie and token-based versions.
        if (clearSiteData) {
          await session.evaluate(() => localStorage.clear())
        }
        await session.close()
      }
      await connect()
      await open(sessionId, "handoff fixture", 1)
      // Keep this direct entry in history: Close replaces the current entry.
      await page.evaluate(() =>
        history.pushState(history.state, "", location.href),
      )
      await close.click()
      await page.waitForURL(`${harnessUrl}/`)
      const db = new Database(dbPath)
      db.query("UPDATE work_item SET session_id = ? WHERE id = ?").run(
        secondId,
        workItemId,
      )
      db.close()
      // Back reopens the same Work Item without clearing the query cache.
      await page.goBack()
      await open(secondId, "second fixture", 1)
      await expect(connectButton).toBeHidden()

      // One sign-in also covers a different repository on the same server.
      await page.goto(`${harnessUrl}/session/${otherWorkItemId}/telemetry`)
      await open(otherRepoSession, "other repository", 1)
      await page.reload()
      await open(otherRepoSession, "other repository", 1, true)
      await context.clearCookies()
      await connect()
      await open(otherRepoSession, "other repository", 2)

      await page.route("**/graphql", (route) =>
        route.request().postData()?.includes("openOpenCodeSession")
          ? route.abort()
          : route.continue(),
      )
      await connectButton.click()
      const failure = usage.getByRole("alert")
      await expect(failure).toBeVisible()
      await expect(failure).toContainText("try Connect to OpenCode again")
      await expect(guidance).toBeVisible()
    } finally {
      await browser.close()
    }
    console.log("opencode session handoff browser proof passed")
  } finally {
    harness?.kill()
    await target.stop()
    await decoy.stop()
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error)
  process.exit(1)
})
