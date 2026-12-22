import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { makeFileDatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  makeRepositoryWebhooks,
  readWebhookDestinations,
} from "../src/server/repository-webhooks.js"
import { expect, test } from "bun:test"

test("pairing accepts HTTPS and rejects invalid configuration without exposing its key", () => {
  const root = mkdtempSync(join(tmpdir(), "webhook-pairing-"))
  const path = join(root, "paired.json")
  const environment = { READY_FOR_AGENT_WEBHOOKS_FILE: path }
  try {
    const destination = {
      routine: { url: "https://example.org/hook", bearerKey: "fixture-key" },
    }
    writeFileSync(path, JSON.stringify(destination), { mode: 0o600 })
    expect(readWebhookDestinations(environment)).toEqual(destination)
    destination.routine.url = "http://example.org"
    writeFileSync(path, JSON.stringify(destination))
    expect(() => readWebhookDestinations(environment)).toThrow(
      /^Cannot read paired destinations from READY_FOR_AGENT_WEBHOOKS_FILE$/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("discovers webhook destinations from XDG or the harness user's home", () => {
  const root = mkdtempSync(join(tmpdir(), "webhook-pairing-"))
  const home = join(root, "home")
  const xdg = join(root, "xdg")
  const homeConfig = join(home, ".config", "ready-for-agent")
  const xdgConfig = join(xdg, "ready-for-agent")
  const destination = {
    url: "https://example.org/hook",
    bearerKey: "fixture-key",
  }
  try {
    mkdirSync(homeConfig, { recursive: true })
    writeFileSync(
      join(homeConfig, "webhooks.json"),
      JSON.stringify({ home: destination }),
    )
    expect(readWebhookDestinations({ HOME: home })).toEqual({
      home: destination,
    })
    expect(
      readWebhookDestinations({
        HOME: home,
        XDG_CONFIG_HOME: "relative",
        READY_FOR_AGENT_WEBHOOKS_FILE: "",
      }),
    ).toEqual({ home: destination })

    const environment = { HOME: home, XDG_CONFIG_HOME: xdg }
    expect(readWebhookDestinations(environment)).toEqual({})
    mkdirSync(xdgConfig, { recursive: true })
    writeFileSync(
      join(xdgConfig, "webhooks.json"),
      JSON.stringify({ xdg: destination }),
    )
    expect(readWebhookDestinations(environment)).toEqual({ xdg: destination })

    const override = join(root, "paired.json")
    const explicit = { ...environment, READY_FOR_AGENT_WEBHOOKS_FILE: override }
    expect(() => readWebhookDestinations(explicit)).toThrow(
      /^Cannot read paired destinations from READY_FOR_AGENT_WEBHOOKS_FILE$/,
    )
    writeFileSync(override, JSON.stringify({ custom: destination }))
    expect(readWebhookDestinations(explicit)).toEqual({ custom: destination })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("reports unreadable or invalid default webhook configuration without exposing its contents", () => {
  const root = mkdtempSync(join(tmpdir(), "webhook-pairing-"))
  const path = join(root, "ready-for-agent", "webhooks.json")
  const readDefault = () => readWebhookDestinations({ XDG_CONFIG_HOME: root })
  const error = new Error(`Cannot read paired destinations from ${path}`)
  try {
    expect(readDefault()).toEqual({})
    mkdirSync(path, { recursive: true })
    expect(readDefault).toThrow(error)
    rmdirSync(path)
    writeFileSync(path, '{"bearerKey":"fixture-key",')
    expect(readDefault).toThrow(error)
    rmSync(path)

    const target = join(root, "mounted-webhooks.json")
    symlinkSync(target, path)
    expect(readDefault).toThrow(error)
    const destinations = {
      routine: { url: "https://example.org/hook", bearerKey: "fixture-key" },
    }
    writeFileSync(target, JSON.stringify(destinations))
    expect(readDefault()).toEqual(destinations)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Allow for the 10-second HTTP timeout, database restarts and retry checks.
test("paired filters survive restart and retry only matching observations", async () => {
  const root = mkdtempSync(join(tmpdir(), "repository-webhooks-"))
  const open = () =>
    ManagedRuntime.make(
      DbServiceLive.pipe(
        Layer.provideMerge(makeFileDatabaseTest(join(root, "db"))),
      ),
    )
  let runtime = open()
  const received: { authorization: string | null; body: string }[] = []
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push({
        authorization: request.headers.get("authorization"),
        body: await request.text(),
      })
      return new Response(null, { status: received.length === 1 ? 503 : 202 })
    },
  })
  const service = makeRepositoryWebhooks({
    routine: { url: receiver.url.href, bearerKey: "fixture-key" },
  })
  try {
    let hooks = await runtime.runPromise(service)
    const db = await runtime.runPromise(DbService)
    const sql = await runtime.runPromise(SqlClient.SqlClient)
    const repo = (name: string) =>
      runtime.runPromise(
        db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: `test/${name}`,
          localPath: `/${name}`,
          isBare: false,
        }),
      )
    const [watched, other] = [await repo("watched"), await repo("other")]
    const issue = (
      repositoryId: string,
      issueNumber: number,
      blocked = false,
    ) =>
      runtime.runPromise(
        db.storeIssue({
          repositoryId,
          issueNumber,
          state: "OPEN",
          title: `Issue ${issueNumber}`,
          body: "",
          url: `https://example.org/${issueNumber}`,
          githubCreatedAt: new Date(),
          issueAuthor: null,
          parent: null,
          parentPosition: null,
          hasChildren: false,
          blockedBy: blocked
            ? [
                {
                  issueNumber: 1,
                  nativeId: "1",
                  displayId: "1",
                  issueUrl: "https://example.org/1",
                },
              ]
            : [],
        }),
      )
    const reconcile = (repositoryId: string) =>
      runtime.runPromise(db.markIssuesReconciled(repositoryId, new Date()))
    await issue(watched.id, 1)
    const watch = () =>
      hooks.subscriptions.subscribe(watched.id, "routine", [
        "work_available",
        "pr_merged",
        "attention_needed",
      ])
    expect(await watch()).toEqual(await watch())
    await hooks.subscriptions.subscribe(other.id, "routine", ["pr_merged"])
    await reconcile(watched.id)
    await issue(other.id, 2)
    await reconcile(other.id)
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(false)
    await issue(watched.id, 2)
    await issue(watched.id, 3, true)
    await reconcile(watched.id)
    await reconcile(watched.id)
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(true)
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(false)
    expect(JSON.parse(received[0]!.body)).toMatchObject({
      repositoryId: watched.id,
      type: "work_available",
      candidates: [
        { issueNumber: 2, action: "IMPLEMENT_NOW" },
        { issueNumber: 3, action: "QUEUE" },
      ],
    })
    expect(received[0]?.authorization).toBe("Bearer fixture-key")
    expect(received[0]?.body).not.toContain("fixture-key")
    // Removing the blocker changes issue 3's action, but it was already
    // announced as a candidate. Neither action change is a new intake entry.
    await issue(watched.id, 3)
    await reconcile(watched.id)
    await issue(watched.id, 3, true)
    await reconcile(watched.id)
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(false)
    await runtime.runPromise(sql`INSERT INTO work_item
      (id,repository_id,issue_number,issue_native_id,issue_display_id,pull_request_number,state,state_ready_at,created_at,updated_at)
      VALUES ('wi-test',${watched.id},2,'2','2',42,'implement',0,0,0)`)
    await runtime.runPromise(db.notifyWorkItemsChanged(watched.id))
    await runtime.runPromise(db.recordConfirmedMerge("wi-test", 43))
    await runtime.runPromise(db.recordConfirmedMerge("wi-test", 42))
    await runtime.runPromise(db.recordConfirmedMerge("wi-test", 42))
    await runtime.runPromise(
      sql`UPDATE work_item SET state='failed', failure_message='Choose target' WHERE id='wi-test'`,
    )
    // Stop after the failure both enters Attention and releases issue 2,
    // before the post-commit notification can record either event.
    await runtime.dispose()
    runtime = open()
    hooks = await runtime.runPromise(service)
    const reopened = await runtime.runPromise(SqlClient.SqlClient)
    // Move the scheduled retry into the past without waiting on wall time.
    await runtime.runPromise(
      reopened`UPDATE webhook_delivery SET available_at=0 WHERE attempts=1`,
    )
    while (await runtime.runPromise(hooks.deliverNext)) {}
    expect(received.map((r) => JSON.parse(r.body))).toEqual([
      JSON.parse(received[0]!.body),
      JSON.parse(received[0]!.body),
      expect.objectContaining({
        type: "pr_merged",
        workItemId: "wi-test",
        pullRequestNumber: 42,
      }),
      expect.objectContaining({
        type: "attention_needed",
        workItemId: "wi-test",
        reason: "Choose target",
      }),
      expect.objectContaining({
        type: "work_available",
        candidates: [expect.objectContaining({ issueNumber: 2 })],
      }),
    ])
    const subscriptions = await hooks.subscriptions.list(watched.id)
    const attention = subscriptions.find(
      (sub) => sub.eventType === "attention_needed",
    )!
    const live = await runtime.runPromise(DbService)
    await runtime.runPromise(
      reopened`UPDATE work_item SET state='implement' WHERE id='wi-test'`,
    )
    await runtime.runPromise(live.notifyWorkItemsChanged(watched.id))
    await runtime.runPromise(
      reopened`UPDATE work_item SET state='failed' WHERE id='wi-test'`,
    )
    await runtime.runPromise(live.notifyWorkItemsChanged(watched.id))
    expect(await hooks.subscriptions.cancel(other.id, attention.id)).toEqual({
      cancelled: false,
    })
    expect(await hooks.subscriptions.cancel(watched.id, attention.id)).toEqual({
      cancelled: true,
    })
    // The failure also releases issue 2 for Intake again.
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(true)
    expect(JSON.parse(received.at(-1)!.body)).toMatchObject({
      type: "work_available",
      candidates: [{ issueNumber: 2 }],
    })
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(false)

    // A transient enqueue failure must recover even if no more Work Items change.
    const persistentWatch = await hooks.subscriptions.subscribe(
      watched.id,
      "routine",
      ["attention_needed"],
    )
    expect(
      persistentWatch.some((sub) => sub.eventType === "attention_needed"),
    ).toBe(true)
    await runtime.runPromise(
      reopened`UPDATE work_item SET state='implement' WHERE id='wi-test'`,
    )
    await runtime.runPromise(live.notifyWorkItemsChanged(watched.id))
    await runtime.runPromise(reopened`CREATE TEMP TRIGGER reject_webhook BEFORE INSERT ON webhook_delivery
      BEGIN SELECT RAISE(ABORT, 'fixture observation failure'); END`)
    await runtime.runPromise(
      reopened`UPDATE work_item SET state='failed', failure_message='Retry observation' WHERE id='wi-test'`,
    )
    await runtime.runPromise(live.notifyWorkItemsChanged(watched.id))
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(false)
    await runtime.runPromise(reopened`DROP TRIGGER reject_webhook`)
    const deadline = Date.now() + 4000
    const previousCount = received.length
    while (received.length < previousCount + 2 && Date.now() < deadline) {
      if (!(await runtime.runPromise(hooks.deliverNext))) await Bun.sleep(25)
    }
    expect(received.length).toBe(previousCount + 2)
    expect(received.slice(-2).map((entry) => JSON.parse(entry.body))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "work_available",
          candidates: [expect.objectContaining({ issueNumber: 2 })],
        }),
        expect.objectContaining({
          type: "attention_needed",
          reason: "Retry observation",
        }),
      ]),
    )

    // Reject only delivery writes. The completed reconciliation and the exact
    // forge confirmation must commit and survive a restart before any retry.
    await runtime.runPromise(
      reopened`UPDATE issue SET state='CLOSED' WHERE repository_id=${watched.id} AND issue_number=3`,
    )
    await runtime.runPromise(live.markIssuesReconciled(watched.id, new Date()))
    await runtime.runPromise(reopened`CREATE TEMP TRIGGER reject_delivery BEFORE INSERT ON webhook_delivery
      BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`)
    await runtime.runPromise(
      reopened`UPDATE work_item SET pull_request_number=44 WHERE id='wi-test'`,
    )
    await runtime.runPromise(live.recordConfirmedMerge("wi-test", 44))
    await runtime.runPromise(
      reopened`UPDATE issue SET state='OPEN' WHERE repository_id=${watched.id} AND issue_number=3`,
    )
    const reconciledAt = new Date()
    await runtime.runPromise(
      live.markIssuesReconciled(watched.id, reconciledAt),
    )
    expect(
      await runtime.runPromise(
        reopened`SELECT issues_reconciled_at FROM repository WHERE id=${watched.id}`,
      ),
    ).toEqual([{ issues_reconciled_at: reconciledAt.getTime() }])
    expect(await runtime.runPromise(hooks.deliverNext)).toBe(false)
    await runtime.dispose()
    runtime = open()
    hooks = await runtime.runPromise(service)
    const recoveryStart = received.length
    while (await runtime.runPromise(hooks.deliverNext)) {}
    const recovered = received
      .slice(recoveryStart)
      .map((entry) => JSON.parse(entry.body))
    expect(recovered).toHaveLength(2)
    expect(recovered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "pr_merged",
          workItemId: "wi-test",
          pullRequestNumber: 44,
        }),
        expect.objectContaining({
          type: "work_available",
          candidates: [
            expect.objectContaining({ issueNumber: 3, action: "QUEUE" }),
          ],
        }),
      ]),
    )
  } finally {
    await receiver.stop(true)
    await runtime.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)
