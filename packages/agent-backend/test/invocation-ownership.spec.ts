import { randomUUID } from "node:crypto"
import {
  chmod,
  exists,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Cause, Effect, Exit, Fiber, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  type InvocationReceipt,
  acquireInvocation,
  directLaunchReason,
  invocationCommand,
  processCleanupNotice,
  runCliTurn,
  sanitizeInheritedEnvironment,
  spawnOwned,
  stopRecordedInvocation,
  verifyRecordedInvocationStopped,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

const alive = async (pid: number) => {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8")
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z"
  } catch {
    return false
  }
}

// Both intermediaries exit before the agent announces readiness. The worker
// owns a new session, ignores TERM, and holds a real lock until it is killed.
const worker = `import os, signal, fcntl, time, sys
if os.fork():
    os.wait()
    sys.exit()
os.setsid()
if os.fork(): os._exit(0)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
f = open("resource.lock", "w")
fcntl.flock(f, fcntl.LOCK_EX)
open("worker.pid", "w").write(str(os.getpid()))
while True: time.sleep(1)
`

describe("invocation ownership", () => {
  for (const ending of [
    "timeout",
    "interrupt",
    "success",
    "finalize",
  ] as const) {
    it(`reaps a reparented TERM-resistant worker after ${ending}`, async () => {
      const cwd = await mkdtemp(join(tmpdir(), "rfa-ownership-"))
      let pid = 0
      try {
        await writeFile(join(cwd, "worker.py"), worker)
        const program = Effect.scoped(
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const unrelated = yield* spawnOwned(
              spawner,
              ChildProcess.make("/bin/sleep", ["100"], {
                cwd: tmpdir(),
                forceKillAfter: "100 millis",
              }),
            )
            const turn = runCliTurn({
              spawner,
              backend: { id: "codex", label: "fixture" },
              binary: "/bin/sh",
              args: [
                "-c",
                `python3 worker.py </dev/null; while [ ! -s worker.pid ]; do sleep 0.01; done; printf 'ready\\n'; ${ending === "success" ? "exit 0" : "sleep 100"}`,
              ],
              cwd,
              env: sanitizeInheritedEnvironment(),
              timeout: "700 millis",
              forceKillAfter: "100 millis",
              parseLine: () => ({
                sessionId: "same-session",
                ...(ending === "finalize" ? { finalizeText: "done" } : {}),
              }),
            })
            const result = yield* Effect.gen(function* () {
              if (ending !== "interrupt") return yield* Effect.exit(turn)
              const fiber = yield* Effect.forkChild(turn)
              yield* Effect.sleep("500 millis")
              yield* Fiber.interrupt(fiber)
              return yield* Fiber.await(fiber)
            })
            expect(yield* unrelated.isRunning).toBe(true)
            return result
          }),
        ).pipe(Effect.provide(BunServices.layer))
        const started = Date.now()
        const exit = await Effect.runPromise(program)
        pid = Number(
          await readFile(join(cwd, "worker.pid"), "utf8").catch(() => {
            throw new Error(JSON.stringify(exit))
          }),
        )
        expect(pid).toBeGreaterThan(1)
        expect(await alive(pid)).toBe(false)
        expect(Date.now() - started).toBeLessThan(4_000)
        expect(Exit.isSuccess(exit)).toBe(
          ending === "success" || ending === "finalize",
        )
        const lock = Bun.spawn([
          "flock",
          "-n",
          join(cwd, "resource.lock"),
          "true",
        ])
        expect(await lock.exited).toBe(0)
      } finally {
        if (pid === 0)
          pid = Number(
            await readFile(join(cwd, "worker.pid"), "utf8").catch(() => "0"),
          )
        if (pid > 1 && (await alive(pid))) process.kill(pid, "SIGKILL")
        await rm(cwd, { recursive: true, force: true })
      }
    }, 10_000)
  }
})

it("uses cgroups on a capable host without telling the operator anything", async () => {
  expect(await directLaunchReason()).toBeUndefined()
  expect(await processCleanupNotice()).toBeUndefined()
})

it("checks a directly launched process without ever signalling it", async () => {
  const child = Bun.spawn(["/bin/sleep", "100"])
  try {
    const receipt = { unit: "direct-fixture", pid: child.pid }
    for (const check of [
      stopRecordedInvocation,
      verifyRecordedInvocationStopped,
    ])
      await expect(Effect.runPromise(check(receipt))).rejects.toThrow(
        `Process ${child.pid} from the earlier run is still running`,
      )
    expect(await alive(child.pid)).toBe(true)
    // The same pid, started at another time, is a different process.
    await Effect.runPromise(
      stopRecordedInvocation({ ...receipt, startedAt: "1" }),
    )
    expect(await alive(child.pid)).toBe(true)
  } finally {
    child.kill("SIGKILL")
    await child.exited
  }
})

it("rejects a revoked launch gate before executing repository code", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rfa-revoked-"))
  try {
    const launch = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const boundary = yield* acquireInvocation({
            cwd,
            forceKillAfter: "100 millis",
          })
          return invocationCommand(boundary, "/bin/sh", [
            "-c",
            "touch should-not-exist",
          ])
        }),
      ),
    )
    const process = Bun.spawn([launch.command, ...launch.args], {
      cwd,
      stderr: "ignore",
    })
    expect(await process.exited).not.toBe(0)
    expect(await Bun.file(join(cwd, "should-not-exist")).exists()).toBe(false)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it.each(["next launch", "recorded recovery"] as const)(
  "reaps a crashed Harness invocation on %s without touching a live peer",
  async (mode) => {
    const cwd = await mkdtemp(join(tmpdir(), "rfa-recovery-"))
    const peerCwd = await mkdtemp(join(tmpdir(), "rfa-peer-"))
    const fixture = join(import.meta.dir, "fixtures/ownership-host.ts")
    const hosts: ReturnType<typeof Bun.spawn>[] = []
    const workers: number[] = []
    let unit = ""
    try {
      for (const directory of [cwd, peerCwd]) {
        await writeFile(join(directory, "worker.py"), worker)
        hosts.push(
          Bun.spawn([process.execPath, fixture, directory], {
            stdout: "ignore",
            stderr: "inherit",
          }),
        )
        const deadline = Date.now() + 5_000
        while (
          !(await Bun.file(join(directory, "worker.pid")).exists()) &&
          Date.now() < deadline
        )
          await Bun.sleep(20)
        workers.push(
          Number(await readFile(join(directory, "worker.pid"), "utf8")),
        )
      }
      const [orphan, peer] = workers
      if (!orphan || !peer) throw new Error("fixture did not start")
      const membership = await readFile(`/proc/${orphan}/cgroup`, "utf8")
      const [, slice, service = "", group] =
        /^0::(\/.+)\/(rfa-owner-[^/]+\.service)\/(rfa-inv-[^/\n]+)$/m.exec(
          membership,
        ) ?? []
      unit = service
      expect(unit).not.toBe("")
      // Pause the watchdog so this specifically exercises restart recovery, not
      // its automatic owner-death detection (covered by the next test).
      const show = Bun.spawn(
        ["systemctl", "--user", "show", unit, "--property=MainPID", "--value"],
        { stdout: "pipe" },
      )
      const anchor = Number(await new Response(show.stdout).text())
      expect(anchor).toBeGreaterThan(1)
      process.kill(anchor, "SIGSTOP")
      hosts[0]?.kill("SIGKILL")
      await hosts[0]?.exited
      expect(await alive(orphan)).toBe(true)
      if (mode === "recorded recovery") {
        const receipt = {
          unit: `${unit}/${group}`,
          cgroupPath: `/sys/fs/cgroup${slice}/${unit}/${group}`,
        }
        await expect(
          Effect.runPromise(verifyRecordedInvocationStopped(receipt)),
        ).rejects.toThrow("has not stopped")
        expect(await alive(orphan)).toBe(true)
        await Effect.runPromise(stopRecordedInvocation(receipt))
        await Effect.runPromise(verifyRecordedInvocationStopped(receipt))
        await Effect.runPromise(stopRecordedInvocation(receipt))
      } else
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const boundary = yield* acquireInvocation({
                cwd,
                forceKillAfter: "100 millis",
              })
              expect(boundary.unit).not.toContain(unit)
            }),
          ),
        )
      expect(await alive(orphan)).toBe(false)
      expect(await alive(peer)).toBe(true)
    } finally {
      for (const host of hosts) {
        host.kill("SIGKILL")
        await host.exited
      }
      if (unit)
        await Bun.spawn(["systemctl", "--user", "stop", unit], {
          stderr: "ignore",
        }).exited
      for (const pid of workers)
        if (await alive(pid)) process.kill(pid, "SIGKILL")
      await rm(cwd, { recursive: true, force: true })
      await rm(peerCwd, { recursive: true, force: true })
    }
  },
  15_000,
)

const waitUntil = async (
  condition: () => Promise<boolean>,
  timeoutMs: number,
) => {
  const deadline = Date.now() + timeoutMs
  while (!(await condition()) && Date.now() < deadline) await Bun.sleep(20)
  return condition()
}

/** An environment that runs this script instead of `systemd-run`. */
const replaceSystemdRun = async (bin: string, script: string) => {
  await writeFile(
    join(bin, "systemd-run"),
    `#!/usr/bin/env bash\nPATH=\${PATH#*:}\n${script}\n`,
    { mode: 0o755 },
  )
  return { ...process.env, PATH: `${bin}:${process.env.PATH}` }
}

// The fallback applies because the service cannot find Perl.
const watchdogs = [
  { watchdog: "pidfd", options: "" },
  { watchdog: "fallback", options: "--setenv=PATH=/nonexistent" },
] as const

/** Each watchdog process, with how often the kernel has scheduled it. */
const watchdogActivity = async (service: string) => {
  const pids = await readFile(join(service, "cgroup.procs"), "utf8")
  return Promise.all(
    pids
      .trim()
      .split("\n")
      .map(async (pid) => {
        const status = await readFile(`/proc/${pid}/status`, "utf8")
        const name = /^Name:\s+(.+)$/m.exec(status)?.[1]
        const wakeups = /^voluntary_ctxt_switches:\s+(\d+)$/m.exec(status)?.[1]
        return { pid, name, wakeups }
      }),
  )
}

it.each(watchdogs)(
  "reaps every invocation of a killed Harness and spares a live peer ($watchdog)",
  async ({ watchdog, options }) => {
    const root = await mkdtemp(join(tmpdir(), "rfa-owner-death-"))
    const hosts: ReturnType<typeof Bun.spawn>[] = []
    const workers: number[] = []
    try {
      const env = await replaceSystemdRun(
        root,
        `exec systemd-run ${options} "$@"`,
      )
      for (const names of [["first", "second"], ["peer"]]) {
        const worktrees = names.map((name) => join(root, name))
        for (const worktree of worktrees) {
          await mkdir(worktree)
          await writeFile(join(worktree, "worker.py"), worker)
        }
        hosts.push(
          Bun.spawn(
            [
              process.execPath,
              join(import.meta.dir, "fixtures/ownership-host.ts"),
              ...worktrees,
            ],
            { env, stdout: "ignore", stderr: "inherit" },
          ),
        )
        for (const worktree of worktrees) {
          const file = join(worktree, "worker.pid")
          const started = async () =>
            Number(await readFile(file, "utf8").catch(() => "0")) > 1
          expect(await waitUntil(started, 5_000)).toBe(true)
          workers.push(Number(await readFile(file, "utf8")))
        }
      }
      const [first = 0, second = 0, peer = 0] = workers
      const membership = await readFile(`/proc/${first}/cgroup`, "utf8")
      const service = `/sys/fs/cgroup${dirname(membership.trim().slice(3))}`
      if (watchdog === "pidfd") {
        const before = await watchdogActivity(service)
        expect(before.map(({ name }) => name)).toContain("perl")
        // An idle watchdog starts nothing and does not wake up at all.
        await Bun.sleep(3_000)
        expect(await watchdogActivity(service)).toEqual(before)
      }

      hosts[0]?.kill("SIGKILL")
      await hosts[0]?.exited
      // The fallback takes up to a second to notice. Both then allow the workers,
      // which ignore TERM, two seconds to stop.
      const gone = async () =>
        !(await alive(first)) &&
        !(await alive(second)) &&
        !(await exists(service))
      expect(await waitUntil(gone, watchdog === "pidfd" ? 4_000 : 5_000)).toBe(
        true,
      )
      expect(await alive(peer)).toBe(true)
    } finally {
      for (const host of hosts) {
        host.kill("SIGKILL")
        await host.exited
      }
      for (const pid of workers)
        if (await alive(pid)) process.kill(pid, "SIGKILL")
      await rm(root, { recursive: true, force: true })
    }
  },
  20_000,
)

const ownerEndings = [
  { ending: "exits normally", script: 'systemd-run $options "$@"' },
  {
    ending: "dies while its service starts",
    script: `kill -KILL $PPID
while [ -e /proc/$PPID ]; do sleep 0.01; done
systemd-run $options "$@"`,
  },
  {
    // The pid is alive, but it belongs to a process with another start time.
    ending: "has a pid that was reused",
    script: 'systemd-run $options "${@:1:$#-2}" 1 "${@:$#}"',
  },
]

it.each(
  ownerEndings.flatMap((ending) =>
    watchdogs.map((watchdog) => ({ ...ending, ...watchdog })),
  ),
)(
  "ends the service of an owner that $ending ($watchdog)",
  async ({ ending, script, options }) => {
    const bin = await mkdtemp(join(tmpdir(), "rfa-owner-ending-"))
    try {
      const env = await replaceSystemdRun(
        bin,
        `options=${options}\n${script}\necho $? >> ${bin}/started`,
      )
      const host = Bun.spawn(
        [process.execPath, join(import.meta.dir, "fixtures/probe-host.ts")],
        { env, stdout: "pipe", stderr: "inherit" },
      )
      const output = await new Response(host.stdout).text()
      await host.exited
      const started = () => exists(join(bin, "started"))
      expect(await waitUntil(started, 5_000)).toBe(true)
      expect(await readFile(join(bin, "started"), "utf8")).toMatch(/^(0\n)+$/)
      if (ending === "exits normally")
        expect(JSON.parse(output).units).toContain("rfa-owner-")
      if (ending === "has a pid that was reused")
        expect(JSON.parse(output)).toEqual({
          reason: expect.any(String),
          units: "",
        })
      const ended = async () =>
        (await systemctl(
          "list-units",
          "--plain",
          "--no-legend",
          `rfa-owner-${host.pid}-*`,
        )) === ""
      expect(await waitUntil(ended, 3_000)).toBe(true)
    } finally {
      await rm(bin, { recursive: true, force: true })
    }
  },
  15_000,
)

for (const ending of ["timeout", "interrupt", "success"] as const) {
  it(`reports cleanup failure separately from ${ending} and blocks reuse until verified`, async () => {
    const cwd = await mkdtemp(join(tmpdir(), "rfa-cleanup-failure-"))
    const originalBus = process.env.DBUS_SESSION_BUS_ADDRESS
    const originalRuntime = process.env.XDG_RUNTIME_DIR
    let events = ""
    let recorded: InvocationReceipt | undefined
    let confirmed = false
    try {
      const attempt = Effect.scoped(
        Effect.gen(function* () {
          const boundary = yield* acquireInvocation({
            cwd,
            forceKillAfter: "100 millis",
            track: {
              started: (receipt) =>
                Effect.sync(() => {
                  recorded = receipt
                }),
              stopped: () =>
                Effect.sync(() => {
                  confirmed = true
                }),
            },
          })
          if (boundary.membership === undefined)
            throw new Error("fixture requires cgroups")
          events = join(boundary.membership, "../cgroup.events")
          // Real OS failure: deny observation of this invocation and disconnect
          // only this test process's manager client. No kill function is mocked.
          yield* Effect.promise(() => chmod(events, 0))
          process.env.DBUS_SESSION_BUS_ADDRESS =
            "unix:path=/does-not-exist-rfa-fixture"
          process.env.XDG_RUNTIME_DIR = "/does-not-exist-rfa-fixture"
          if (ending !== "success") yield* Effect.never
        }),
      )
      const result = await Effect.runPromise(
        ending === "interrupt"
          ? Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(attempt)
              yield* Effect.sleep("300 millis")
              yield* Fiber.interrupt(fiber)
              return yield* Fiber.await(fiber)
            })
          : attempt.pipe(Effect.timeout("300 millis"), Effect.exit),
      )
      expect(Exit.isFailure(result)).toBe(true)
      const receipt = recorded
      if (receipt === undefined) throw new Error("missing launch receipt")
      expect(confirmed).toBe(false)
      expect(
        Exit.isFailure(
          await Effect.runPromise(
            stopRecordedInvocation(receipt).pipe(Effect.exit),
          ),
        ),
      ).toBe(true)
      if (Exit.isFailure(result)) {
        if (ending === "interrupt")
          expect(Cause.hasInterruptsOnly(result.cause)).toBe(true)
        else
          expect(Cause.pretty(result.cause)).toContain(
            ending === "timeout" ? "TimeoutError" : "cleanup",
          )
      }
      const blocked = await Effect.runPromise(
        Effect.scoped(acquireInvocation({ cwd })).pipe(Effect.exit),
      )
      expect(Exit.isFailure(blocked)).toBe(true)
    } finally {
      if (originalBus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS
      else process.env.DBUS_SESSION_BUS_ADDRESS = originalBus
      if (originalRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = originalRuntime
      if (events) await chmod(events, 0o644).catch(() => {})
      // Retrying the same worktree must first clear the failed old boundary.
      await Effect.runPromise(
        Effect.scoped(acquireInvocation({ cwd, forceKillAfter: "100 millis" })),
      )
      await rm(cwd, { recursive: true, force: true })
    }
  }, 10_000)
}

const ownedBoundary = (cwd: string) =>
  Effect.gen(function* () {
    const boundary = yield* acquireInvocation({
      cwd,
      forceKillAfter: "100 millis",
    })
    if (boundary.membership === undefined)
      throw new Error("fixture requires cgroups")
    const [service = "", group = ""] = boundary.unit.split("/")
    return { ...boundary, path: dirname(boundary.membership), service, group }
  })

const systemctl = async (...args: string[]) => {
  const child = Bun.spawn(["systemctl", "--user", ...args], { stdout: "pipe" })
  const output = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  return output.trim()
}

it("runs 100 sequential and 20 concurrent commands in one service", async () => {
  const run = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawnOwned(
      spawner,
      ChildProcess.make("/bin/cat", ["/proc/self/cgroup"], { cwd: tmpdir() }),
    )
    const output = yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.mkString,
    )
    expect(Number(yield* handle.exitCode)).toBe(0)
    return output.trim()
  }).pipe(Effect.scoped)
  const program = Effect.gen(function* () {
    const sequential = yield* Effect.forEach(
      Array.from({ length: 100 }),
      () => run,
    )
    const concurrent = yield* Effect.all(
      Array.from({ length: 20 }, () => run),
      { concurrency: "unbounded" },
    )
    return [...sequential, ...concurrent]
  }).pipe(Effect.provide(BunServices.layer))
  const groups = await Effect.runPromise(program)
  // Each command had its own group, and all groups were in one service.
  expect(new Set(groups).size).toBe(120)
  const services = new Set(groups.map((group) => dirname(group.slice(3))))
  expect(services.size).toBe(1)
  // The groups are gone, while the service waits for the next command.
  const [service = ""] = services
  const left = await readdir(`/sys/fs/cgroup${service}`)
  expect(left.filter((name) => name.startsWith("rfa-inv-"))).toEqual([])
  expect(await systemctl("is-active", basename(service))).toBe("active")
}, 30_000)

it("lets a command finish its own cleanup before it is killed", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rfa-graceful-"))
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          yield* spawnOwned(
            spawner,
            ChildProcess.make(
              "/bin/sh",
              [
                "-c",
                "trap 'sleep 0.2; touch cleaned; exit' TERM; touch ready; while :; do sleep 0.05; done",
              ],
              { cwd },
            ),
          )
          while (!(yield* Effect.promise(() => exists(join(cwd, "ready")))))
            yield* Effect.sleep("10 millis")
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    )
    expect(await exists(join(cwd, "cleaned"))).toBe(true)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 10_000)

it("does not signal helpers that a TERM handler starts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rfa-helpers-"))
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          // The other processes keep the harness busy signalling while the
          // handler already runs its helper.
          yield* spawnOwned(
            spawner,
            ChildProcess.make(
              "/bin/sh",
              [
                "-c",
                `trap 'sleep 0.2 && touch cleaned; exit' TERM
i=0; while [ $i -lt 200 ]; do sleep 100 & i=$((i+1)); done
touch ready; wait`,
              ],
              { cwd },
            ),
          )
          while (!(yield* Effect.promise(() => exists(join(cwd, "ready")))))
            yield* Effect.sleep("10 millis")
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    )
    expect(await exists(join(cwd, "cleaned"))).toBe(true)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}, 10_000)

it("starts a new service after something else stopped the shared one", async () => {
  const unitOf = () =>
    Effect.runPromise(
      Effect.scoped(
        ownedBoundary(tmpdir()).pipe(Effect.map(({ service }) => service)),
      ),
    )
  const first = await unitOf()
  await systemctl("stop", first)
  const second = await unitOf()
  expect(second).not.toBe(first)
  expect(await unitOf()).toBe(second)
}, 10_000)

it.each(["next launch", "recorded recovery"] as const)(
  "stops an invocation of an earlier version on %s",
  async (mode) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "rfa-legacy-")))
    const { path, group } = await Effect.runPromise(
      Effect.scoped(ownedBoundary(cwd)),
    )
    // Earlier versions named the service of each launch after its worktree and
    // owner. No process has start time 1, so this owner is dead.
    const worktree = group.split("-").slice(0, 3).join("-")
    const unit = `${worktree}-${process.pid}-1-${randomUUID()}.service`
    const receipt = { unit, cgroupPath: join(path, "../..", unit) }
    try {
      const start = Bun.spawn([
        "systemd-run",
        "--user",
        "--quiet",
        "--collect",
        `--unit=${unit}`,
        "--property=Delegate=yes",
        "/bin/sleep",
        "100",
      ])
      expect(await start.exited).toBe(0)
      await expect(
        Effect.runPromise(verifyRecordedInvocationStopped(receipt)),
      ).rejects.toThrow("has not stopped")
      await Effect.runPromise(
        mode === "recorded recovery"
          ? stopRecordedInvocation(receipt)
          : Effect.scoped(acquireInvocation({ cwd })),
      )
      await Effect.runPromise(verifyRecordedInvocationStopped(receipt))
    } finally {
      await Bun.spawn(["systemctl", "--user", "stop", unit], {
        stderr: "ignore",
      }).exited
      await rm(cwd, { recursive: true, force: true })
    }
  },
  10_000,
)

it("kills a command that ignores TERM and keeps starting processes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "rfa-forking-"))
  let path = ""
  try {
    const attempt = Effect.scoped(
      Effect.gen(function* () {
        const boundary = yield* ownedBoundary(cwd)
        path = boundary.path
        const loop = "while :; do /bin/true; done"
        const launch = invocationCommand(boundary, "/bin/sh", [
          "-c",
          `trap '' TERM; touch ready; ${`${loop} & `.repeat(4)}wait`,
        ])
        Bun.spawn([launch.command, ...launch.args], { cwd })
        while (!(yield* Effect.promise(() => exists(join(cwd, "ready")))))
          yield* Effect.sleep("10 millis")
        yield* Effect.sleep("100 millis")
      }),
    )
    const finished = await Promise.race([
      Effect.runPromise(attempt).then(() => true),
      Bun.sleep(4_000).then(() => false),
    ])
    expect(finished).toBe(true)
    expect(await exists(path)).toBe(false)
  } finally {
    await writeFile(join(path, "cgroup.kill"), "1").catch(() => {})
    await rm(cwd, { recursive: true, force: true })
  }
}, 10_000)

it("leaves no service running when the startup check chooses direct launch", async () => {
  const bin = await mkdtemp(join(tmpdir(), "rfa-probe-"))
  try {
    // Real OS failure: the service starts, but its cgroup refuses new groups.
    const env = await replaceSystemdRun(
      bin,
      `systemd-run "$@" || exit
for arg; do case $arg in --unit=*) unit=\${arg#--unit=};; esac; done
chmod 555 "/sys/fs/cgroup$(systemctl --user show "$unit" -p ControlGroup --value)"`,
    )
    const host = Bun.spawn(
      [process.execPath, join(import.meta.dir, "fixtures/probe-host.ts")],
      {
        env,
        stdout: "pipe",
        stderr: "inherit",
      },
    )
    const { reason, units } = await new Response(host.stdout).json()
    expect(reason).toContain("EACCES")
    expect(units).toBe("")
  } finally {
    await rm(bin, { recursive: true, force: true })
  }
}, 15_000)
