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
import { Effect, Fiber, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest, makeFileDatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  makeRepositoryWebhooks,
  readWebhookDestinations,
} from "../src/server/repository-webhooks.js"
import { expect, test } from "bun:test"

const startedAt = Date.parse("2026-12-24T00:00:00Z")
const clockAt = (now: number) =>
  Layer.effectDiscard(TestClock.setTime(now)).pipe(
    Layer.provideMerge(TestClock.layer()),
  )

/** Real I/O runs in between, so advance only once something is sleeping. */
const waitForSleepUntil = async (
  runtime: { runPromise: typeof Effect.runPromise },
  wakeAt: number,
) => {
  const clock = await runtime.runPromise(
    TestClock.testClockWith(Effect.succeed),
  )
  await expect
    .poll(() => clock.stateUnsafe().sleeps.map(([at]) => at))
    .toContain(wakeAt)
}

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

test("a failed delivery waits for its retry instant and cancellation stops it", async () => {
  const runtime = ManagedRuntime.make(
    DbServiceLive.pipe(
      Layer.provideMerge(DatabaseTest),
      Layer.provideMerge(clockAt(startedAt)),
    ),
  )
  const deliveries = () =>
    runtime.runPromise(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql`SELECT attempts, available_at FROM webhook_delivery ORDER BY id`,
      ),
    )
  const setTime = (now: number) => runtime.runPromise(TestClock.setTime(now))
  let received = 0
  let respond = async () => new Response(null, { status: 503 })
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      received += 1
      return respond()
    },
  })
  try {
    const hooks = await runtime.runPromise(
      makeRepositoryWebhooks({
        routine: { url: receiver.url.href, bearerKey: "fixture-key" },
      }),
    )
    const deliver = () => runtime.runPromise(hooks.deliverNext)
    const repository = await runtime.runPromise(
      Effect.flatMap(DbService, (db) =>
        db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "test/retry",
          localPath: "/retry",
          isBare: false,
        }),
      ),
    )
    const [subscription] = await hooks.subscriptions.subscribe(
      repository.id,
      "routine",
      ["pr_merged"],
    )
    await runtime.runPromise(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql`INSERT INTO webhook_delivery(id,subscription_id,payload) VALUES ('delivery',${subscription!.id},'{}')`,
      ),
    )

    // The delay starts when the attempt fails, not when it was leased.
    const failedAt = startedAt + 500
    let leased: unknown
    respond = async () => {
      leased = await deliveries()
      await setTime(failedAt)
      return new Response(null, { status: 503 })
    }
    expect(await deliver()).toBe(true)
    expect(leased).toEqual([{ attempts: 1, available_at: startedAt + 30_000 }])
    const firstRetry = failedAt + 1_000
    expect(await deliveries()).toEqual([
      { attempts: 1, available_at: firstRetry },
    ])

    await setTime(firstRetry - 1)
    expect(await deliver()).toBe(false)
    expect(received).toBe(1)
    respond = async () => new Response(null, { status: 503 })
    await setTime(firstRetry)
    expect(await deliver()).toBe(true)
    expect(received).toBe(2)
    const secondRetry = firstRetry + 2_000
    expect(await deliveries()).toEqual([
      { attempts: 2, available_at: secondRetry },
    ])

    // Stopping an idle worker leaves the retry stored and unsent.
    const idle = runtime.runFork(hooks.worker)
    await waitForSleepUntil(runtime, firstRetry + 1_000)
    await runtime.runPromise(Fiber.interrupt(idle))
    await setTime(secondRetry)
    expect(received).toBe(2)
    expect(await deliveries()).toEqual([
      { attempts: 2, available_at: secondRetry },
    ])

    // Stopping it during a request leaves the lease to expire.
    const requested = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<Response>()
    respond = () => {
      requested.resolve()
      return finish.promise
    }
    const busy = runtime.runFork(hooks.worker)
    await requested.promise
    await runtime.runPromise(Fiber.interrupt(busy))
    finish.resolve(new Response(null, { status: 202 }))
    expect(received).toBe(3)
    const leaseEnd = secondRetry + 30_000
    expect(await deliveries()).toEqual([
      { attempts: 3, available_at: leaseEnd },
    ])

    await hooks.subscriptions.cancel(repository.id, subscription!.id)
    await setTime(leaseEnd)
    expect(await deliver()).toBe(false)
    expect(received).toBe(3)
    expect(await deliveries()).toEqual([])
  } finally {
    await receiver.stop(true)
    await runtime.dispose()
  }
})

// Allow for the 10-second HTTP timeout and database restarts.
test("paired filters survive restart and retry only matching observations", async () => {
  const root = mkdtempSync(join(tmpdir(), "repository-webhooks-"))
  const open = (now = startedAt) =>
    ManagedRuntime.make(
      DbServiceLive.pipe(
        Layer.provideMerge(makeFileDatabaseTest(join(root, "db"))),
        Layer.provideMerge(clockAt(now)),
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
          githubCreatedAt: new Date(startedAt),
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
      runtime.runPromise(
        db.markIssuesReconciled(repositoryId, new Date(startedAt)),
      )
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
    // before the post-commit notification can record either event. Start
    // again at the instant the failed delivery is due.
    await runtime.dispose()
    const resumedAt = startedAt + 1_000
    runtime = open(resumedAt)
    hooks = await runtime.runPromise(service)
    const reopened = await runtime.runPromise(SqlClient.SqlClient)
    while (await runtime.runPromise(hooks.deliverNext)) {}
    expect(received.map((r) => JSON.parse(r.body))).toEqual([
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
      // New deliveries are due at once, so the retry comes after them.
      JSON.parse(received[0]!.body),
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
    const previousCount = received.length
    await waitForSleepUntil(runtime, resumedAt + 1_000)
    await runtime.runPromise(TestClock.adjust("1 second"))
    await expect
      .poll(async () => {
        await runtime.runPromise(hooks.deliverNext)
        return received.length
      })
      .toBe(previousCount + 2)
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
    await runtime.runPromise(
      live.markIssuesReconciled(watched.id, new Date(resumedAt)),
    )
    await runtime.runPromise(reopened`CREATE TEMP TRIGGER reject_delivery BEFORE INSERT ON webhook_delivery
      BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`)
    await runtime.runPromise(
      reopened`UPDATE work_item SET pull_request_number=44 WHERE id='wi-test'`,
    )
    await runtime.runPromise(live.recordConfirmedMerge("wi-test", 44))
    await runtime.runPromise(
      reopened`UPDATE issue SET state='OPEN' WHERE repository_id=${watched.id} AND issue_number=3`,
    )
    const reconciledAt = new Date(resumedAt + 1_000)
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
