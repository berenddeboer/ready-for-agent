import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Scope,
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseLive, runConfiguredMigrations } from "@ready-for-agent/db"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  type GitHubRequestError,
  githubCliLoginError,
  githubCliLoginRemedy,
} from "@ready-for-agent/github-service"
import { RemoteCheckout } from "@ready-for-agent/work-item-lifecycle"
import { createApplication } from "../src/server/application.server.js"
import { environmentConfigLayer } from "../src/server/application-config.js"
import {
  type RemoteAttempt,
  type connectRecordedCheckout,
  type makeRemoteCheckoutScope,
  reconnectRemoteCheckout,
} from "../src/server/remote-checkout.js"
import { sendCheckoutCredential } from "../src/server/remote-checkout-credential.js"
import { remoteWorkItemCheckoutLayer } from "../src/server/remote-work-item-checkout.js"
import { makeMicrovmAws } from "./microvm-aws.fixture.js"
import { expect, spyOn, test } from "bun:test"

type Launch = ReturnType<typeof makeRemoteCheckoutScope>["launch"]
type ConnectCheckout = (
  input: Parameters<typeof connectRecordedCheckout>[0],
) => Promise<void>

const settings = {
  profile: "runtime",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 3600,
} as const
const workItemId = "wi-remote"
const bootstrap = '[tasks.bootstrap]\nrun = "true"\n'

const launchedAt = Date.parse("2026-12-24T00:00:00Z")
const minute = 60_000
const directory = "rfa-1:~/repo"
const input = { workItemId, branch: "rfa/acme-widgets/1/x" }

/** Report a running MicroVM the way the real launch does. */
const running = async (
  launch: Parameters<Launch>[0],
  id: string,
): Promise<RemoteAttempt> => {
  const attempt = { id, settings: launch.settings }
  await launch.saveAttempt?.(attempt)
  const observed = {
    ...attempt,
    vmId: `mvm-${id}`,
    state: "RUNNING",
    startedAt: "2026-12-24T00:00:00.000Z",
  }
  await launch.saveAttempt?.(observed)
  return observed
}

/** The host's end of the Machine connections made so far. */
const makeConnections = () => {
  const opened: { alive: boolean }[] = []
  return {
    opened,
    open: () => {
      const state = { alive: true }
      opened.push(state)
      return {
        isAlive: async () => state.alive,
        close: () => {
          state.alive = false
        },
      }
    },
  }
}

type Fixture = {
  aws: Awaited<ReturnType<typeof makeMicrovmAws>>
  connections: ReturnType<typeof makeConnections>
  remote: typeof RemoteCheckout.Service
  repository: Parameters<(typeof RemoteCheckout.Service)["requireReady"]>[0]
  /** Stop the Harness the ordinary way. */
  stop: Effect.Effect<void>
  /** Start another Harness on the same database. */
  start: Effect.Effect<typeof RemoteCheckout.Service, unknown>
  /** Start another and stop it at once. A preflight does not reconcile. */
  startAndStop: (reconcile: boolean) => Effect.Effect<void, unknown>
}

const scenario = async (
  body: (
    fixture: Fixture,
  ) => Effect.Effect<void, unknown, SqlClient.SqlClient | DbService>,
  options: {
    githubToken?: Effect.Effect<string, GitHubRequestError>
    launch?: Launch
    connectCheckout?: ConnectCheckout
  } = {},
) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-layer-"))
  const aws = await makeMicrovmAws(root)
  const connections = makeConnections()
  const layer = (reconcile = true) =>
    remoteWorkItemCheckoutLayer({
      reconcile,
      checkouts: {
        launch:
          options.launch ??
          (async (launch) => {
            await running(launch, "rfa-1")
            return {
              id: "mvm-rfa-1",
              directory,
              connection: connections.open(),
              dispose: () => Promise.reject(new Error("unexpected disposal")),
            }
          }),
      },
      openCodeServer: Effect.succeed({
        baseUrl: "http://127.0.0.1:1",
        headers: {},
        assertAvailable: () => undefined,
        remoteSessionDirectory: root,
      }),
      githubToken: options.githubToken ?? Effect.succeed("ghp_operator"),
      attemptsDirectory: join(root, "attempts"),
      awsBinary: aws.binary,
      reconnect: (microvm) =>
        reconnectRemoteCheckout({
          ...microvm,
          connectCheckout: async (input) => {
            await options.connectCheckout?.(input)
            return connections.open()
          },
        }),
    })
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(launchedAt)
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
        const context = yield* Effect.context<DbService | SqlClient.SqlClient>()
        const start = (scope: Scope.Scope, reconcile?: boolean) =>
          Layer.buildWithScope(layer(reconcile), scope).pipe(
            Effect.map((built) => Context.get(built, RemoteCheckout)),
            Effect.provide(context),
          )
        const harness = yield* Scope.make()
        yield* body({
          aws,
          connections,
          remote: yield* start(harness),
          repository,
          stop: Scope.close(harness, Exit.void),
          start: start(yield* Effect.scope),
          startAndStop: (reconcile) =>
            Effect.gen(function* () {
              const scope = yield* Scope.make()
              yield* start(scope, reconcile)
              yield* Scope.close(scope, Exit.void)
            }),
        })
        expect(yield* Effect.promise(aws.conflicts)).toBe("")
        yield* Scope.close(harness, Exit.void)
      }).pipe(
        Effect.scoped,
        Effect.provide(
          DbServiceLive.pipe(
            Layer.provideMerge(DatabaseTest),
            Layer.provideMerge(TestClock.layer()),
          ),
        ),
      ),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const attempts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  return yield* sql.unsafe<Record<string, unknown>>(
    `SELECT id, work_item_id, vm_id, state, started_at, terminated_at, settings,
       vcpu_second_usd, gb_second_usd
     FROM remote_checkout_attempt ORDER BY id`,
  )
})

/** The observed intervals, in minutes since the launch. */
const intervals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql.unsafe<{
    id: string
    state: string
    started_at: number
    ended_at: number | null
  }>("SELECT * FROM remote_checkout_interval ORDER BY started_at, rowid")
  for (const { id } of rows) expect(id).toMatch(/^rci-[0-9A-HJKMNP-TV-Z]{26}$/)
  const at = (value: number | null) =>
    value === null ? null : (value - launchedAt) / minute
  return rows.map((row) => [row.state, at(row.started_at), at(row.ended_at)])
})

/** Wait for work outside the controlled clock, such as the AWS CLI. */
const eventually = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 500; tries++) {
      if (Bun.deepEquals(yield* effect, expected)) return
      yield* Effect.promise(() => Bun.sleep(10))
    }
    expect(yield* effect).toEqual(expected)
  })
const state = attempts.pipe(Effect.map((rows) => rows[0]?.state))
/** Give work that must not happen the time to happen. */
const quiet = Effect.promise(() => Bun.sleep(150))

test("records a launch against the Work Item and terminates it after a restart", () =>
  scenario(({ aws, remote, repository, start }) =>
    Effect.gen(function* () {
      expect(yield* remote.launch({ ...input, repository })).toEqual({
        directory,
      })
      const [recorded] = yield* attempts
      expect(recorded).toMatchObject({
        id: "rfa-1",
        work_item_id: workItemId,
        vm_id: "mvm-rfa-1",
        state: "RUNNING",
        started_at: launchedAt,
        terminated_at: null,
        vcpu_second_usd: 0.000027996,
        gb_second_usd: 0.000003707,
      })
      expect(JSON.parse(String(recorded?.settings))).toEqual(settings)

      const restarted = yield* start
      yield* restarted.terminate(workItemId)
      expect(yield* attempts).toMatchObject([
        {
          state: "TERMINATED",
          started_at: launchedAt,
          terminated_at: launchedAt + 60 * minute,
        },
      ])
      expect(yield* intervals).toEqual([["running", 0, 60]])
      const once = yield* Effect.promise(aws.calls)
      expect(once.match(/ terminate-microvm /g)).toHaveLength(1)
      expect(once).toContain("--profile=runtime --region ap-southeast-2")
      yield* restarted.terminate(workItemId)
      expect(yield* Effect.promise(aws.calls)).toBe(once)
    }),
  ))

test("terminates the other MicroVMs when one cannot be terminated", () =>
  scenario(({ aws, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      const sql = yield* SqlClient.SqlClient
      yield* sql.unsafe(
        `INSERT INTO remote_checkout_attempt
           (id, work_item_id, settings, vm_id, state, created_at, updated_at)
         VALUES ('rfa-0', ?, '{}', 'mvm-rfa-0', 'RUNNING', 0, 0)`,
        [workItemId],
      )
      for (let tries = 0; tries < 2; tries++) {
        yield* remote.terminate(workItemId).pipe(Effect.flip)
        expect(yield* attempts).toMatchObject([
          { id: "rfa-0", state: "RUNNING" },
          { id: "rfa-1", state: "TERMINATED" },
        ])
      }
      expect(yield* Effect.promise(() => aws.count("terminate-microvm"))).toBe(
        1,
      )
    }),
  ))

test("closes the connection of a MicroVM it terminates", () =>
  scenario(({ aws, connections, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* remote.terminate(workItemId)
      expect(connections.opened).toEqual([{ alive: false }])
      expect(yield* state).toBe("TERMINATED")
      yield* TestClock.adjust("5 minutes")
      yield* quiet
      expect(yield* Effect.promise(() => aws.count("suspend-microvm"))).toBe(0)
    }),
  ))

test("suspends an unused checkout and resumes it once for the next uses", () =>
  scenario(({ aws, connections, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* TestClock.adjust("59 seconds")
      yield* remote.hold(directory, remote.hold(directory, Effect.void))
      yield* TestClock.adjust("59 seconds")
      yield* quiet
      expect(yield* Effect.promise(aws.state)).toBe("RUNNING")

      // A long command keeps it running, and its end starts the wait.
      const command = yield* Deferred.make<void>()
      const busy = yield* remote
        .hold(directory, Deferred.await(command))
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* quiet
      yield* TestClock.adjust("18 minutes")
      yield* quiet
      expect(yield* Effect.promise(aws.state)).toBe("RUNNING")
      yield* Deferred.succeed(command, undefined)
      yield* Fiber.join(busy)
      const idleSince = yield* Clock.currentTimeMillis
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "SUSPENDED")
      expect(connections.opened).toEqual([{ alive: false }])

      yield* TestClock.adjust("20 minutes")
      yield* Effect.all(
        [1, 2, 3].map(() => remote.hold(directory, Effect.void)),
        { concurrency: "unbounded" },
      )
      expect(yield* Effect.promise(() => aws.count("resume-microvm"))).toBe(1)
      expect(connections.opened).toEqual([{ alive: false }, { alive: true }])

      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "SUSPENDED")
      const first = (idleSince - launchedAt) / minute + 1
      expect(yield* intervals).toEqual([
        ["running", 0, first],
        ["suspended", first, first + 20],
        ["running", first + 20, first + 21],
        ["suspended", first + 21, null],
      ])
      expect(yield* Effect.promise(() => aws.count("suspend-microvm"))).toBe(2)
    }),
  ))

test("reconnects a lost connection for the next use, not during the current one", () =>
  scenario(({ aws, connections, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* remote.hold(
        directory,
        Effect.gen(function* () {
          const [connection] = connections.opened
          if (connection) connection.alive = false
          yield* remote.hold(directory, Effect.void)
          expect(connections.opened).toHaveLength(1)
        }),
      )
      yield* remote.hold(directory, Effect.void)
      expect(connections.opened).toEqual([{ alive: false }, { alive: true }])
      expect(yield* Effect.promise(() => aws.count("resume-microvm"))).toBe(0)
      expect(yield* intervals).toEqual([["running", 0, null]])
    }),
  ))

test("suspends an idle MicroVM once the laptop is online again", () =>
  scenario(({ aws, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* Effect.promise(() => aws.offline(true))
      yield* TestClock.adjust("1 minute")
      yield* quiet
      const failure = yield* remote
        .hold(directory, Effect.void)
        .pipe(Effect.flip)
      expect(failure.message).toContain("is not connected")
      expect(failure.message).toContain("Retry connects to it again")
      expect(yield* state).toBe("RUNNING")

      yield* Effect.promise(() => aws.offline(false))
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "SUSPENDED")
    }),
  ))

test("suspends ready MicroVMs when the Harness stops, and resumes them after", () =>
  scenario(({ aws, connections, remote, repository, start, stop }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* stop
      expect(yield* state).toBe("SUSPENDED")
      expect(connections.opened).toEqual([{ alive: false }])
      expect(yield* Effect.promise(() => aws.count("terminate-microvm"))).toBe(
        0,
      )
      const restarted = yield* start
      yield* restarted.hold(directory, Effect.void)
      expect(yield* state).toBe("RUNNING")
      expect(connections.opened).toHaveLength(2)
    }),
  ))

test("reconciles a MicroVM that an abrupt stop left running", () =>
  scenario(({ aws, connections, remote, repository, start, stop }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* stop
      yield* Effect.promise(() => aws.become("RUNNING"))
      // Used first: it is running already, so it only needs a connection.
      const restarted = yield* start
      yield* restarted.hold(directory, Effect.void)
      expect(connections.opened).toHaveLength(2)
      expect(yield* Effect.promise(() => aws.count("resume-microvm"))).toBe(0)
      expect(yield* state).toBe("RUNNING")
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "SUSPENDED")

      // Not used: the next start suspends it without anybody asking.
      yield* Effect.promise(() => aws.become("RUNNING"))
      yield* start
      yield* TestClock.adjust("1 minute")
      yield* eventually(Effect.promise(aws.state), "SUSPENDED")
      expect(connections.opened).toHaveLength(2)
      expect(yield* attempts).toHaveLength(1)
    }),
  ))

test("suspends a MicroVM left running when the restarted Harness stops at once", () =>
  scenario(({ aws, remote, repository, startAndStop, stop }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* stop
      yield* Effect.promise(() => aws.become("RUNNING"))
      yield* startAndStop(false)
      expect(yield* Effect.promise(aws.state)).toBe("RUNNING")

      yield* startAndStop(true)
      expect(yield* Effect.promise(aws.state)).toBe("SUSPENDED")
    }),
  ))

test("records when a MicroVM ended, not that it is about to", () =>
  scenario(({ aws, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* Effect.promise(() => aws.become("TERMINATING"))
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "TERMINATING")
      yield* Effect.promise(() => aws.become("TERMINATED"))
      // Long before its lifetime ends.
      yield* eventually(state, "TERMINATED")
    }),
  ))

test("detects the end of a suspended MicroVM's lifetime without waking it", () =>
  scenario(({ aws, connections, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "SUSPENDED")
      yield* TestClock.adjust("58 minutes")
      yield* quiet
      expect(yield* state).toBe("SUSPENDED")
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "TERMINATED")
      expect(yield* intervals).toEqual([
        ["running", 0, 1],
        ["suspended", 1, 60],
      ])
      const calls = yield* Effect.promise(aws.calls)
      const failure = yield* remote
        .hold(directory, Effect.void)
        .pipe(Effect.flip)
      expect(failure.message).toContain("not pushed are lost")
      yield* remote.terminate(workItemId)
      expect(yield* Effect.promise(aws.calls)).toBe(calls)
      expect(calls).not.toContain("resume-microvm")
      expect(connections.opened).toHaveLength(1)
    }),
  ))

test("reports a MicroVM that ended early in AWS and does not replace it", () =>
  scenario(({ aws, remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.launch({ ...input, repository })
      yield* TestClock.adjust("1 minute")
      yield* eventually(state, "SUSPENDED")
      yield* Effect.promise(() => aws.become("TERMINATED"))
      const failure = yield* remote
        .hold(directory, Effect.void)
        .pipe(Effect.flip)
      expect(failure.message).toContain("mvm-rfa-1 has ended")
      expect(yield* state).toBe("TERMINATED")
      expect(yield* attempts).toHaveLength(1)
    }),
  ))

test("only an outdated worker image makes a checkout replaceable", async () => {
  const log = spyOn(console, "log").mockImplementation(() => undefined)
  let answer: () => Promise<Response> = async () => new Response()
  try {
    await scenario(
      ({ aws, connections, remote, repository }) =>
        Effect.gen(function* () {
          yield* remote.launch({ ...input, repository })
          yield* TestClock.adjust("1 minute")
          yield* eventually(state, "SUSPENDED")
          const status = (code: number) => async () =>
            new Response(null, { status: code })
          for (const failing of [
            status(422),
            status(403),
            status(500),
            () => Promise.reject(new Error("offline")),
          ]) {
            answer = failing
            const failure = yield* remote
              .hold(directory, Effect.void)
              .pipe(Effect.flip)
            expect(failure.message).toContain("Retry connects to it again")
            expect(failure.remoteCheckoutLost).toBeUndefined()
          }
          answer = status(409)
          const outdated = yield* remote
            .hold(directory, Effect.void)
            .pipe(Effect.flip)
          expect(outdated.remoteCheckoutLost).toBe(true)
          expect(outdated.message).toMatch(
            /sandbox deploy.*Retry replaces the MicroVM.*not pushed are lost/,
          )
          expect(outdated.message).not.toContain("Reset")

          answer = status(202)
          yield* remote.hold(directory, Effect.void)
          expect(connections.opened).toHaveLength(2)
          expect(yield* attempts).toHaveLength(1)
          expect(
            yield* Effect.promise(() => aws.count("terminate-microvm")),
          ).toBe(0)
        }),
      {
        connectCheckout: ({ sendCredential: _, ...connecting }) =>
          sendCheckoutCredential({
            token: "ghp_operator",
            url: "https://microvm.invalid/checkout",
            headers: {},
            signal: connecting.signal,
            fetch: () => answer(),
          }),
      },
    )
  } finally {
    log.mockRestore()
  }
})

test("keeps the checkout to replace until it is given up", () => {
  const replaced: unknown[] = []
  let launches = 0
  return scenario(
    ({ remote, repository }) =>
      Effect.gen(function* () {
        yield* remote.launch({ ...input, repository })
        const next = yield* remote.launch({
          ...input,
          repository,
          replaces: directory,
        })
        expect(replaced).toEqual([undefined, "mvm-rfa-1"])
        yield* remote.terminate(workItemId, { except: directory })
        expect(yield* attempts).toMatchObject([
          { id: "rfa-1", state: "RUNNING" },
          { id: "rfa-2", state: "TERMINATED" },
        ])
        yield* remote.terminate(workItemId, { except: next.directory })
        expect((yield* attempts).map((row) => row.state)).toEqual([
          "TERMINATED",
          "TERMINATED",
        ])
        // One that has ended does not hold up its replacement.
        yield* remote.launch({ ...input, repository, replaces: directory })
        expect(replaced.at(-1)).toBeUndefined()
      }),
    {
      launch: async (launch) => {
        launches += 1
        replaced.push(launch.replaces?.vmId)
        await running(launch, `rfa-${launches}`)
        return {
          id: `mvm-rfa-${launches}`,
          directory: `rfa-${launches}:~/repo`,
          connection: makeConnections().open(),
          dispose: async () => undefined,
        }
      },
    },
  )
})

test("interrupting a launch cancels it and waits for its MicroVM to go", () => {
  let disposed = false
  const started = Promise.withResolvers<void>()
  return scenario(
    ({ remote, repository }) =>
      Effect.gen(function* () {
        const fiber = yield* remote
          .launch({ ...input, repository })
          .pipe(Effect.forkDetach)
        yield* Effect.promise(() => started.promise)
        yield* Fiber.interrupt(fiber)
        expect(disposed).toBe(true)
      }),
    {
      launch: async (launch) => {
        await running(launch, "rfa-1")
        started.resolve()
        await new Promise((resolve) =>
          launch.signal?.addEventListener("abort", resolve),
        )
        return {
          id: "mvm-rfa-1",
          directory,
          connection: makeConnections().open(),
          dispose: async () => {
            disposed = true
          },
        }
      },
    },
  )
})

test("checks prerequisites without launching", () =>
  scenario(({ remote, repository }) =>
    Effect.gen(function* () {
      yield* remote.requireBootstrap(bootstrap)
      yield* remote.requireBootstrap('[tasks]\nbootstrap = "true"\n')
      for (const config of [null, "[tasks]\n", "tasks = 1\n", "not toml ["]) {
        const error = yield* remote.requireBootstrap(config).pipe(Effect.flip)
        expect(error.message).toContain("bootstrap task")
      }
      yield* remote.requireReady(repository)
      const error = yield* remote
        .requireReady({ ...repository, forgeHost: "ghe.example" })
        .pipe(Effect.flip)
      expect(error.message).toContain("github.com")
    }),
  ))

test("requires a GitHub CLI login", () =>
  scenario(
    ({ remote, repository }) =>
      Effect.gen(function* () {
        const { message } = yield* remote
          .requireReady(repository)
          .pipe(Effect.flip)
        expect(message).toContain("gh auth login --hostname github.com")
      }),
    {
      githubToken: Effect.fail(
        githubCliLoginError(`No login. ${githubCliLoginRemedy()}`),
      ),
    },
  ))

test("a connected checkout gets the operator's login again only when it changed", async () => {
  let current = "ghp_first"
  const received: string[] = []
  const requests = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    received.push(String(init.body))
    return new Response(null, { status: 202 })
  }) as unknown as typeof fetch)
  try {
    await scenario(
      ({ connections, remote, repository }) =>
        Effect.gen(function* () {
          yield* remote.launch({ ...input, repository })
          yield* remote.hold(directory, Effect.void)
          expect(connections.opened).toHaveLength(1)
          expect(received).toEqual([])

          current = "ghp_second"
          yield* remote.hold(directory, Effect.void)
          yield* remote.hold(directory, Effect.void)
          expect(connections.opened).toEqual([
            { alive: false },
            { alive: true },
          ])
          expect(received).toEqual(["ghp_second"])

          // The database and the AWS CLI never see a token.
          const sql = yield* SqlClient.SqlClient
          const saved = yield* sql.unsafe(
            "SELECT * FROM remote_checkout_attempt",
          )
          expect(JSON.stringify(saved)).not.toContain("ghp_")
        }),
      {
        githubToken: Effect.sync(() => current),
        connectCheckout: ({ sendCredential }) =>
          sendCredential({
            url: "https://microvm.invalid/checkout",
            headers: {},
          }),
      },
    )
  } finally {
    requests.mockRestore()
  }
})

test("the application checks its own prerequisites for implementRemotely", async () => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-app-"))
  const git = (...args: string[]) => {
    const identity = ["-c", "user.name=Test", "-c", "user.email=t@example.com"]
    const result = Bun.spawnSync(["git", ...identity, ...args], { cwd: root })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  const environment = {
    HOME: root,
    PATH: process.env.PATH,
    SQLITE_DATABASE_PATH: join(root, "ready-for-agent.db"),
  }
  let application: Awaited<ReturnType<typeof createApplication>> | undefined
  const originalPath = process.env.PATH
  try {
    // A GitHub CLI without a login.
    await mkdir(join(root, "bin"))
    await writeFile(join(root, "bin", "gh"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    })
    process.env.PATH = `${join(root, "bin")}:${originalPath}`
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
          message: expect.stringContaining(
            "The GitHub CLI has no login for github.com",
          ),
          extensions: { code: "REMOTE_EXECUTION_UNAVAILABLE" },
        },
      ],
    })
  } finally {
    process.env.PATH = originalPath
    await application?.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
