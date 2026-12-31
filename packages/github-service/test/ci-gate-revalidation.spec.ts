import { createHash } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  type GitHubServiceShape,
  type GitHubThrottledError,
  makeGitHubServiceFromToken,
  makeWorkflowRunPageCache,
} from "../src/index.js"

const WORKFLOW = "161335"

type Run = {
  readonly id: number
  readonly conclusion: string | null
  readonly attempt?: number
}

const repositoryAt = (projectPath: string) => ({
  forge: "github",
  forgeHost: "github.com",
  projectPath,
})

const success: Run = { id: 700, conclusion: "success" }
const failure: Run = { id: 700, conclusion: "failure" }
const pending: Run = { id: 700, conclusion: null }

/** Answers the runs endpoint like GitHub: an ETag over the page, 304 on match. */
const fakeGitHub = (initial: readonly Run[]) => {
  const state = {
    branch: "main",
    runs: initial,
    validators: true,
    failedJobs: false,
    override: undefined as (() => Response) | undefined,
    notModifiedHeaders: {} as Record<string, string>,
  }
  const pages: Array<{ validator: string | null; status: number }> = []
  let decodedPages = 0
  let jobReads = 0

  const page = (sent: string | null): Response => {
    if (state.override !== undefined) return state.override()
    const body = JSON.stringify({
      workflow_runs: state.runs.map((run) => ({
        id: run.id,
        run_attempt: run.attempt ?? 1,
        head_branch: state.branch,
        head_sha: "sha",
        event: "push",
        status: run.conclusion === null ? "in_progress" : "completed",
        conclusion: run.conclusion,
        created_at: "2026-09-07T10:00:00Z",
      })),
    })
    const etag = `W/"${createHash("sha256").update(body).digest("hex")}"`
    if (state.validators && sent === etag) {
      return new Response(null, {
        status: 304,
        headers: { etag, ...state.notModifiedHeaders },
      })
    }
    const response = new Response(body, {
      headers: state.validators ? { etag } : {},
    })
    const json = response.json.bind(response)
    response.json = () => {
      decodedPages += 1
      return json()
    }
    return response
  }

  const fetch = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input))
    if (url.pathname.endsWith("/jobs")) {
      jobReads += 1
      return Response.json({
        jobs: state.failedJobs
          ? [{ name: "test", run_attempt: 1, conclusion: "failure" }]
          : [],
      })
    }
    if (url.pathname.endsWith("/runs")) {
      const validator = new Headers(init?.headers).get("if-none-match")
      const response = page(validator)
      pages.push({ validator, status: response.status })
      return response
    }
    return Response.json({ default_branch: state.branch })
  }

  return {
    state,
    pages,
    fetch,
    statuses: () => pages.map(({ status }) => status),
    decodedPages: () => decodedPages,
    jobReads: () => jobReads,
  }
}

const observe = async (
  service: GitHubServiceShape,
  projectPath = "acme/widgets",
  workflow = WORKFLOW,
) => {
  const result = await Effect.runPromise(
    service.observeCiGate(repositoryAt(projectPath), {
      definitionIdentities: [workflow],
      lastRunIdentities: {},
    }),
  )
  const definition = result.observations[0]
  if (definition?.kind !== "observed") throw new Error("expected observed")
  return definition.runs
}

const observeError = (service: GitHubServiceShape) =>
  Effect.runPromise(
    service
      .observeCiGate(repositoryAt("acme/widgets"), {
        definitionIdentities: [WORKFLOW],
        lastRunIdentities: {},
      })
      .pipe(Effect.flip),
  )

describe("GitHub CI Gate workflow run revalidation", () => {
  it("reuses a page on 304 without decoding, then replaces it on a changed 200", async () => {
    const github = fakeGitHub([success])
    const service = makeGitHubServiceFromToken("token", github.fetch)

    const first = await observe(service)
    const unchanged = await observe(service)
    expect(unchanged).toEqual(first)
    expect(github.statuses()).toEqual([200, 304])
    expect(github.decodedPages()).toBe(1)

    // Same run identity, different conclusion.
    github.state.runs = [failure]
    expect((await observe(service))[0]?.rawConclusion).toBe("failure")
    expect((await observe(service))[0]?.rawConclusion).toBe("failure")

    // A rerun keeps the run id and raises the attempt.
    github.state.runs = [{ ...pending, attempt: 2 }]
    expect((await observe(service))[0]?.runIdentity).toBe("700:2")
    expect(github.statuses()).toEqual([200, 304, 200, 304, 200])
  })

  it("finds a job that fails while its workflow page is unchanged", async () => {
    const github = fakeGitHub([pending])
    const service = makeGitHubServiceFromToken("token", github.fetch)

    expect((await observe(service))[0]?.earlyJobFailure).toBeUndefined()
    github.state.failedJobs = true
    expect((await observe(service))[0]?.earlyJobFailure).toBe(true)
    // The failure belongs to that observation, not to the retained page.
    github.state.failedJobs = false
    expect((await observe(service))[0]?.earlyJobFailure).toBeUndefined()

    expect(github.statuses()).toEqual([200, 304, 304])
    expect(github.jobReads()).toBe(3)
  })

  it("reads normally when GitHub sends no validator", async () => {
    const github = fakeGitHub([success])
    github.state.validators = false
    const service = makeGitHubServiceFromToken("token", github.fetch)
    await observe(service)
    await observe(service)
    expect(github.pages).toEqual([
      { validator: null, status: 200 },
      { validator: null, status: 200 },
    ])
  })

  it("forgets the old page when a changed page has no validator", async () => {
    const github = fakeGitHub([success])
    const service = makeGitHubServiceFromToken("token", github.fetch)
    await observe(service)
    github.state.runs = [failure]
    github.state.validators = false
    await observe(service)
    await observe(service)
    expect(github.pages.at(-1)?.validator).toBeNull()
  })

  it("never shares a page between credentials, repositories, workflows or branches", async () => {
    const github = fakeGitHub([success])
    const cache = makeWorkflowRunPageCache()
    // The harness builds a service per operation, all sharing one cache.
    const service = (token: string) =>
      makeGitHubServiceFromToken(
        token,
        github.fetch,
        undefined,
        undefined,
        undefined,
        cache,
      )

    await observe(service("one"))
    await observe(service("one"))
    expect(github.statuses()).toEqual([200, 304])

    await observe(service("two"))
    await observe(service("one"), "acme/gadgets")
    await observe(service("one"), "acme/widgets", "42")
    github.state.branch = "trunk"
    expect((await observe(service("one")))[0]?.headRef).toBe("trunk")
    expect(github.pages.slice(2)).toEqual(
      Array.from({ length: 4 }, () => ({ validator: null, status: 200 })),
    )
  })

  it("evicts the least recently used page and then reads normally", async () => {
    const github = fakeGitHub([success])
    const service = makeGitHubServiceFromToken(
      "token",
      github.fetch,
      undefined,
      undefined,
      undefined,
      makeWorkflowRunPageCache(2),
    )
    await observe(service, "acme/widgets", "1")
    await observe(service, "acme/widgets", "2")
    await observe(service, "acme/widgets", "1")
    await observe(service, "acme/widgets", "3")
    await observe(service, "acme/widgets", "1")
    await observe(service, "acme/widgets", "2")
    expect(github.statuses()).toEqual([200, 200, 304, 200, 304, 200])
  })

  it("reports failures instead of the retained page", async () => {
    const github = fakeGitHub([success])
    const service = makeGitHubServiceFromToken("token", github.fetch)
    await observe(service)

    github.state.override = () => new Response("boom", { status: 500 })
    expect(await observeError(service)).toMatchObject({
      _tag: "GitHubRequestError",
      statusCode: 500,
    })
    github.state.override = () => new Response("forbidden", { status: 403 })
    expect(await observeError(service)).toMatchObject({
      _tag: "GitHubRequestError",
      statusCode: 403,
    })
    github.state.override = () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "60" },
      })
    expect((await observeError(service))._tag).toBe("GitHubThrottledError")
    github.state.override = () => {
      throw new TypeError("network down")
    }
    expect((await observeError(service))._tag).toBe("GitHubRequestError")

    github.state.override = () => new Response("gone", { status: 404 })
    const missing = await Effect.runPromise(
      service.observeCiGate(repositoryAt("acme/widgets"), {
        definitionIdentities: [WORKFLOW],
        lastRunIdentities: {},
      }),
    )
    expect(missing.observations[0]).toMatchObject({
      kind: "unavailable",
      reason: "not_found",
    })

    github.state.override = undefined
    github.state.runs = [failure]
    expect((await observe(service))[0]?.rawConclusion).toBe("failure")
  })

  it("rejects a 304 it never asked for", async () => {
    const github = fakeGitHub([success])
    github.state.override = () => new Response(null, { status: 304 })
    const service = makeGitHubServiceFromToken("token", github.fetch)
    expect(await observeError(service)).toMatchObject({
      _tag: "GitHubRequestError",
      statusCode: 304,
    })
  })

  it("still reports an exhausted quota carried by a 304", async () => {
    const github = fakeGitHub([success])
    const now = Date.UTC(2000, 0, 1)
    const throttles: GitHubThrottledError[] = []
    const service = makeGitHubServiceFromToken(
      "token",
      github.fetch,
      undefined,
      (throttle) => throttles.push(throttle),
      () => now,
    )
    await observe(service)
    github.state.notModifiedHeaders = {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(now / 1_000 + 90),
    }
    await observe(service)
    expect(throttles.map(({ retryAt }) => retryAt)).toEqual([now + 90_000])
  })
})
