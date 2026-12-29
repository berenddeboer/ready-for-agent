import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Clock, Deferred, Duration, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import {
  AgentBackend,
  AgentBackendExitError,
  AgentBackendTimeoutError,
} from "@ready-for-agent/agent-backend"
import { Claude, ClaudeRemoteControl } from "../src/index.js"
import { ClaudeHooks } from "../src/lib/remote-hooks.js"
import {
  usesClaudeAccount,
  wantsRemoteControl,
} from "../src/lib/remote-preference.js"
import { describe, expect, test } from "bun:test"

// A real PTY child exercises argv, authentication, HTTP and process teardown.
// No installed Claude, account, workspace trust or network access is needed.
const fakeClaude = `#!${process.execPath}
import {appendFileSync,mkdirSync} from "node:fs"
const argv = process.argv.slice(2)
const arg = flag => argv[argv.indexOf(flag)+1]
if (argv[0] === "--version") {
  console.log(process.env.TEST_VERSION ?? "2.1.354 (Claude Code)")
  process.exit()
}
if (argv[0] === "auth") {
  console.log(JSON.stringify({loggedIn:true,authMethod:process.env.TEST_AUTH || "claude.ai",apiProvider:"firstParty"}))
  process.exit()
}
const session_id = arg(argv.includes("--resume")?"--resume":"--session-id")
appendFileSync("submissions",session_id+"\\n")
if (argv.includes("-p")) {
  if (!argv.includes("--")) await Bun.stdin.text()
  console.log(JSON.stringify({type:"result",session_id,result:"headless"}))
  process.exit()
}
if (!process.stdin.isTTY || !process.stdout.isTTY || !argv.includes("--dangerously-skip-permissions")) process.exit(2)
const token=process.env.RFA_CLAUDE_HOOK_TOKEN
if (!token || argv.join(" ").includes(token)) process.exit(3)
const prompt=arg("--")
const {hooks}=JSON.parse(arg("--settings"))
const send=async (hook_event_name,fields={},prompt_id="a")=>{
 const h=hooks[hook_event_name][0].hooks[0]
 if(h.type!=="http" || !h.allowedEnvVars.includes("RFA_CLAUDE_HOOK_TOKEN"))process.exit(4)
 const res=await fetch(h.url,{method:"POST",headers:{
   Authorization:h.headers.Authorization.replace("$RFA_CLAUDE_HOOK_TOKEN",token),
   "Content-Type":"application/json"
 },body:JSON.stringify({hook_event_name,session_id,prompt_id,...fields})})
 if(!res.ok)process.exit(5)
}
const status=(status, fields={})=>Bun.write(
 process.env.CLAUDE_CONFIG_DIR+"/sessions/"+process.pid+".json",
 JSON.stringify({pid:process.pid, sessionId:session_id, bridgeSessionId:"session_test", status, statusUpdatedAt:Date.now(), ...fields}),
)
await Bun.write("child",String(process.pid))
if(prompt==="exit") process.exit(7)
await status("busy")
// Claude's own record of a delivered prompt, keyed by the hooks' prompt_id.
const record=(content, promptId, fields={})=>{
 const dir=process.env.CLAUDE_CONFIG_DIR+"/projects/checkout"
 mkdirSync(dir,{recursive:true})
 appendFileSync(dir+"/"+session_id+".jsonl",JSON.stringify({type:"user",promptId,isSidechain:false,timestamp:new Date().toISOString(),message:{role:"user",content},...fields})+"\\n")
}
const released=async()=>{
 await Bun.write("ready","")
 while(!(await Bun.file("release").exists())) await Bun.sleep(10)
}
const finishTurn=async()=>{
 await send("Stop",{last_assistant_message:"done"})
 await status("idle")
 setInterval(()=>{},10000)
 await new Promise(()=>{})
}
if(prompt==="silent") await released()
if(prompt==="unattributed"){
 record("an operator's prompt","b")
 record(prompt,"stale",{timestamp:new Date(Date.now()-60000).toISOString()})
 record(prompt,"side",{isSidechain:true})
 await send("UserPromptSubmit",{prompt:"an operator's prompt"},"b")
 await send("PreToolUse",{},"b")
 await send("Stop",{last_assistant_message:"wrong"},"stale")
 await send("PreToolUse",{},"side")
 await send("PreToolUse",{agent_id:"nested"})
 await released()
}
if(prompt.endsWith("missed")){
 const slash=/^\\/(\\S+)\\n([\\s\\S]*)$/.exec(prompt)
 record(slash?"<command-message>"+slash[1]+"</command-message>\\n<command-name>/"+slash[1]+"</command-name>\\n<command-args>"+slash[2]+"</command-args>":prompt,"a")
 await send("PreToolUse")
 await released()
 await finishTurn()
}
if(prompt==="unmatched"){
 record(prompt,"a")
 await send("UserPromptSubmit",{prompt:"rewritten"})
 await released()
 await finishTurn()
}
if(prompt==="silent"||prompt==="unattributed") await new Promise(()=>setInterval(()=>{},10000))
await send("UserPromptSubmit",{prompt:"unrelated"},"b")
await send("UserPromptSubmit",{prompt})
await send("UserPromptSubmit",{prompt})
await send("Stop",{last_assistant_message:"unrelated"},"b")
await send("Stop",{session_id:"other",last_assistant_message:"wrong"})
await send("Stop",{agent_id:"nested",last_assistant_message:"subagent"})
if(prompt==="failure") await send("StopFailure",{error:"rate_limit"})
else if(prompt==="cancel") await send("Interrupt")
else if(prompt==="end") await send("SessionEnd")
else if(prompt==="reject") await status("idle")
else if(prompt==="lost-final"){
 await send("Stop",{last_assistant_message:"superseded"})
 await send("PreToolUse")
 await status("idle")
}
else if(prompt==="hang") await send("PreToolUse")
else {
 if (prompt==="multiple") {
    await send("Stop",{last_assistant_message:"intermediate"})
    await status("idle",{statusUpdatedAt:Date.now()-60000})
    await Bun.sleep(180)
    await status("busy")
    await Bun.sleep(140)
 }
 if (prompt==="busy") process.on("SIGUSR1",async()=>{
    await status("busy")
    await send("UserPromptSubmit",{prompt:"operator"},"human")
    await Bun.write("browser-prompt","started")
 })
 const answer=[arg("--model"),arg("--effort"),argv.includes("--resume"),prompt].join(":")
 await send("Stop",{last_assistant_message:answer})
 await status("idle")
}
setInterval(()=>{},10000)
`

const withAgent = async (
  run: (input: {
    dir: string
    remote: ClaudeRemoteControl
    layer: Layer.Layer<AgentBackend>
  }) => Promise<void>,
  auth = "claude.ai",
  version = "2.1.354 (Claude Code)",
) => {
  const dir = await mkdtemp(join(tmpdir(), "claude-interactive-"))
  const binary = join(dir, "claude")
  const remote = new ClaudeRemoteControl()
  try {
    await writeFile(binary, fakeClaude, { mode: 0o700 })
    await writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ remoteControlAtStartup: true }),
    )
    const layer = Claude.layer({
      binary,
      remoteControl: remote,
      environment: {
        PATH: process.env.PATH,
        CLAUDE_CONFIG_DIR: dir,
        TEST_AUTH: auth,
        TEST_VERSION: version,
      },
    }).pipe(Layer.provide(BunServices.layer))
    await run({ dir, remote, layer })
  } finally {
    await remote.dispose()
    await rm(dir, { force: true, recursive: true })
  }
}

const writeStatus = (
  dir: string,
  pid: number,
  sessionId: string,
  bridgeSessionId: string | undefined,
) =>
  writeFile(
    join(dir, "sessions", `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId,
      bridgeSessionId,
      status: "idle",
      statusUpdatedAt: Date.now(),
    }),
  )

const startBrowserPrompt = async (dir: string) => {
  const pid = Number(await readFile(join(dir, "child"), "utf8"))
  process.kill(pid, "SIGUSR1")
  const started = Bun.file(join(dir, "browser-prompt"))
  const deadline = Date.now() + 1500
  while (!(await started.exists()) && Date.now() < deadline) await Bun.sleep(10)
  expect(await started.exists()).toBeTrue()
  return pid
}

/** Test clock for turn, startup and browser deadlines. The PTY child, HTTP
 * hooks and status polling keep running in real time. */
const withTestClock = (
  run: (clock: {
    layer: Layer.Layer<never>
    advance: (duration: Duration.Input) => Promise<void>
    /** Sleeps of exactly this length that have not expired or been cancelled. */
    pending: (duration: Duration.Input) => number
  }) => Promise<void>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const testClock = yield* TestClock.make()
        const sleeps = new Map<number, number>()
        const count = (ms: number, change: number) =>
          sleeps.set(ms, (sleeps.get(ms) ?? 0) + change)
        const clock: Clock.Clock = {
          ...testClock,
          sleep: (duration) => {
            const ms = Duration.toMillis(duration)
            return Effect.suspend(() => {
              count(ms, 1)
              return testClock.sleep(duration)
            }).pipe(Effect.ensuring(Effect.sync(() => count(ms, -1))))
          },
        }
        yield* Effect.promise(() =>
          run({
            layer: Layer.succeed(Clock.Clock, clock),
            advance: (duration) =>
              Effect.runPromise(testClock.adjust(duration)),
            pending: (duration) => sleeps.get(Duration.toMillis(duration)) ?? 0,
          }),
        )
      }),
    ),
  )

const waitUntil = async (condition: () => boolean) => {
  const deadline = Date.now() + 2000
  while (!condition() && Date.now() < deadline) await Bun.sleep(10)
  expect(condition()).toBeTrue()
}

const waitForFile = async (path: string) => {
  const deadline = Date.now() + 2000
  while (!(await Bun.file(path).exists()) && Date.now() < deadline)
    await Bun.sleep(10)
  expect(await Bun.file(path).exists()).toBeTrue()
}

const input = {
  model: "sonnet",
  thinkingLevel: "high",
  timeout: "3 seconds" as const,
}
const interactive = describe.skipIf(process.platform !== "linux")

interactive("Claude interactive turns", () => {
  test("only the matching prompt completes the turn; resume pins the same session and new model", async () => {
    await withAgent(async ({ dir, remote, layer }) => {
      const accepted: string[] = []
      const replies: string[] = []
      const ids: string[] = []
      const pid = async () => Number(await readFile(join(dir, "child"), "utf8"))
      const common = {
        ...input,
        cwd: dir,
        onTerminalReply: ({ assistantText }: { assistantText: string }) =>
          Effect.sync(() => {
            replies.push(assistantText)
          }),
      }
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          const first = yield* backend.startTurn({
            ...common,
            prompt: "--not-a-flag",
            onSessionId: (id) =>
              Effect.sync(() => {
                ids.push(id)
              }),
          })
          const oldPid = yield* Effect.promise(pid)
          expect(process.kill(oldPid, 0)).toBe(true)
          expect(remote.sessionUrl(first.sessionId)).toBe(
            "https://claude.ai/code/session_test",
          )
          expect(remote.sessionUrl("other")).toBeNull()
          const second = yield* backend.continueTurn({
            ...common,
            sessionId: first.sessionId,
            model: "opus",
            command: "review",
            prompt: "the diff",
            onPromptAccepted: () => accepted.push("yes"),
          })
          expect(() => process.kill(oldPid, 0)).toThrow()
          return { first, second }
        }).pipe(Effect.provide(layer)),
      )
      expect(ids).toEqual([result.first.sessionId])
      expect(result.first.sessionId).toBe(result.second.sessionId)
      expect(accepted).toEqual(["yes"])
      expect(replies).toEqual([
        "sonnet:high:false:--not-a-flag",
        "opus:high:true:/review\nthe diff",
      ])
      const last = await pid()
      await remote.dispose()
      expect(remote.sessionUrl(result.first.sessionId)).toBeNull()
      expect(() => process.kill(last, 0)).toThrow()
    })
  })
  test.each([
    ["failure", "rate_limit"],
    ["cancel", "interrupted"],
    ["exit", "exited"],
    ["end", "ended the session"],
    ["lost-final", "without a confirmed"],
  ] as const)("ends %s without replaying a prompt", async (prompt, detail) => {
    await withAgent(async ({ dir, remote, layer }) => {
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          return yield* agent
            .startTurn({ ...input, cwd: dir, prompt })
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer)),
      )
      expect(error).toBeInstanceOf(AgentBackendExitError)
      expect(error.message).toContain(detail)
      if (error instanceof AgentBackendExitError && error.sessionId)
        expect(remote.sessionUrl(error.sessionId)).toBeNull()
    })
  })
  test("an ambiguous continuation is submitted once and cannot trigger automatic provider recovery", async () => {
    await withAgent(async ({ dir, layer }) => {
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend
            .continueTurn({
              ...input,
              cwd: dir,
              sessionId: "existing",
              prompt: "lost-final",
            })
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer)),
      )
      expect(error).toBeInstanceOf(AgentBackendExitError)
      if (error instanceof AgentBackendExitError) {
        expect(error.classification).toBeUndefined()
        expect(error.message).toContain("not retried")
      }
      expect(await readFile(join(dir, "submissions"), "utf8")).toBe(
        "existing\n",
      )
    })
  })

  test("timeout closes the PTY and removes the live link", async () => {
    await withAgent(async ({ dir, remote, layer }) => {
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          return yield* agent
            .startTurn({
              ...input,
              cwd: dir,
              prompt: "hang",
              timeout: "1500 millis",
            })
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer)),
      )
      expect(error).toBeInstanceOf(AgentBackendTimeoutError)
      if (error instanceof AgentBackendTimeoutError && error.sessionId)
        expect(remote.sessionUrl(error.sessionId)).toBeNull()
      const pid = Number(await readFile(join(dir, "child"), "utf8"))
      expect(() => process.kill(pid, 0)).toThrow()
    })
  })
  test("cancelling a running turn waits for its terminal to exit", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const accepted = Deferred.makeUnsafe<void>()
      const sessionId = "in-progress"
      const fiber = Effect.runFork(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          return yield* agent.continueTurn({
            ...input,
            cwd: dir,
            sessionId,
            prompt: "hang",
            onPromptAccepted: () => Deferred.doneUnsafe(accepted, Effect.void),
          })
        }).pipe(Effect.provide(layer)),
      )
      await Effect.runPromise(
        Deferred.await(accepted).pipe(Effect.timeout("2 seconds")),
      )
      const pid = Number(await readFile(join(dir, "child"), "utf8"))
      expect(process.kill(pid, 0)).toBe(true)
      await Effect.runPromise(Fiber.interrupt(fiber))
      expect(remote.sessionUrl(sessionId)).toBeNull()
      expect(() => process.kill(pid, 0)).toThrow()
    })
  })

  test("failed containment cannot hang cancellation or permit reuse before cleanup succeeds", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const accepted = Deferred.makeUnsafe<void>()
      const fiber = Effect.runFork(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          yield* agent.continueTurn({
            ...input,
            cwd: dir,
            sessionId: "blocked",
            prompt: "hang",
            timeout: "10 seconds",
            onPromptAccepted: () => Deferred.doneUnsafe(accepted, Effect.void),
          })
        }).pipe(Effect.provide(layer)),
      )
      await Effect.runPromise(
        Deferred.await(accepted).pipe(Effect.timeout("3 seconds")),
      )
      const pid = Number(await readFile(join(dir, "child"), "utf8"))
      const membership = await readFile(`/proc/${pid}/cgroup`, "utf8")
      const group =
        /^0::(\/[^\n]+\/rfa-owner-[a-f0-9-]+\.service\/rfa-inv-[a-f0-9-]+)$/m.exec(
          membership,
        )?.[1]
      if (!group) throw new Error("Missing test invocation boundary")
      const events = join("/sys/fs/cgroup", group, "cgroup.events")
      const bus = process.env.DBUS_SESSION_BUS_ADDRESS
      const runtime = process.env.XDG_RUNTIME_DIR
      // Same real containment fault as the invocation ownership suite:
      // disconnect this client and deny observation of just this test unit.
      try {
        await chmod(events, 0)
        process.env.DBUS_SESSION_BUS_ADDRESS =
          "unix:path=/does-not-exist-rfa-fixture"
        process.env.XDG_RUNTIME_DIR = "/does-not-exist-rfa-fixture"
        await Effect.runPromise(
          Fiber.interrupt(fiber).pipe(Effect.timeout("4 seconds")),
        )
        expect(remote.sessionUrl("blocked")).toBeNull()
        const blocked = await Effect.runPromise(
          remote.releaseWorktree(dir).pipe(Effect.flip),
        )
        expect(blocked.message).toContain("reuse is blocked")
      } finally {
        if (bus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS
        else process.env.DBUS_SESSION_BUS_ADDRESS = bus
        if (runtime === undefined) delete process.env.XDG_RUNTIME_DIR
        else process.env.XDG_RUNTIME_DIR = runtime
        await chmod(events, 0o644).catch(() => {})
      }
      await Effect.runPromise(remote.releaseWorktree(dir))
      expect(() => process.kill(pid, 0)).toThrow()
    })
  }, 12000)

  test("only checkpoints the final Stop after other hooks finish; a rejected submission is not delivered", async () => {
    await withAgent(async ({ dir, layer }) => {
      const accepted: string[] = []
      const replies: string[] = []
      await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          const turn = (prompt: string) =>
            agent.continueTurn({
              ...input,
              sessionId: "existing",
              cwd: dir,
              prompt,
              onPromptAccepted: () => accepted.push(prompt),
              onTerminalReply: ({ assistantText }) =>
                Effect.sync(() => {
                  replies.push(assistantText)
                }),
            })
          const error = yield* turn("reject").pipe(Effect.flip)
          expect(error.message).toContain("without a confirmed")
          expect(accepted).toEqual([])
          expect(replies).toEqual([])
          const result = yield* turn("multiple")
          expect(result.assistantText).toBe("sonnet:high:true:multiple")
          expect(accepted).toEqual(["multiple"])
          expect(replies).toEqual([result.assistantText])
        }).pipe(Effect.provide(layer)),
      )
    })
  })

  test("reserves the worktree before the first Claude process starts, and releases it on cancellation", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          const reserved = yield* Deferred.make<string>()
          const turn = { ...input, cwd: dir, prompt: "install" }
          const first = yield* backend
            .startTurn({
              ...turn,
              onSessionId: (id) =>
                Deferred.succeed(reserved, id).pipe(
                  Effect.andThen(Effect.never),
                ),
            })
            .pipe(Effect.forkScoped)
          const sessionId = yield* Deferred.await(reserved)
          const second = yield* backend
            .startTurn({ ...turn, prompt: "implement" })
            .pipe(Effect.flip)
          expect(second).toMatchObject({
            operatorActionable: true,
            message:
              "Another Claude Code session is using this worktree. Wait for it to finish, then retry.",
          })
          const same = yield* backend
            .continueTurn({ ...turn, sessionId, prompt: "implement" })
            .pipe(Effect.flip)
          expect(same).toMatchObject({
            operatorActionable: true,
            message:
              "The harness is already running a turn in this Claude Code session. Wait for that turn to finish, then retry.",
          })
          const cleanup = yield* remote.releaseWorktree(dir).pipe(Effect.flip)
          expect(cleanup.message).toContain("automated turn")
          yield* Fiber.interrupt(first)
          yield* remote.releaseWorktree(dir)
        }).pipe(Effect.scoped, Effect.provide(layer)),
      )
    })
  })

  test("refuses a turn while the harness shuts down", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      await remote.dispose()
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend
            .startTurn({ ...input, cwd: dir, prompt: "implement" })
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer)),
      )
      expect(error).toMatchObject({
        operatorActionable: true,
        message:
          "The harness is shutting down. Wait until it is running again, then retry.",
      })
    })
  })

  test("a new Session in the same checkout closes the previous writer, even through a symlink", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const alias = join(dir, "alias")
      await symlink(dir, alias)
      const nextId = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          const first = yield* backend.startTurn({
            ...input,
            cwd: dir,
            prompt: "install",
          })
          const pid = Number(
            yield* Effect.promise(() => readFile(join(dir, "child"), "utf8")),
          )
          const second = yield* backend.startTurn({
            ...input,
            cwd: alias,
            prompt: "implement",
          })
          expect(first.sessionId).not.toBe(second.sessionId)
          expect(remote.sessionUrl(first.sessionId)).toBeNull()
          expect(() => process.kill(pid, 0)).toThrow()
          return second.sessionId
        }).pipe(Effect.provide(layer)),
      )
      expect(remote.sessionUrl(nextId)).toBeTruthy()
      const pid = Number(await readFile(join(dir, "child"), "utf8"))
      await Effect.runPromise(remote.releaseWorktree(dir))
      expect(remote.sessionUrl(nextId)).toBeNull()
      expect(() => process.kill(pid, 0)).toThrow()
    })
  })

  test("a browser prompt blocks other writers until Claude returns to idle, even without a Stop", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const acceptedIds: string[] = []
      await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          const first = yield* agent.startTurn({
            ...input,
            cwd: dir,
            prompt: "busy",
          })
          const pid = yield* Effect.promise(() => startBrowserPrompt(dir))
          for (const [run, message] of [
            [
              agent.continueTurn({
                ...input,
                sessionId: first.sessionId,
                cwd: dir,
                prompt: "next",
              }),
              "Claude Code is responding in this session. Wait for the current turn to finish, then retry.",
            ],
            [
              agent.startTurn({
                ...input,
                cwd: dir,
                prompt: "another",
                onSessionId: (id) =>
                  Effect.sync(() => {
                    acceptedIds.push(id)
                  }),
              }),
              "Another Claude Code session is using this worktree. Wait for it to finish, then retry.",
            ],
          ] as const) {
            const error = yield* run.pipe(Effect.flip)
            expect(error).toBeInstanceOf(AgentBackendExitError)
            expect(error).toMatchObject({ operatorActionable: true, message })
          }
          expect(acceptedIds).toEqual([])
          expect(process.kill(pid, 0)).toBe(true)
          expect(remote.sessionUrl(first.sessionId)).toBe(
            "https://claude.ai/code/session_test",
          )
          yield* Effect.promise(() =>
            writeStatus(dir, pid, first.sessionId, "session_test"),
          )
          yield* Effect.sleep("250 millis")
          const result = yield* agent.continueTurn({
            ...input,
            cwd: dir,
            sessionId: first.sessionId,
            prompt: "try again",
          })
          expect(result.assistantText).toContain("try again")
        }).pipe(Effect.provide(layer)),
      )
    })
  })

  test.each([
    ["a lost UserPromptSubmit", { prompt: "missed" }],
    [
      "a lost slash command UserPromptSubmit",
      { prompt: "missed", command: "review" },
    ],
    ["an unmatched UserPromptSubmit and no tool call", { prompt: "unmatched" }],
  ])(
    "a resumed turn survives the startup deadline after %s",
    async (_, turn) => {
      await withTestClock(async (clock) => {
        await withAgent(async ({ dir, layer }) => {
          let accepted = 0
          const running = Effect.runPromise(
            Effect.gen(function* () {
              const agent = yield* AgentBackend
              return yield* agent.continueTurn({
                ...input,
                timeout: "1 hour",
                ...turn,
                cwd: dir,
                sessionId: "existing",
                onPromptAccepted: () => accepted++,
              })
            }).pipe(Effect.provide(layer), Effect.provide(clock.layer)),
          )
          await waitForFile(join(dir, "ready"))
          await clock.advance("30 seconds")
          await writeFile(join(dir, "release"), "")
          expect((await running).assistantText).toBe("done")
          expect(accepted).toBe(1)
        })
      })
    },
  )

  test.each([
    ["silent", "did not confirm the prompt"],
    ["unattributed", "could not be attributed"],
  ])(
    "fails at the deadline without replay when the start is %s",
    async (prompt, detail) => {
      await withTestClock(async (clock) => {
        await withAgent(async ({ dir, layer }) => {
          let accepted = 0
          const running = Effect.runPromise(
            Effect.gen(function* () {
              const agent = yield* AgentBackend
              return yield* agent
                .continueTurn({
                  ...input,
                  timeout: "1 hour",
                  cwd: dir,
                  sessionId: "existing",
                  prompt,
                  onPromptAccepted: () => accepted++,
                })
                .pipe(Effect.flip)
            }).pipe(Effect.provide(layer), Effect.provide(clock.layer)),
          )
          await waitForFile(join(dir, "ready"))
          await waitUntil(() => clock.pending("30 seconds") === 1)
          await clock.advance("29999 millis")
          expect(clock.pending("30 seconds")).toBe(1)
          await clock.advance("1 millis")
          const error = await running
          expect(error.message).toContain(detail)
          expect(error.message).toContain("not retried")
          expect(accepted).toBe(0)
          expect(await readFile(join(dir, "submissions"), "utf8")).toBe(
            "existing\n",
          )
        })
      })
    },
  )

  test("an idle session has no time limit, including after a browser prompt finishes", async () => {
    await withTestClock(async (clock) => {
      await withAgent(async ({ dir, layer, remote }) => {
        const { sessionId } = await Effect.runPromise(
          Effect.gen(function* () {
            const agent = yield* AgentBackend
            return yield* agent.startTurn({
              ...input,
              timeout: "1 hour",
              cwd: dir,
              prompt: "busy",
            })
          }).pipe(Effect.provide(layer), Effect.provide(clock.layer)),
        )
        const expectOpenAfterADay = async (pid: number) => {
          await clock.advance("24 hours")
          await Bun.sleep(250)
          expect(remote.sessionUrl(sessionId)).toBe(
            "https://claude.ai/code/session_test",
          )
          expect(process.kill(pid, 0)).toBe(true)
        }
        await expectOpenAfterADay(
          Number(await readFile(join(dir, "child"), "utf8")),
        )

        const pid = await startBrowserPrompt(dir)
        expect(clock.pending("30 minutes")).toBe(1)
        await writeStatus(dir, pid, sessionId, "session_test")
        await waitUntil(() => clock.pending("30 minutes") === 0)
        await expectOpenAfterADay(pid)

        await Effect.runPromise(remote.releaseWorktree(dir))
        expect(remote.sessionUrl(sessionId)).toBeNull()
        expect(() => process.kill(pid, 0)).toThrow()
      })
    })
  })

  test("a browser prompt that never returns to idle disconnects after 30 minutes without hook activity", async () => {
    await withTestClock(async (clock) => {
      await withAgent(async ({ dir, layer, remote }) => {
        const { sessionId } = await Effect.runPromise(
          Effect.gen(function* () {
            const agent = yield* AgentBackend
            return yield* agent.startTurn({
              ...input,
              timeout: "1 hour",
              cwd: dir,
              prompt: "busy",
            })
          }).pipe(Effect.provide(layer), Effect.provide(clock.layer)),
        )
        await startBrowserPrompt(dir)
        await clock.advance("29 minutes")
        // More hook activity restarts the 30 minutes.
        await rm(join(dir, "browser-prompt"))
        const pid = await startBrowserPrompt(dir)
        await clock.advance("29 minutes")
        await Bun.sleep(250)
        expect(remote.sessionUrl(sessionId)).toBeTruthy()
        expect(process.kill(pid, 0)).toBe(true)
        await clock.advance("1 minute")
        await waitUntil(() => remote.sessionUrl(sessionId) === null)
        // The link drops first; releasing awaits the process teardown.
        await Effect.runPromise(remote.releaseWorktree(dir))
        expect(() => process.kill(pid, 0)).toThrow()
      })
    })
  })

  test("Reset revokes an active browser prompt in a retained session", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const first = await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          return yield* agent.startTurn({ ...input, cwd: dir, prompt: "busy" })
        }).pipe(Effect.provide(layer)),
      )
      const pid = await startBrowserPrompt(dir)
      await Effect.runPromise(remote.releaseWorktree(dir))
      expect(remote.sessionUrl(first.sessionId)).toBeNull()
      expect(() => process.kill(pid, 0)).toThrow()
    })
  })

  test("the live URL follows bridge disconnect and reconnection, never a different session or a malformed ID", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const { sessionId } = await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          return yield* agent.startTurn({
            ...input,
            cwd: dir,
            prompt: "initial",
          })
        }).pipe(Effect.provide(layer)),
      )
      const pid = Number(await readFile(join(dir, "child"), "utf8"))
      expect(remote.sessionUrl(sessionId)).toBe(
        "https://claude.ai/code/session_test",
      )
      for (const [id, bridge] of [
        [sessionId, undefined],
        ["other", "session_wrong"],
        [sessionId, "session_abc/../other"],
      ] as const) {
        await writeStatus(dir, pid, id, bridge)
        expect(remote.sessionUrl(sessionId)).toBeNull()
      }
      await writeStatus(dir, pid, sessionId, "session_reconnected")
      expect(remote.sessionUrl(sessionId)).toBe(
        "https://claude.ai/code/session_reconnected",
      )
      expect(process.kill(pid, 0)).toBe(true)
    })
  })

  test("applies the HTTP allowlist to the actual loopback endpoint before submission", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      const url = remote.hookUrl()
      const settings = join(dir, "settings.json")
      const setUrls = (allowedHttpHookUrls: string[]) =>
        writeFile(
          settings,
          JSON.stringify({ remoteControlAtStartup: true, allowedHttpHookUrls }),
        )
      await setUrls([
        "https://hooks.example.org/*",
        "http://127.0.0.1:*/different",
      ])
      const run = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const agent = yield* AgentBackend
            return yield* agent.startTurn({
              ...input,
              cwd: dir,
              prompt: "test",
            })
          }).pipe(Effect.provide(layer)),
        )
      expect((await run()).assistantText).toBe("headless")
      expect(await Bun.file(join(dir, "child")).exists()).toBe(false)
      await setUrls(["http://127.0.0.1:*/internal/*"])
      expect((await run()).assistantText).toBe("sonnet:high:false:test")
      await setUrls([url])
      expect(
        wantsRemoteControl(
          { cwd: dir, environment: { CLAUDE_CONFIG_DIR: dir } },
          () => url,
        ),
      ).toBeTrue()
      await setUrls([])
      expect((await run()).assistantText).toBe("headless")
    })
  })

  test("an oversized continuation returns to print mode on the same transcript", async () => {
    await withAgent(async ({ dir, layer, remote }) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          const first = yield* agent.startTurn({
            ...input,
            cwd: dir,
            prompt: "start",
          })
          const second = yield* agent.continueTurn({
            ...input,
            sessionId: first.sessionId,
            cwd: dir,
            prompt: "a".repeat(65537),
          })
          expect(second).toEqual({
            sessionId: first.sessionId,
            assistantText: "headless",
          })
          expect(remote.sessionUrl(first.sessionId)).toBeNull()
        }).pipe(Effect.provide(layer)),
      )
    })
  })

  test("a project can opt out but cannot opt in for the user", async () => {
    await withAgent(async ({ dir, layer }) => {
      const config = join(dir, "settings.json")
      const local = join(dir, ".claude", "settings.local.json")
      const options = { cwd: dir, environment: { CLAUDE_CONFIG_DIR: dir } }
      expect(wantsRemoteControl(options)).toBeTrue()
      await mkdir(join(dir, ".claude"))
      await writeFile(local, '{"remoteControlAtStartup":false}')
      expect(wantsRemoteControl(options)).toBeFalse()
      const response = await Effect.runPromise(
        Effect.gen(function* () {
          const agent = yield* AgentBackend
          return yield* agent.startTurn({
            ...input,
            cwd: dir,
            prompt: "plain",
          })
        }).pipe(Effect.provide(layer)),
      )
      expect(response.assistantText).toBe("headless")
      await writeFile(local, '{"remoteControlAtStartup":true}')
      await writeFile(config, "{}")
      expect(wantsRemoteControl(options)).toBeFalse()
      await writeFile(
        config,
        '{"remoteControlAtStartup":true,"disableAllHooks":true}',
      )
      expect(wantsRemoteControl(options)).toBeFalse()
    })
  })
  test("keeps API keys, older CLIs and third-party providers headless", async () => {
    expect(
      usesClaudeAccount(
        '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"bedrock"}',
      ),
    ).toBeFalse()
    for (const [auth, version] of [
      ["api_key", "2.1.354"],
      ["claude.ai", "2.1.334"],
    ]) {
      await withAgent(
        async ({ dir, layer }) => {
          const response = await Effect.runPromise(
            Effect.gen(function* () {
              const agent = yield* AgentBackend
              return yield* agent.startTurn({
                ...input,
                cwd: dir,
                prompt: "plain",
              })
            }).pipe(Effect.provide(layer)),
          )
          expect(response.assistantText).toBe("headless")
        },
        auth,
        version,
      )
    }
  })
})

test("loopback callbacks require a live launch token and a matching session ID", async () => {
  const hooks = new ClaudeHooks()
  const calls: unknown[] = []
  const sub = hooks.register("one", (body) => calls.push(body.session_id))
  try {
    const endpoint = JSON.parse(sub.settings).hooks.Stop[0].hooks[0].url
    expect(new URL(endpoint).hostname).toBe("127.0.0.1")
    const post = async (token: string, id: string) => {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ session_id: id, hook_event_name: "Stop" }),
      })
      await res.text()
      return res.status
    }
    const token = sub.environment.RFA_CLAUDE_HOOK_TOKEN
    expect(await post("fake", "one")).toBe(401)
    await post(token, "two")
    await post(token, "one")
    sub.unregister()
    expect(await post(token, "one")).toBe(401)
    expect(calls).toEqual(["one"])
  } finally {
    await hooks.dispose()
  }
  expect(() => hooks.endpoint()).toThrow("disposed")
  expect(() => hooks.register("two", () => {})).toThrow("disposed")
})
