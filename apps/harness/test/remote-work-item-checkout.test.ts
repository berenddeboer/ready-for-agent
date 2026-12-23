import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { DatabaseLive, runConfiguredMigrations } from "@ready-for-agent/db"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  KeymaxxerService,
  SecretName,
} from "@ready-for-agent/keymaxxer-service"
import { RemoteCheckout } from "@ready-for-agent/work-item-lifecycle"
import { createApplication } from "../src/server/application.server.js"
import { environmentConfigLayer } from "../src/server/application-config.js"
import type {
  RemoteAttempt,
  makeRemoteCheckoutScope,
} from "../src/server/remote-checkout.js"
import { remoteWorkItemCheckoutLayer } from "../src/server/remote-work-item-checkout.js"
import { expect, test } from "bun:test"

type Launch = ReturnType<typeof makeRemoteCheckoutScope>["launch"]

const settings = {
  profile: "runtime",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 3600,
} as const
const workItemId = "wi-remote"
const bootstrap = '[tasks.bootstrap]\nrun = "true"\n'

/** Report a running MicroVM the way the real launch does. */
const running = async (
  input: Parameters<Launch>[0],
  id: string,
): Promise<RemoteAttempt> => {
  const attempt = { id, settings: input.settings }
  await input.saveAttempt?.(attempt)
  const observed = {
    ...attempt,
    vmId: `mvm-${id}`,
    state: "RUNNING",
    startedAt: "2026-12-23T00:00:00.000Z",
  }
  await input.saveAttempt?.(observed)
  return observed
}

const scenario = async (
  launch: Launch,
  body: (fixture: {
    calls: () => Promise<string>
    remote: typeof RemoteCheckout.Service
    repository: Parameters<(typeof RemoteCheckout.Service)["requireReady"]>[0]
    /** The same database after a Harness restart: no live connections. */
    restarted: typeof RemoteCheckout.Service
  }) => Effect.Effect<void, unknown, SqlClient.SqlClient | DbService>,
  options: { secret?: string | null } = {},
) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-layer-"))
  const awsBinary = join(root, "aws")
  await writeFile(
    awsBinary,
    `#!/bin/sh
echo "$*" >> '${join(root, "calls")}'
case "$2" in
  get-microvm) echo '{"state":"TERMINATED","terminatedAt":"2026-12-23T01:00:00Z"}' ;;
  *) echo '{}' ;;
esac
`,
    { mode: 0o700 },
  )
  const secret = options.secret === undefined ? "REPO_TOKEN" : options.secret
  const layer = () =>
    remoteWorkItemCheckoutLayer({
      checkouts: { launch },
      openCodeServer: {
        baseUrl: "http://127.0.0.1:1",
        headers: {},
        assertAvailable: () => undefined,
      },
      keymaxxerEnabled: true,
      attemptsDirectory: join(root, "attempts"),
      cwd: root,
      awsBinary,
    }).pipe(
      Layer.provide(
        Layer.mock(KeymaxxerService, {
          findSecret: () =>
            Effect.succeed(
              secret === null
                ? null
                : Schema.decodeUnknownSync(SecretName)(secret),
            ),
        }),
      ),
    )
  const connect = Effect.gen(function* () {
    return yield* RemoteCheckout
  }).pipe(Effect.provide(Layer.fresh(layer())))
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const sql = yield* SqlClient.SqlClient
        yield* db.updateConfig({
          ...(yield* db.getConfig),
          remoteExecution: settings,
        })
        const repository = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: "/repos/acme/widgets.git",
          isBare: true,
        })
        yield* sql.unsafe(
          `INSERT INTO work_item (id, repository_id, issue_number, issue_tracker,
             issue_native_id, state, state_ready_at, remote, created_at, updated_at)
           VALUES (?, ?, 1, 'github', '1', 'create_worktree', 0, 1, 0, 0)`,
          [workItemId, repository.id],
        )
        yield* body({
          calls: () =>
            Bun.file(join(root, "calls"))
              .text()
              .catch(() => ""),
          remote: yield* connect,
          repository,
          restarted: yield* connect,
        })
      }).pipe(
        Effect.provide(DbServiceLive.pipe(Layer.provideMerge(DatabaseTest))),
      ),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const attempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return yield* sql.unsafe<Record<string, unknown>>(
    `SELECT id, work_item_id, vm_id, state, started_at, terminated_at, settings
     FROM remote_checkout_attempt ORDER BY id`,
  )
})

const unusedLaunch: Launch = () => Promise.reject(new Error("unexpected"))

test("records a launch against the Work Item and terminates it after a restart", () =>
  scenario(
    async (input) => {
      await running(input, "rfa-1")
      return { id: "mvm-rfa-1", directory: "rfa-1:~/repo", dispose: unused }
    },
    ({ calls, remote, repository, restarted }) =>
      Effect.gen(function* () {
        const input = { workItemId, repository, branch: "rfa/acme-widgets/1/x" }
        expect(yield* remote.launch(input)).toEqual({
          directory: "rfa-1:~/repo",
        })
        const [recorded] = yield* attempts
        expect(recorded).toMatchObject({
          id: "rfa-1",
          work_item_id: workItemId,
          vm_id: "mvm-rfa-1",
          state: "RUNNING",
          started_at: Date.parse("2026-12-23T00:00:00Z"),
          terminated_at: null,
        })
        expect(JSON.parse(String(recorded?.settings))).toEqual(settings)

        yield* restarted.terminate(workItemId)
        expect(yield* attempts).toMatchObject([
          {
            state: "TERMINATED",
            started_at: Date.parse("2026-12-23T00:00:00Z"),
            terminated_at: Date.parse("2026-12-23T01:00:00Z"),
          },
        ])
        const once = yield* Effect.promise(calls)
        expect(once.match(/ terminate-microvm /g)).toHaveLength(1)
        expect(once).toContain("--profile=runtime --region ap-southeast-2")
        yield* restarted.terminate(workItemId)
        expect(yield* Effect.promise(calls)).toBe(once)
      }),
  ))

const unused = () => Promise.reject(new Error("unexpected disposal"))

test("terminates the recorded MicroVM when its connection cannot be disposed", () =>
  scenario(
    async (input) => {
      await running(input, "rfa-1")
      return { id: "mvm-rfa-1", directory: "rfa-1:~/repo", dispose: unused }
    },
    ({ calls, remote, repository }) =>
      Effect.gen(function* () {
        yield* remote.launch({ workItemId, repository, branch: "rfa/a/1/x" })
        yield* remote.terminate(workItemId)
        expect(yield* Effect.promise(calls)).toContain("terminate-microvm")
        expect(yield* attempts).toMatchObject([{ state: "TERMINATED" }])
      }),
  ))

test("does not ask AWS about a MicroVM past its lifetime", () =>
  scenario(
    async (input) => {
      await running(input, "rfa-old")
      return { id: "mvm-rfa-old", directory: "rfa-old:~/repo", dispose: unused }
    },
    ({ calls, remote, repository, restarted }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* remote.launch({ workItemId, repository, branch: "rfa/a/1/x" })
        yield* sql.unsafe("UPDATE remote_checkout_attempt SET created_at = 0")
        yield* restarted.terminate(workItemId)
        expect(yield* Effect.promise(calls)).toBe("")
      }),
  ))

test("interrupting a launch cancels it and waits for its MicroVM to go", () => {
  let disposed = false
  const started = Promise.withResolvers<void>()
  return scenario(
    async (input) => {
      await running(input, "rfa-1")
      started.resolve()
      await new Promise((resolve) =>
        input.signal?.addEventListener("abort", resolve),
      )
      return {
        id: "mvm-rfa-1",
        directory: "rfa-1:~/repo",
        dispose: async () => {
          disposed = true
        },
      }
    },
    ({ remote, repository }) =>
      Effect.gen(function* () {
        const fiber = yield* remote
          .launch({ workItemId, repository, branch: "rfa/a/1/x" })
          .pipe(Effect.forkDetach)
        yield* Effect.promise(() => started.promise)
        yield* Fiber.interrupt(fiber)
        expect(disposed).toBe(true)
      }),
  )
})

test("checks prerequisites without launching", () =>
  scenario(unusedLaunch, ({ remote, repository }) =>
    Effect.gen(function* () {
      const reason = (target: typeof repository, miseConfig: string | null) =>
        remote.requireReady(target, miseConfig).pipe(
          Effect.flip,
          Effect.map(({ message }) => message),
        )
      yield* remote.requireReady(repository, bootstrap)
      yield* remote.requireReady(repository, '[tasks]\nbootstrap = "true"\n')
      for (const config of [null, "[tasks]\n", "tasks = 1\n", "not toml ["])
        expect(yield* reason(repository, config)).toContain("bootstrap task")
      expect(
        yield* reason({ ...repository, forgeHost: "ghe.example" }, bootstrap),
      ).toContain("github.com")
    }),
  ))

test("requires the Repository's own GitHub token", () =>
  scenario(
    unusedLaunch,
    ({ remote, repository }) =>
      Effect.gen(function* () {
        const { message } = yield* remote
          .requireReady(repository, bootstrap)
          .pipe(Effect.flip)
        expect(message).toContain("Configure a GitHub token")
      }),
    { secret: null },
  ))

test("the application checks its own prerequisites for implementRemotely", async () => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-app-"))
  const git = (...args: string[]) => {
    const identity = ["-c", "user.name=Test", "-c", "user.email=t@example.com"]
    const result = Bun.spawnSync(["git", ...identity, ...args], { cwd: root })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  const environment = {
    HOME: root,
    KEYMAXXER_ENABLED: "false",
    PATH: process.env.PATH,
    SQLITE_DATABASE_PATH: join(root, "ready-for-agent.db"),
  }
  let application: Awaited<ReturnType<typeof createApplication>> | undefined
  try {
    git("init", "-b", "main", "source")
    await writeFile(join(root, "source", "mise.toml"), bootstrap)
    git("-C", "source", "add", ".")
    git("-C", "source", "-c", "commit.gpgsign=false", "commit", "-m", "Base")
    git("clone", "--bare", "source", "widgets.git")

    const database = DatabaseLive.pipe(
      Layer.provide(environmentConfigLayer(environment)),
    )
    await Effect.runPromise(
      runConfiguredMigrations().pipe(Effect.provide(database)),
    )
    const issue = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.updateConfig({
          ...(yield* db.getConfig),
          remoteExecution: settings,
        })
        const repository = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: join(root, "widgets.git"),
          isBare: true,
        })
        return yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 1,
          title: "Issue",
          body: "body",
          url: "https://github.com/acme/widgets/issues/1",
          state: "OPEN",
          githubCreatedAt: new Date(0),
          issueAuthor: null,
          parent: null,
          parentPosition: null,
          hasChildren: false,
          blockedBy: [],
        })
      }).pipe(Effect.provide(DbServiceLive.pipe(Layer.provideMerge(database)))),
    )
    application = await createApplication(environment, {
      startWorker: false,
      inspectAgentBackendsOnStartup: false,
    })
    const response = await application.context.graphqlApi.fetch(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `mutation ($r: ID!, $n: String!) {
            implementRemotely(repositoryId: $r, nativeId: $n) { id }
          }`,
          variables: { r: issue.repositoryId, n: issue.nativeId },
        }),
      }),
    )
    expect(await response.json()).toMatchObject({
      errors: [
        {
          message: "Enable Keymaxxer and configure a repository GitHub token.",
          extensions: { code: "REMOTE_EXECUTION_UNAVAILABLE" },
        },
      ],
    })
  } finally {
    await application?.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
