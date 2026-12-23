/**
 * In-process fake GitHub for UI-history runs, loaded with `bun --preload`
 * into the Harness server. The Harness keeps its real GitHub client, permit,
 * deadline and refresh job; only the network answer is controlled, so a test
 * can hold a pull request count open or make GitHub unavailable.
 *
 * Requests for Repositories a test has not configured fail. Nothing reaches
 * the network, and there is no reply for a write.
 */

import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { CONTROL_FILES } from "./live-harness-control.ts"

export type FakeGitHubIssue = {
  readonly number: number
  readonly title: string
  readonly createdAt: string
  readonly blockedBy: readonly number[]
}

export type FakeGitHubRepository = {
  /** "hold" keeps the request open until this value changes. */
  readonly pullRequestCount: number | "hold" | "unavailable"
  readonly issues: readonly FakeGitHubIssue[]
}

/** Keyed by project path (`owner/name`). */
export type FakeGitHubState = Readonly<Record<string, FakeGitHubRepository>>

export type FakeGitHubLogEntry = {
  readonly event: "count-started" | "count-settled" | "unexpected"
  readonly projectPath?: string
  readonly url?: string
}

const POLL_MS = 25
const controlDir = process.env.E2E_CONTROL_DIR

const readState = (): FakeGitHubState => {
  if (controlDir === undefined) return {}
  try {
    const state: FakeGitHubState = JSON.parse(
      readFileSync(join(controlDir, CONTROL_FILES.fakeGitHub), "utf8"),
    )
    return state
  } catch {
    // Not configured, or read in the middle of a write.
    return {}
  }
}

const log = (entry: FakeGitHubLogEntry): void => {
  if (controlDir === undefined) return
  appendFileSync(
    join(controlDir, CONTROL_FILES.fakeGitHubLog),
    `${JSON.stringify(entry)}\n`,
  )
}

const unavailable = () => new Response("fake outage", { status: 503 })

const emptyPage = {
  nodes: [],
  totalCount: 0,
  pageInfo: { endCursor: null, hasNextPage: false },
}

const issueNode = (projectPath: string, issue: FakeGitHubIssue) => {
  const url = (number: number) =>
    `https://github.com/${projectPath}/issues/${number}`
  return {
    number: issue.number,
    title: issue.title,
    body: "",
    url: url(issue.number),
    createdAt: issue.createdAt,
    state: "OPEN",
    status: null,
    labels: { ...emptyPage, nodes: [{ name: "ready-for-agent" }] },
    author: null,
    parent: null,
    subIssuesSummary: { total: 0 },
    subIssues: emptyPage,
    blockedBy: {
      ...emptyPage,
      nodes: issue.blockedBy.map((number) => ({
        number,
        url: url(number),
        state: "OPEN",
      })),
    },
    closedByPullRequestsReferences: emptyPage,
  }
}

const answerCount = async (
  projectPath: string,
  signal: AbortSignal | null | undefined,
): Promise<Response> => {
  log({ event: "count-started", projectPath })
  try {
    for (;;) {
      signal?.throwIfAborted()
      const count = readState()[projectPath]?.pullRequestCount
      if (count === "unavailable") return unavailable()
      if (typeof count === "number") {
        return Response.json({
          data: {
            repository: {
              pullRequests: {
                ...emptyPage,
                nodes: Array.from({ length: count }, () => ({
                  isDraft: false,
                })),
              },
            },
          },
        })
      }
      await Bun.sleep(POLL_MS)
    }
  } finally {
    log({ event: "count-settled", projectPath })
  }
}

const answer = async (
  url: URL,
  init: RequestInit | undefined,
): Promise<Response> => {
  const body = typeof init?.body === "string" ? init.body : ""
  if (url.pathname === "/graphql" && !body.includes('"mutation')) {
    const request: { query?: string; variables?: Record<string, unknown> } =
      JSON.parse(body)
    // The generated client numbers its variables, so match on their values.
    const values = Object.values(request.variables ?? {})
    const [projectPath, repository] =
      Object.entries(readState()).find(([path]) =>
        path.split("/").every((part) => values.includes(part)),
      ) ?? []
    if (projectPath !== undefined && repository !== undefined) {
      if (request.query?.includes("pullRequests")) {
        return answerCount(projectPath, init?.signal)
      }
      if (request.query?.includes("issues")) {
        const ready = body.includes("ready-for-agent")
        return Response.json({
          data: {
            repository: {
              issues: {
                ...emptyPage,
                nodes: ready
                  ? repository.issues.map((issue) =>
                      issueNode(projectPath, issue),
                    )
                  : [],
              },
            },
          },
        })
      }
    }
  }
  log({ event: "unexpected", url: url.href })
  return unavailable()
}

const realFetch = globalThis.fetch
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    return url.hostname === "github.com" || url.hostname.endsWith(".github.com")
      ? answer(url, init)
      : realFetch(input, init)
  },
  { preconnect: realFetch.preconnect },
)
