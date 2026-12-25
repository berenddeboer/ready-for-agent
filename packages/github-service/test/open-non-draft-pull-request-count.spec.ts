import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test } from "vitest"
import {
  GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
  GITHUB_HELPER_PERMISSION_EXIT_CODE,
  GITHUB_HELPER_THROTTLED_EXIT_CODE,
  GITHUB_HELPER_TLS_TRUST_EXIT_CODE,
  parseGitHubHelperControl,
} from "../src/lib/github-helper-protocol.js"
import {
  countOpenNonDraftPullRequestsLite,
  runOpenNonDraftPullRequestCountCli,
} from "../src/lib/open-non-draft-pull-request-count.js"

const encode = (value: string) =>
  Buffer.from(value, "utf8").toString("base64url")

const binScript = fileURLToPath(
  new URL("../src/bin/count-open-non-draft-pull-requests.ts", import.meta.url),
)

const bunExecutable = () =>
  process.execPath.includes("bun") ? process.execPath : "bun"

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })

/** Decades before machine time, so a machine clock read changes the result. */
const virtualNow = Date.UTC(2000, 0, 1)

const countPage = (endCursor: string | null = null): Response =>
  jsonResponse({
    data: {
      repository: {
        pullRequests: {
          nodes: [{ isDraft: false }],
          pageInfo: { endCursor, hasNextPage: endCursor !== null },
        },
      },
    },
  })

/** One controlled time source for the clock, retry delay and abort timer. */
const virtualTiming = () => {
  let time = virtualNow
  let abortTimer: { readonly at: number; readonly abort: () => void } | null =
    null
  const budgets: number[] = []
  const advance = (ms: number) => {
    time += ms
    if (abortTimer !== null && time >= abortTimer.at) {
      const { abort } = abortTimer
      abortTimer = null
      abort()
    }
  }
  return {
    advance,
    /** Time allowed for each request, in the order they were sent. */
    budgets,
    timing: {
      now: () => time,
      sleepMs: async (ms: number) => advance(ms),
      scheduleAbort: (abort: () => void, ms: number) => {
        budgets.push(ms)
        const timer = { at: time + ms, abort }
        abortTimer = timer
        return () => {
          if (abortTimer === timer) abortTimer = null
        }
      },
    },
  }
}

describe("refresh deadline", () => {
  const input = {
    token: "test-token",
    owner: "acme",
    name: "widgets",
    refreshDeadlineMs: virtualNow + 10_000,
  }
  const badGateway = () => new Response("temporary", { status: 502 })

  test.each([
    { deadline: 10_000, budget: 10_000 },
    { deadline: 1, budget: 1 },
    { deadline: 60_000, budget: 30_000 },
  ])(
    "a request $deadline ms before the deadline gets $budget ms",
    async ({ deadline, budget }) => {
      const { budgets, timing } = virtualTiming()
      const result = await countOpenNonDraftPullRequestsLite({
        ...input,
        ...timing,
        refreshDeadlineMs: virtualNow + deadline,
        fetchImpl: async () => countPage(),
      })
      expect(result).toEqual({ _tag: "ok", count: 1 })
      expect(budgets).toEqual([budget])
    },
  )

  test.each([0, -1])(
    "no request is sent %i ms from the deadline",
    async (remaining) => {
      let calls = 0
      const result = await countOpenNonDraftPullRequestsLite({
        ...input,
        ...virtualTiming().timing,
        refreshDeadlineMs: virtualNow + remaining,
        fetchImpl: async () => {
          calls += 1
          return countPage()
        },
      })
      expect(result._tag).toBe("error")
      expect(calls).toBe(0)
    },
  )

  test("a retry runs with the 1 ms left after its delay", async () => {
    const { advance, budgets, timing } = virtualTiming()
    const result = await countOpenNonDraftPullRequestsLite({
      ...input,
      ...timing,
      fetchImpl: async () => {
        if (budgets.length > 1) return countPage()
        advance(9_499)
        return badGateway()
      },
    })
    expect(result).toEqual({ _tag: "ok", count: 1 })
    expect(budgets).toEqual([10_000, 1])
  })

  test("a retry does not run when its delay reaches the deadline", async () => {
    const { advance, budgets, timing } = virtualTiming()
    const result = await countOpenNonDraftPullRequestsLite({
      ...input,
      ...timing,
      sleepMs: async () => {
        throw new Error("must not wait for a retry that cannot run")
      },
      fetchImpl: async () => {
        advance(9_500)
        return badGateway()
      },
    })
    expect(result._tag).toBe("error")
    expect(budgets).toEqual([10_000])
  })

  test("a late wake-up from the retry delay sends no request", async () => {
    const { advance, budgets, timing } = virtualTiming()
    const result = await countOpenNonDraftPullRequestsLite({
      ...input,
      ...timing,
      sleepMs: async () => advance(10_000),
      fetchImpl: async () => badGateway(),
    })
    expect(result._tag).toBe("error")
    expect(budgets).toEqual([10_000])
  })

  test("pages share the budget and expiry stops the next page", async () => {
    const { advance, budgets, timing } = virtualTiming()
    const result = await countOpenNonDraftPullRequestsLite({
      ...input,
      ...timing,
      fetchImpl: async () => {
        advance(budgets.length === 1 ? 4_000 : 6_000)
        return countPage("next")
      },
    })
    expect(result._tag).toBe("error")
    expect(budgets).toEqual([10_000, 6_000])
  })

  test("the deadline aborts a pending request without a retry", async () => {
    const { advance, budgets, timing } = virtualTiming()
    const result = await countOpenNonDraftPullRequestsLite({
      ...input,
      ...timing,
      fetchImpl: async (_url, init) => {
        const { signal } = init ?? {}
        advance(9_999)
        expect(signal?.aborted).toBe(false)
        advance(1)
        expect(signal?.aborted).toBe(true)
        throw signal?.reason
      },
    })
    expect(result._tag).toBe("error")
    expect(budgets).toEqual([10_000])
  })
})

describe("countOpenNonDraftPullRequestsLite", () => {
  test("counts open non-draft PRs across pages and excludes drafts", async () => {
    const requests: unknown[] = []
    const pages = [
      {
        data: {
          repository: {
            pullRequests: {
              nodes: [
                { isDraft: false },
                { isDraft: true },
                { isDraft: false },
              ],
              pageInfo: { endCursor: "c1", hasNextPage: true },
            },
          },
        },
      },
      {
        data: {
          repository: {
            pullRequests: {
              nodes: [{ isDraft: false }, null],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      },
    ]

    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "widgets",
      fetchImpl: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)))
        return jsonResponse(pages.shift()!)
      },
    })

    expect(result).toEqual({ _tag: "ok", count: 3 })
    expect(requests).toEqual([
      {
        query: expect.stringContaining("pullRequests"),
        variables: { owner: "acme", name: "widgets", after: null },
      },
      {
        query: expect.stringContaining("states: [OPEN]"),
        variables: { owner: "acme", name: "widgets", after: "c1" },
      },
    ])
  })

  test("returns zero when GitHub has no open non-draft PRs", async () => {
    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "widgets",
      fetchImpl: async () =>
        jsonResponse({
          data: {
            repository: {
              pullRequests: {
                nodes: [{ isDraft: true }],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        }),
    })
    expect(result).toEqual({ _tag: "ok", count: 0 })
  })

  test("reports repository unavailable when GitHub returns a null repository", async () => {
    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "missing",
      fetchImpl: async () => jsonResponse({ data: { repository: null } }),
    })
    expect(result).toEqual({ _tag: "unavailable" })
  })

  test("retries GraphQL errors then fails without treating them as unavailable", async () => {
    let calls = 0
    const sleeps: number[] = []
    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "widgets",
      sleepMs: async (ms) => {
        sleeps.push(ms)
      },
      fetchImpl: async () => {
        calls += 1
        return jsonResponse({
          data: { repository: null },
          errors: [
            { message: "Something went wrong while executing your query." },
          ],
        })
      },
    })
    expect(result._tag).toBe("error")
    expect(calls).toBe(3)
    expect(sleeps).toEqual([500, 500])
    if (result._tag === "error") {
      expect(result.message).toBe(
        "Failed to count open pull requests for acme/widgets",
      )
    }
  })

  test("does not retry HTTP 401 and preserves status on the error path", async () => {
    let calls = 0
    const result = await countOpenNonDraftPullRequestsLite({
      token: "bad-token",
      owner: "acme",
      name: "widgets",
      fetchImpl: async () => {
        calls += 1
        return new Response("Bad credentials", {
          status: 401,
          statusText: "Unauthorized",
        })
      },
    })
    expect(calls).toBe(1)
    expect(result._tag).toBe("error")
    if (result._tag === "error") {
      expect(result.statusCode).toBe(401)
      expect(result.message).not.toContain("bad-token")
    }
  })

  test("does not retry TLS trust failures and returns tls-trust", async () => {
    let calls = 0
    const openssl = Object.assign(
      new Error("self-signed certificate in certificate chain"),
      { code: "SELF_SIGNED_CERT_IN_CHAIN" },
    )
    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "widgets",
      sleepMs: async () => {
        throw new Error("TLS trust failures must not sleep/retry")
      },
      fetchImpl: async () => {
        calls += 1
        throw new TypeError("fetch failed", { cause: openssl })
      },
    })
    expect(calls).toBe(1)
    expect(result).toEqual({
      _tag: "tls-trust",
      host: "api.github.com",
      code: "SELF_SIGNED_CERT_IN_CHAIN",
    })
  })

  test("returns an explicit throttle without retrying a 429 response", async () => {
    let calls = 0
    const sleeps: number[] = []
    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "widgets",
      now: () => virtualNow,
      sleepMs: async (ms) => {
        sleeps.push(ms)
      },
      fetchImpl: async () => {
        calls += 1
        return new Response("secondary rate limit", {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "Retry-After": "120" },
        })
      },
    })

    expect(calls).toBe(1)
    expect(sleeps).toEqual([])
    expect(result).toEqual({
      _tag: "throttled",
      retryAt: virtualNow + 120_000,
      usedFallback: false,
    })
  })

  test("retries transient failures then succeeds", async () => {
    let calls = 0
    const sleeps: number[] = []
    const result = await countOpenNonDraftPullRequestsLite({
      token: "test-token",
      owner: "acme",
      name: "widgets",
      sleepMs: async (ms) => {
        sleeps.push(ms)
      },
      fetchImpl: async () => {
        calls += 1
        if (calls < 3) {
          return new Response("temporary", {
            status: 502,
            statusText: "Bad Gateway",
          })
        }
        return jsonResponse({
          data: {
            repository: {
              pullRequests: {
                nodes: [{ isDraft: false }],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        })
      },
    })
    expect(result).toEqual({ _tag: "ok", count: 1 })
    expect(calls).toBe(3)
    expect(sleeps).toEqual([500, 500])
  })

  test("never includes the token in error messages", async () => {
    const secret = "ghp_super_secret_token_value"
    const result = await countOpenNonDraftPullRequestsLite({
      token: secret,
      owner: "acme",
      name: "widgets",
      sleepMs: async () => undefined,
      fetchImpl: async () => {
        throw new Error("network down")
      },
    })
    expect(result._tag).toBe("error")
    if (result._tag === "error") {
      expect(result.message).not.toContain(secret)
    }
  })
})

describe("runOpenNonDraftPullRequestCountCli", () => {
  test("writes the count on stdout with exit 0", async () => {
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "test-token" },
        fetchImpl: async () =>
          jsonResponse({
            data: {
              repository: {
                pullRequests: {
                  nodes: [{ isDraft: false }, { isDraft: false }],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }),
      },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("2")
    expect(parseGitHubHelperControl(result.stderr)).toEqual({
      version: 1,
      kind: "success",
      throttle: null,
    })
  })

  test("a helper approved after the refresh deadline never contacts GitHub", async () => {
    let calls = 0
    const result = await runOpenNonDraftPullRequestCountCli(
      [
        encode("github"),
        encode("github.com"),
        encode("acme/widgets"),
        encode("1"),
      ],
      {
        env: { GITHUB_TOKEN: "test-token" },
        fetchImpl: async () => {
          calls++
          return jsonResponse({ data: { repository: null } })
        },
      },
    )
    expect(calls).toBe(0)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
  })

  test("serializes a throttled count as the versioned non-secret control result", async () => {
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "test-token" },
        fetchImpl: async () =>
          new Response("secondary rate limit", {
            status: 429,
            statusText: "Too Many Requests",
            headers: { "Retry-After": "120" },
          }),
      },
    )

    expect(result.exitCode).toBe(GITHUB_HELPER_THROTTLED_EXIT_CODE)
    expect(result.stdout).toBe("")
    const control = parseGitHubHelperControl(result.stderr)
    expect(control?.kind).toBe("github-throttled")
    expect(result.stderr).not.toContain("test-token")
  })

  test("preserves final-quota evidence after a successful count", async () => {
    const resetAt = virtualNow / 1_000 + 3_600
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "test-token" },
        now: () => virtualNow,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: {
                repository: {
                  pullRequests: {
                    nodes: [],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              },
            }),
            {
              headers: {
                "Content-Type": "application/json",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": String(resetAt),
              },
            },
          ),
      },
    )

    expect(result.exitCode).toBe(0)
    expect(parseGitHubHelperControl(result.stderr)).toEqual({
      version: 1,
      kind: "success",
      throttle: { retryAt: resetAt * 1_000, usedFallback: false },
    })
  })

  test("exits 2 when the repository is unavailable", async () => {
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/missing")],
      {
        env: { GITHUB_TOKEN: "test-token" },
        fetchImpl: async () => jsonResponse({ data: { repository: null } }),
      },
    )
    expect(result.exitCode).toBe(2)
    expect(result.stdout).toBe("")
  })

  test("preserves HTTP 401 as the authentication exit code", async () => {
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "bad-token" },
        fetchImpl: async () =>
          new Response("Bad credentials", {
            status: 401,
            statusText: "Unauthorized",
          }),
      },
    )

    expect(result.exitCode).toBe(GITHUB_HELPER_AUTHENTICATION_EXIT_CODE)
  })

  test("preserves HTTP 403 as the permission exit code", async () => {
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "read-only-token" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              message: "Resource not accessible by personal access token",
            }),
            {
              status: 403,
              statusText: "Forbidden",
            },
          ),
      },
    )

    expect(result.exitCode).toBe(GITHUB_HELPER_PERMISSION_EXIT_CODE)
    expect(result.stderr).not.toContain(
      "Resource not accessible by personal access token",
    )
  })

  test("serializes TLS trust failures as versioned non-secret control", async () => {
    const openssl = Object.assign(
      new Error("self-signed certificate in certificate chain"),
      { code: "SELF_SIGNED_CERT_IN_CHAIN" },
    )
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "test-token" },
        fetchImpl: async () => {
          throw new TypeError("fetch failed", { cause: openssl })
        },
      },
    )

    expect(result.exitCode).toBe(GITHUB_HELPER_TLS_TRUST_EXIT_CODE)
    expect(result.stdout).toBe("")
    expect(parseGitHubHelperControl(result.stderr)).toEqual({
      version: 1,
      kind: "github-tls-trust",
      host: "api.github.com",
      code: "SELF_SIGNED_CERT_IN_CHAIN",
    })
    expect(result.stderr).not.toContain("test-token")
  })

  test("exits 1 without a token and does not call GitHub", async () => {
    let called = false
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com"), encode("acme/widgets")],
      {
        env: { GITHUB_TOKEN: "" },
        fetchImpl: async () => {
          called = true
          return jsonResponse({ data: { repository: null } })
        },
      },
    )
    expect(called).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("GITHUB_TOKEN")
  })

  test("exits 1 for a missing project path argument", async () => {
    const result = await runOpenNonDraftPullRequestCountCli(
      [encode("github"), encode("github.com")],
      { env: { GITHUB_TOKEN: "test-token" } },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe("Failed to count open pull requests\n")
  })
})

describe("count-open-non-draft-pull-requests child process", () => {
  const children: Array<ReturnType<typeof spawn>> = []

  afterEach(() => {
    for (const child of children) {
      child.kill("SIGTERM")
    }
    children.length = 0
  })

  test("source entrypoint flushes stdio synchronously then forces process exit", async () => {
    // Hang-on-keep-alive: only setting exitCode left fetch sockets open.
    // False-zero cache: async write + process.exit can drop digits; writeSync
    // drains before exit.
    const { readFileSync } = await import("node:fs")
    const source = readFileSync(binScript, "utf8")
    expect(source).toContain("writeSync(1, result.stdout)")
    expect(source).toContain("writeSync(2, result.stderr)")
    expect(source).toContain("process.exit(result.exitCode)")
    expect(source).not.toMatch(/process\.exitCode\s*=\s*result\.exitCode/)
  })

  test("fails safely without a token and never echoes a secret", async () => {
    const secret = "ghp_should_not_appear_in_stderr"
    const child = spawn(
      bunExecutable(),
      [
        "--conditions",
        "@ready-for-agent/source",
        binScript,
        encode("github"),
        encode("github.com"),
        encode("acme/widgets"),
      ],
      {
        env: {
          ...process.env,
          GITHUB_TOKEN: "",
          // Ensure an accidental ambient secret is not required for this test.
          READY_FOR_AGENT_TEST_SECRET: secret,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    children.push(child)

    const stderrChunks: Buffer[] = []
    const stdoutChunks: Buffer[] = []
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code))
    })

    expect(exitCode).toBe(1)
    expect(exitCode).not.toBe(2)
    const stderr = Buffer.concat(stderrChunks).toString("utf8")
    const stdout = Buffer.concat(stdoutChunks).toString("utf8")
    expect(stderr.length).toBeGreaterThan(0)
    expect(stderr).not.toContain(secret)
    expect(stderr).not.toMatch(/ghp_[A-Za-z0-9]+/)
    expect(stdout).toBe("")
  })
})
