import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Fiber } from "effect"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  type PullRequestEventSignal,
  listenToPullRequestEvents,
} from "../src/lib/pull-request-event-listener.js"

const URL = "https://github.com/acme/widgets/pull/7"

let directory: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "rfa-fake-gh-events-"))
  vi.stubEnv("PATH", `${directory}:/usr/bin:/bin`)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})

/** A stand-in for `gh event listen`, so no test needs the preview. */
const fakeGh = (script: string) => {
  const path = join(directory, "gh")
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

const listen = async () => {
  const signals: PullRequestEventSignal[] = []
  const result = await Effect.runPromise(
    listenToPullRequestEvents(URL, (signal) =>
      Effect.sync(() => {
        signals.push(signal)
      }),
    ).pipe(Effect.result, Effect.provide(BunServices.layer)),
  )
  return {
    signals,
    problem: result._tag === "Failure" ? result.failure.problem : null,
    error: JSON.stringify(result),
  }
}

it("listens on github.com with the login of the Harness", async () => {
  vi.stubEnv("GH_TOKEN", "operator-token")
  vi.stubEnv("GH_HOST", "github.example.com")
  fakeGh(`echo "$GH_HOST $GH_TOKEN $*" > "${directory}/call"; exit 8`)
  expect((await listen()).problem).toBeNull()
  const call = readFileSync(join(directory, "call"), "utf8")
  expect(call).toContain(
    `github.com operator-token event listen --follow --resource ${URL} --event `,
  )
  expect(call).toContain("check_suite.status.changed.v1")
})

// These are the messages of gh 2.108.0.
it("reports events, and each time the stream breaks, expires or attaches", async () => {
  fakeGh(`
say() { echo "$1" >&2; sleep 0.05; }
say "Listening for events."
say "Changes made before this point are not reported; read the current state now."
echo '{"type":"com.github.pull_request.head.changed.v1"}'; sleep 0.05
say "Event stream failed, reconnecting: no data received for 45s"
say "Could not attach the event stream, retrying: HTTP 502"
say "Listening for events."
say "Event stream closed, reconnecting."
say "Listening for events."
say "Event stream ended (server_shutdown), reconnecting."
say "Listening for events."
say "Subscription expired, creating it again."
say "Listening for events on a new subscription."
exit 8`)
  expect((await listen()).signals).toEqual([
    "attached",
    "event",
    "detached",
    "detached",
    "attached",
    "detached",
    "attached",
    "detached",
    "attached",
    "detached",
    "attached",
  ])
})

it.each([
  ['unknown command "event" for "gh"', "cli_unsupported"],
  ["unknown flag: --follow", "cli_unsupported"],
  [
    "event subscriptions are in preview and not enabled for this account: HTTP 403",
    "preview_disabled",
  ],
  [
    "request rejected, or the subscription limit may have been reached: HTTP 422",
    "subscription_limit",
  ],
  ["HTTP 401: Bad credentials", "authentication"],
  [
    "To get started with GitHub CLI, please run:  gh auth login",
    "authentication",
  ],
  ["subscription sub_1 was deleted", "stopped"],
])(
  "explains why it stopped, without repeating gh: %s",
  async (text, problem) => {
    fakeGh(`echo '${text} leaked-detail' >&2; exit 1`)
    const result = await listen()
    expect(result.problem).toBe(problem)
    expect(result.error).not.toContain("leaked-detail")
  },
)

it("reports a missing gh", async () => {
  vi.stubEnv("PATH", directory)
  expect((await listen()).problem).toBe("cli_unsupported")
})

it("stops gh when it is interrupted", async () => {
  fakeGh(`
trap 'touch "${directory}/stopped"; exit 0' TERM
echo "Listening for events." >&2
while :; do sleep 0.05; done`)
  await Effect.runPromise(
    Effect.gen(function* () {
      let attached = false
      const fiber = yield* listenToPullRequestEvents(URL, () =>
        Effect.sync(() => {
          attached = true
        }),
      ).pipe(Effect.forkChild)
      while (!attached) yield* Effect.sleep("10 millis")
      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.provide(BunServices.layer)),
  )
  expect(existsSync(join(directory, "stopped"))).toBe(true)
})
