import { Effect, Fiber, Layer, ManagedRuntime, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
  GITHUB_HELPER_PERMISSION_EXIT_CODE,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceError,
  type GitHubServiceShape,
  GitHubThrottledError,
  githubHelperSuccess,
  serializeGitHubHelperControl,
} from "@ready-for-agent/github-service"
import {
  type GraphqlRuntime,
  createGraphqlApi,
} from "@ready-for-agent/graphql-api"
import {
  KeymaxxerService,
  disabledKeymaxxerLayer,
} from "@ready-for-agent/keymaxxer-service"
import { ambientGitHubLayer } from "../src/server/ambient-github-layer.js"
import {
  githubCredentialRecoveryLayer,
  resumeGitHubCredentialRecovery,
} from "../src/server/github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  GitHubOperationCoordinatorLive,
} from "../src/server/github-operation-coordinator.js"
import { keymaxxerGitHubLayer } from "../src/server/keymaxxer-github-layer.js"
import { afterEach, expect, test } from "bun:test"

const CLI_MESSAGE = "GitHub authentication failed — run gh auth login."
const KEYMAXXER_MESSAGE =
  "GitHub authentication failed — check GITHUB_TOKEN_ACME_GADGETS for acme/gadgets in Keymaxxer."

const forgeRepository = (projectPath: string) => ({
  forge: "github" as const,
  forgeHost: "github.com",
  projectPath,
})
const widgets = forgeRepository("acme/widgets")
const gadgets = forgeRepository("acme/gadgets")

let dispose: (() => Promise<void>) | undefined
afterEach(async () => {
  await dispose?.()
  dispose = undefined
})

const start = async (
  github: Layer.Layer<
    GitHubService,
    never,
    | DbService
    | GitHubOperationCoordinator
    | Layer.Success<ReturnType<typeof githubCredentialRecoveryLayer>>
  >,
  keymaxxer: Layer.Layer<KeymaxxerService>,
) => {
  const database = DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(github, keymaxxer).pipe(
      Layer.provide(githubCredentialRecoveryLayer(Effect.void)),
      Layer.provideMerge(GitHubOperationCoordinatorLive),
      Layer.provideMerge(database),
      Layer.provideMerge(TestClock.layer()),
    ),
  )
  dispose = () => runtime.dispose()
  const coordinator = await runtime.runPromise(GitHubOperationCoordinator)
  // This query needs only the database and Keymaxxer's local mode flag.
  const api = createGraphqlApi(runtime as unknown as GraphqlRuntime, {
    githubThrottleRetryAt: () => coordinator.throttleStatus()?.retryAt ?? null,
  })
  let changes = 0
  runtime.runFork(
    Effect.gen(function* () {
      const db = yield* DbService
      yield* Stream.runForEach(db.repositoryChanges, () =>
        Effect.sync(() => {
          changes += 1
        }),
      )
    }),
  )
  await Bun.sleep(5)
  return {
    runtime,
    add: (repository: typeof widgets) =>
      runtime.runPromise(
        Effect.flatMap(DbService, (db) =>
          db.addRepository({
            ...repository,
            localPath: `/repos/${repository.projectPath}`,
            isBare: true,
          }),
        ),
      ),
    remove: (id: string) =>
      runtime.runPromise(
        Effect.flatMap(DbService, (db) => db.removeRepository(id)),
      ),
    // Nothing in this test opens a page before the operation completes.
    refresh: (repository: typeof widgets) =>
      runtime.runPromise(
        Effect.flatMap(GitHubService, (service) =>
          Effect.exit(service.listReadyIssues(repository)),
        ),
      ),
    status: async () => {
      const response = await api.fetch(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query:
              "{ githubConnection { authenticationError throttleRetryAtMs } }",
          }),
        }),
      )
      const body = (await response.json()) as {
        data: {
          githubConnection: {
            authenticationError: string | null
            throttleRetryAtMs: number | null
          }
        }
      }
      return body.data.githubConnection
    },
    changesDuring: async (run: () => Promise<unknown>) => {
      await Bun.sleep(5)
      const before = changes
      await run()
      await Bun.sleep(5)
      return changes - before
    },
  }
}

const unusedSpawner = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.ChildProcessSpawner.of({
    spawn: () => Effect.never,
    exitCode: () => Effect.never,
    streamString: () => Stream.never,
    streamLines: () => Stream.never,
    lines: () => Effect.never,
    string: () => Effect.never,
  }),
)

const startAmbient = async (
  outcome: () => Effect.Effect<void, GitHubServiceError>,
) => {
  let calls = 0
  const respond = <A>(value: A) =>
    Effect.suspend(() => {
      calls += 1
      return outcome().pipe(Effect.as(value))
    })
  const harness = await start(
    ambientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => "super-secret-token",
      makeService: () =>
        ({
          listReadyIssues: () => respond([]),
          getAuthenticatedUserLogin: () => respond("operator"),
        }) as unknown as GitHubServiceShape,
    }).pipe(Layer.provide(unusedSpawner)),
    disabledKeymaxxerLayer,
  )
  return { ...harness, calls: () => calls }
}

const unauthorized = Effect.fail(
  new GitHubRequestError({ message: "Unauthorized", statusCode: 401 }),
)

test("a background CLI login failure is saved, announced once, and cleared by the recovery probe", async () => {
  let outcome: Effect.Effect<void, GitHubServiceError> = Effect.void
  const harness = await startAmbient(() => outcome)
  await harness.add(widgets)
  await harness.refresh(widgets)
  expect((await harness.status()).authenticationError).toBeNull()

  outcome = unauthorized
  expect(await harness.changesDuring(() => harness.refresh(widgets))).toBe(1)
  expect(await harness.changesDuring(() => harness.refresh(widgets))).toBe(0)
  const callsBeforeRead = harness.calls()
  expect((await harness.status()).authenticationError).toBe(CLI_MESSAGE)
  expect(harness.calls()).toBe(callsBeforeRead)
  expect(
    await harness.runtime.runPromise(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`SELECT * FROM github_authentication_failure`,
      ),
    ),
  ).toEqual([{ credential: "ambient" }])

  // HTTP 403 proves neither a broken nor a recovered login.
  outcome = Effect.fail(
    new GitHubRequestError({ message: "Forbidden", statusCode: 403 }),
  )
  await harness.refresh(widgets)
  expect((await harness.status()).authenticationError).toBe(CLI_MESSAGE)

  outcome = Effect.void
  expect(
    await harness.changesDuring(() =>
      harness.runtime.runPromise(TestClock.adjust("2 minutes")),
    ),
  ).toBe(1)
  expect((await harness.status()).authenticationError).toBeNull()
})

test("a failure saved before a restart is rechecked without a Repository refresh", async () => {
  let outcome: Effect.Effect<void, GitHubServiceError> = Effect.fail(
    new GitHubRequestError({ message: "offline" }),
  )
  const harness = await startAmbient(() => outcome)
  await harness.add(widgets)
  await harness.add(gadgets)
  await harness.runtime.runPromise(
    Effect.flatMap(DbService, (db) =>
      db.recordGitHubAuthentication("ambient", "failed"),
    ),
  )
  // Credential lookup and SQLite use real I/O. Advance virtual time only
  // once the offline retry or the recovery loop has scheduled its probe.
  const clock = await harness.runtime.runPromise(
    TestClock.testClockWith(Effect.succeed),
  )
  const probeInterval = 120_000
  const waitForProbe = () =>
    expect
      .poll(() => clock.stateUnsafe().sleeps.map(([at]) => at))
      .toContain(clock.currentTimeMillisUnsafe() + probeInterval)
  const startup = harness.runtime.runFork(
    resumeGitHubCredentialRecovery("ambient"),
  )
  await waitForProbe()
  expect(harness.calls()).toBe(1)
  expect((await harness.status()).authenticationError).toBe(CLI_MESSAGE)

  // Reaching GitHub again finds the login still broken: the normal loop takes over.
  outcome = unauthorized
  await harness.runtime.runPromise(TestClock.adjust(probeInterval))
  await harness.runtime.runPromise(Fiber.join(startup))
  await waitForProbe()
  expect((await harness.status()).authenticationError).toBe(CLI_MESSAGE)

  outcome = Effect.void
  await harness.runtime.runPromise(TestClock.adjust(probeInterval))
  await expect
    .poll(async () => (await harness.status()).authenticationError)
    .toBeNull()
})

test("an ambient HTTP 403 never raises the sign-in warning", async () => {
  const harness = await startAmbient(() =>
    Effect.fail(
      new GitHubRequestError({ message: "Forbidden", statusCode: 403 }),
    ),
  )
  await harness.add(widgets)
  await harness.refresh(widgets)
  expect((await harness.status()).authenticationError).toBeNull()
})

test("the throttle warning follows the coordinator's in-memory deadline", async () => {
  const retryAt = Date.UTC(2026, 0, 1)
  const harness = await startAmbient(() =>
    Effect.fail(new GitHubThrottledError({ retryAt, usedFallback: false })),
  )
  await harness.add(widgets)
  await harness.runtime.runPromise(TestClock.setTime(retryAt - 1))
  expect(await harness.changesDuring(() => harness.refresh(widgets))).toBe(1)
  expect(await harness.status()).toEqual({
    authenticationError: null,
    throttleRetryAtMs: retryAt,
  })
  await harness.runtime.runPromise(TestClock.setTime(retryAt))
  expect((await harness.status()).throttleRetryAtMs).toBeNull()
})

test("Keymaxxer credentials fail and recover independently, and removal clears the warning", async () => {
  const exitCodes = new Map([
    [
      "GITHUB_TOKEN_ACME_WIDGETS",
      GITHUB_HELPER_AUTHENTICATION_EXIT_CODE as number,
    ],
    [
      "GITHUB_TOKEN_ACME_GADGETS",
      GITHUB_HELPER_AUTHENTICATION_EXIT_CODE as number,
    ],
  ])
  let vaultCalls = 0
  const keymaxxer = Layer.succeed(KeymaxxerService, {
    initialize: Effect.void,
    findSecret: ({ account }) =>
      Effect.sync(() => {
        vaultCalls += 1
        return account === widgets.projectPath
          ? "GITHUB_TOKEN_ACME_WIDGETS"
          : "GITHUB_TOKEN_ACME_GADGETS"
      }),
    findSecrets: () => Effect.die("not used"),
    hasSecret: () => Effect.die("not used"),
    addSecret: () => Effect.die("not used"),
    runWithSecrets: ({ secrets: [secret = ""] }) =>
      Effect.sync(() => ({
        exitCode: exitCodes.get(secret) ?? 1,
        stdout: "[]",
        stderr: serializeGitHubHelperControl(githubHelperSuccess()),
      })),
  })
  const harness = await start(
    keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
      Layer.provide(keymaxxer),
    ),
    keymaxxer,
  )
  await harness.add(widgets)
  const second = await harness.add(gadgets)
  await harness.refresh(widgets)
  await harness.refresh(gadgets)
  const callsBeforeRead = vaultCalls
  const warning = (await harness.status()).authenticationError
  expect(warning).toContain("GITHUB_TOKEN_ACME_WIDGETS for acme/widgets")
  expect(warning).toContain("GITHUB_TOKEN_ACME_GADGETS for acme/gadgets")
  expect(vaultCalls).toBe(callsBeforeRead)

  exitCodes.set("GITHUB_TOKEN_ACME_WIDGETS", 0)
  await harness.refresh(widgets)
  expect((await harness.status()).authenticationError).toBe(KEYMAXXER_MESSAGE)

  // After a restart, only the credential saved as failing is rechecked.
  exitCodes.set("GITHUB_TOKEN_ACME_GADGETS", 0)
  const callsBeforeResume = vaultCalls
  await harness.runtime.runPromise(resumeGitHubCredentialRecovery("keymaxxer"))
  expect(vaultCalls).toBe(callsBeforeResume + 1)
  expect((await harness.status()).authenticationError).toBeNull()
  exitCodes.set(
    "GITHUB_TOKEN_ACME_GADGETS",
    GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
  )
  await harness.refresh(gadgets)

  exitCodes.set("GITHUB_TOKEN_ACME_GADGETS", GITHUB_HELPER_PERMISSION_EXIT_CODE)
  await harness.refresh(gadgets)
  expect((await harness.status()).authenticationError).toBe(KEYMAXXER_MESSAGE)

  await harness.remove(second.id)
  expect((await harness.status()).authenticationError).toBeNull()
})
