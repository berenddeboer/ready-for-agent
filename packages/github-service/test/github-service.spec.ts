import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Result } from "effect"
import { TestClock } from "effect/testing"
import {
  type SpecFollowUpPublication,
  specFollowUpMarker,
} from "@ready-for-agent/forge-contract"
import {
  GitHubRepositoryUnavailableError,
  GitHubRequestError,
  GitHubService,
  GitHubThrottledError,
  GitHubTlsTrustError,
  INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE,
  type ReadyLabeledIssue,
  buildReasonDetail,
  extractCauseChain,
  extractErrorCode,
  extractHttpStatus,
  formatUserFacingError,
  isDeterministicForgeAuthFailure,
  isDeterministicForgeAuthHttpStatus,
  isGitHubAuthenticationError,
  isGitHubClientRejection,
  isGitHubPermissionError,
  isGitHubRequestError,
  logErrorAnnotations,
  makeGitHubServiceFromToken,
  makeGitHubServiceTest,
  parseReasonDetail,
  sanitizeUserFacingText,
  serializeReasonDetail,
  stripAnsi,
} from "../src/index.js"
import { GenqlError } from "../src/internal/generated/runtime/error.js"
import {
  type GitHubGraphqlClient,
  makeGitHubService,
} from "../src/lib/github-service-live.js"

/** Decades before machine time, so a machine clock read changes the result. */
const virtualNow = Date.UTC(2000, 0, 1)

const repository = {
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/widgets",
}
const apiRepository = { owner: "acme", name: "widgets" }

const graphqlQueryText = (init?: RequestInit): string => {
  if (typeof init?.body !== "string") {
    return ""
  }
  try {
    const parsed: unknown = JSON.parse(init.body)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "query" in parsed &&
      typeof parsed.query === "string"
    ) {
      return parsed.query
    }
  } catch {
    return ""
  }
  return ""
}

const jsonGraphqlResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  })

it("reuses a partially written GitHub follow-up without adopting a copied marker", async () => {
  const url = "https://github.com/acme/widgets/issues/8"
  const regionalUrl = "https://github.com/acme/widgets/issues/9"
  const payload: SpecFollowUpPublication = {
    parentId: "7",
    parentUrl: "https://github.com/acme/widgets/issues/7",
    workItemId: "wi-test",
    findings: "Deployed MCP was unmet: HTTP 404",
    children: [
      {
        requirementId: "deployed-mcp",
        gapId: "public-route",
        title: "Deliver the deployed MCP endpoint",
        body: "Approved requirement: deployed initialize. Observed: HTTP 404. Acceptance: initialize succeeds.",
        label: "ready-for-human",
      },
      {
        requirementId: "deployed-mcp",
        gapId: "regional-route",
        title: "Deliver the regional MCP endpoint",
        body: "Observed: regional MCP returns HTTP 404.",
        label: "ready-for-agent",
      },
    ],
  }
  const parent = { id: "parent", state: "OPEN", url: payload.parentUrl }
  const comments: Array<{ id: string; body: string }> = []
  const child: {
    id: string
    number: number
    url: string
    body: string
    author: { login: string }
    parent: { id: string } | null
    labels: { nodes: Array<{ id: string }>; pageInfo: { hasNextPage: boolean } }
  } = {
    id: "child",
    number: 8,
    url,
    body: "",
    author: { login: "octocat" },
    parent: null,
    labels: { nodes: [], pageInfo: { hasNextPage: false } },
  }
  const page = (
    nodes: readonly unknown[],
    endCursor: string | null = null,
    totalCount = nodes.length,
  ) => ({
    nodes,
    totalCount,
    pageInfo: { hasNextPage: endCursor !== null, endCursor },
  })
  let creates = 0
  let humanLabelAvailable = false
  let loseCommentUpdate = true
  const regional = { ...child, id: "regional", number: 9, url: regionalUrl }
  const service = makeGitHubServiceFromToken("token", async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body))
    const arg = (key: string) =>
      variables[query.match(new RegExp(`\\b${key}:\\$(v\\d+)`))?.[1]]
    const data = (result: unknown) => jsonGraphqlResponse({ data: result })
    const repo = (result: unknown) => data({ repository: result })
    if (query.includes("createIssue(")) {
      creates += 1
      const isRegional = arg("input").title === payload.children[1].title
      expect(arg("input")).toMatchObject({
        repositoryId: "repo",
        parentIssueId: parent.id,
        labelIds: [isRegional ? "agent-label" : "human-label"],
        title: payload.children[isRegional ? 1 : 0].title,
      })
      if (isRegional) {
        regional.body = arg("input").body
        regional.parent = { id: parent.id }
        regional.labels = {
          nodes: [{ id: "agent-label" }],
          pageInfo: { hasNextPage: false },
        }
        return data({ createIssue: { issue: regional } })
      }
      child.body = arg("input").body
      throw new Error(
        "Lost response after creating the issue without its parent or label",
      )
    }
    if (query.includes("addSubIssue(")) {
      expect(arg("input")).toEqual({ issueId: parent.id, subIssueId: child.id })
      child.parent = { id: parent.id }
      return data({ addSubIssue: { subIssue: child } })
    }
    if (query.includes("addLabelsToLabelable(")) {
      expect(child.parent?.id).toBe(parent.id)
      expect(arg("input")).toEqual({
        labelableId: child.id,
        labelIds: ["human-label"],
      })
      child.labels.nodes = [{ id: "human-label" }]
      return data({
        addLabelsToLabelable: {
          labelable: { __typename: "Issue", labels: child.labels },
        },
      })
    }
    if (query.includes("addComment(")) {
      const { subjectId, body } = arg("input")
      expect(subjectId).toBe(parent.id)
      comments.push({ id: "comment", body })
      return data({ addComment: { commentEdge: { node: { id: "comment" } } } })
    }
    if (query.includes("updateIssueComment(")) {
      const { id, body } = arg("input")
      expect(id).toBe(comments[0]?.id)
      const updated = { id, body }
      comments[0] = updated
      if (loseCommentUpdate) {
        loseCommentUpdate = false
        throw new Error("Lost response after updating findings")
      }
      return data({ updateIssueComment: { issueComment: updated } })
    }
    if (query.includes("comments("))
      return repo({ issue: { comments: page(comments) } })
    if (query.includes("issues(")) {
      expect(arg("filterBy")).toEqual({ createdBy: "OctoCat" })
      // Even if the server returns another author's issue, its copied marker
      // must not be adopted. The real follow-up is only on the second page.
      const other = {
        id: "other",
        number: 6,
        body: specFollowUpMarker(
          payload.parentId,
          "deployed-mcp",
          "public-route",
        ),
        author: { login: "another-user" },
      }
      const owned = [child, regional].filter(({ body }) => body !== "")
      return repo({
        issues:
          arg("after") === "next"
            ? page(owned, null, owned.length + 1)
            : page(
                [other],
                owned.length === 0 ? null : "next",
                owned.length + 1,
              ),
      })
    }
    if (query.includes("label(")) {
      const label = variables[query.match(/\blabel\(name:\$(v\d+)\)/u)?.[1]]
      if (label === "ready-for-human")
        return repo({
          label: humanLabelAvailable ? { id: "human-label" } : null,
        })
      expect(label).toBe("ready-for-agent")
      return repo({ label: { id: "agent-label" } })
    }
    if (arg("number") === 8) return repo({ issue: child })
    if (arg("number") === 9) return repo({ issue: regional })
    if (arg("number") === 7)
      return data({
        viewer: { login: "OctoCat" },
        repository: { id: "repo", issue: parent },
      })
    throw new Error(`Unexpected GitHub query: ${query}`)
  })
  const publish = () =>
    Effect.runPromise(service.publishSpecFollowUps(repository, payload))
  await expect(publish()).rejects.toThrow(
    "Missing GitHub Issue label ready-for-human",
  )
  expect(creates).toBe(1)
  expect(regional.parent?.id).toBe(parent.id)
  expect(comments[0]?.body).toContain(regionalUrl)
  expect(comments[0]?.body).toContain("Follow-ups not yet published")
  humanLabelAvailable = true
  await expect(publish()).rejects.toThrow("Creating a GitHub follow-up")
  await expect(publish()).rejects.toThrow("Updating findings")
  await expect(publish()).resolves.toEqual([
    {
      requirementId: "deployed-mcp",
      gapId: "public-route",
      nativeId: child.id,
      url,
    },
    {
      requirementId: "deployed-mcp",
      gapId: "regional-route",
      nativeId: regional.id,
      url: regionalUrl,
    },
  ])
  expect(creates).toBe(2)
  expect(child.parent?.id).toBe(parent.id)
  expect(child.labels.nodes).toEqual([{ id: "human-label" }])
  expect(child.body).toContain("Acceptance: initialize succeeds.")
  expect(comments.map(({ body }) => body)).toEqual([
    expect.stringContaining(url),
  ])
  expect(comments[0]?.body).toContain("HTTP 404")
  expect(comments[0]?.body).toContain(regionalUrl)
  expect(comments[0]?.body).not.toContain("Follow-ups not yet published")
  await Effect.runPromise(
    service.publishSpecFollowUps(repository, {
      ...payload,
      findings: "Follow-up drafts corrected",
    }),
  )
  expect(comments.map(({ body }) => body)).toEqual([
    expect.stringContaining("Follow-up drafts corrected"),
  ])
  expect(parent.state).toBe("OPEN")
})

const issue = (
  number: number,
  state: "OPEN" | "CLOSED" = "OPEN",
): ReadyLabeledIssue => ({
  number,
  nativeId: String(number),
  displayId: String(number),
  title: `Issue ${number}`,
  body: `Body ${number}`,
  url: `https://github.com/acme/widgets/issues/${number}`,
  createdAt: new Date(`2026-07-${String(number).padStart(2, "0")}T12:00:00Z`),
  state,
  author: null,
  parent: null,
  parentPosition: null,
  hasChildren: false,
  hierarchySupported: true,
  blockedBy: [],
  closingPullRequests: [],
})

describe("GitHub Spec observation", () => {
  const spec = (number: number, state = "OPEN", labels = ["spec"]) => ({
    id: `spec-${number}`,
    number,
    state,
    url: issue(number).url,
    labels,
  })
  const child = (id: string, state = "CLOSED", total = 0) => ({
    id,
    state,
    closedAt: state === "CLOSED" ? "2026-11-24T00:00:00Z" : null,
    timelineItems: { nodes: [] },
    subIssuesSummary: { total },
  })
  const page = (
    nodes: readonly unknown[],
    totalCount = nodes.length,
    endCursor: string | null = null,
  ) => ({
    nodes,
    totalCount,
    pageInfo: { endCursor, hasNextPage: endCursor !== null },
  })
  const branch = (
    id: string,
    state: string,
    subIssues: ReturnType<typeof page>,
    total = subIssues.totalCount,
  ) => ({
    ...child(id, state, total),
    subIssues,
  })
  const mockGitHub = (
    list: (
      query: string,
      args: Record<string, unknown>,
    ) => ReturnType<typeof page>,
    read: (id: string, after: string | null) => Response,
  ) =>
    makeGitHubServiceFromToken("token", async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body))
      const argument = (name: string) =>
        variables[query.match(new RegExp(`\\b${name}:\\$(v\\d+)`))?.[1]]
      if (query.includes("repository(")) {
        return jsonGraphqlResponse({
          data: {
            repository: {
              issues: list(query, {
                labels: argument("labels"),
                states: argument("states"),
                after: argument("after"),
              }),
            },
          },
        })
      }
      expect(query).toContain("on Issue")
      expect(query).toContain("subIssues(")
      return read(argument("id"), argument("after"))
    })
  const node = (value: unknown) =>
    jsonGraphqlResponse({ data: { node: value } })

  it.effect(
    "observes only open marked parents, including first-scan completion and explicit reopening",
    () =>
      Effect.gen(function* () {
        const parents = [
          spec(1),
          spec(2),
          spec(3),
          spec(4, "OPEN", []),
          spec(5, "CLOSED"),
        ]
        const service = mockGitHub(
          (_query, args) => {
            expect(args.labels).toEqual(["spec"])
            expect(args.states).toEqual(["OPEN"])
            const visible = parents.filter(
              ({ state, labels }) =>
                state === "OPEN" && labels.includes("spec"),
            )
            return args.after === null
              ? page(visible.slice(0, 1), visible.length, "more-specs")
              : page(visible.slice(1), visible.length)
          },
          (id) => {
            switch (id) {
              case "spec-1":
                return node(branch(id, "OPEN", page([])))
              case "spec-2":
                return node(
                  branch(id, "OPEN", page([child("open-ticket", "OPEN")])),
                )
              case "spec-3":
                return node({
                  ...branch(
                    id,
                    "OPEN",
                    page([
                      { ...child("abandoned"), stateReason: "NOT_PLANNED" },
                    ]),
                  ),
                  subIssuesSummary: { total: 1, completed: 0 },
                })
              case "spec-5":
                return node(branch(id, "OPEN", page([child("closed-ticket")])))
              default:
                throw new Error(`Unexpected hierarchy read for ${id}`)
            }
          },
        )
        const observe = () =>
          service
            .observeSpecs(repository)
            .pipe(
              Effect.map((observations) =>
                observations.map(({ nativeId, readiness }) => [
                  nativeId,
                  readiness,
                ]),
              ),
            )
        expect(yield* observe()).toEqual([
          ["1", "waiting"],
          ["2", "waiting"],
          ["3", "all-descendants-closed"],
        ])
        expect((yield* service.observeSpecs(repository))[2]).toMatchObject({
          descendants: [
            { nativeId: "abandoned", closureReason: "NOT_PLANNED" },
          ],
        })
        parents[4] = spec(5)
        expect(yield* observe()).toContainEqual(["5", "all-descendants-closed"])
      }),
  )

  it.effect(
    "reads later pages beneath a closed intermediate and observes a descendant reopening",
    () =>
      Effect.gen(function* () {
        let grandchildState = "OPEN"
        const service = mockGitHub(
          () => page([spec(1)]),
          (id, after) => {
            if (id === "spec-1") {
              return node(
                branch(
                  id,
                  "OPEN",
                  page([child("other-repo/intermediate", "CLOSED", 2)]),
                ),
              )
            }
            expect(id).toBe("other-repo/intermediate")
            if (after === null) {
              return node(
                branch(
                  id,
                  "CLOSED",
                  page([child("closed-grandchild")], 2, "next"),
                ),
              )
            }
            expect(after).toBe("next")
            return node(
              branch(
                id,
                "CLOSED",
                page(
                  [
                    {
                      ...child("human-grandchild", grandchildState),
                      author: { login: "human" },
                      labels: { nodes: [] },
                    },
                  ],
                  2,
                ),
              ),
            )
          },
        )
        const observe = () =>
          service
            .observeSpecs(repository)
            .pipe(Effect.map((observations) => observations[0]?.readiness))
        expect(yield* observe()).toBe("waiting")
        grandchildState = "CLOSED"
        expect(yield* observe()).toBe("all-descendants-closed")
        grandchildState = "OPEN"
        expect(yield* observe()).toBe("waiting")
      }),
  )

  const incompleteContinuations = [
    ["missing node", () => node(null)],
    ["inaccessible subtree", () => new Response(null, { status: 403 })],
    [
      "missing child",
      () => node(branch("intermediate", "CLOSED", page([], 3))),
    ],
    [
      "count masked by access",
      () => node(branch("intermediate", "CLOSED", page([child("two")], 2), 3)),
    ],
    [
      "repeated cursor",
      () =>
        node(branch("intermediate", "CLOSED", page([child("two")], 3, "next"))),
    ],
    [
      "missing cursor",
      () =>
        node(
          branch("intermediate", "CLOSED", {
            ...page([child("two")], 3),
            pageInfo: { endCursor: null, hasNextPage: true },
          }),
        ),
    ],
    [
      "null child",
      () =>
        node(branch("intermediate", "CLOSED", page([child("two"), null], 3))),
    ],
    [
      "partial GraphQL data",
      () =>
        jsonGraphqlResponse({
          data: {
            node: branch(
              "intermediate",
              "CLOSED",
              page([child("two"), child("three")], 3),
            ),
          },
          errors: [
            { message: "Resource not accessible", path: ["node", "subIssues"] },
          ],
        }),
    ],
  ] as const

  for (const [reason, unreadable] of incompleteContinuations) {
    it.effect(`withholds readiness for ${reason} on a later page`, () =>
      Effect.gen(function* () {
        const service = mockGitHub(
          () => page([spec(1), spec(2)]),
          (id, after) => {
            if (id === "spec-1") {
              return node(
                branch(id, "OPEN", page([child("intermediate", "CLOSED", 3)])),
              )
            }
            if (id === "spec-2") {
              return node(
                branch(id, "OPEN", page([child("unrelated-closed-ticket")])),
              )
            }
            return after === null
              ? node(branch(id, "CLOSED", page([child("one")], 3, "next")))
              : unreadable()
          },
        )
        const observations = yield* service.observeSpecs(repository)
        expect(observations.map(({ readiness }) => readiness)).toEqual([
          "hierarchy-unavailable",
          "all-descendants-closed",
        ])
      }),
    )
  }

  it.effect(
    "does not report readiness from an incomplete list of marked parents",
    () =>
      Effect.gen(function* () {
        const service = mockGitHub(
          (_query, args) =>
            args.after === null ? page([spec(1)], 2, "next") : page([], 2),
          () => {
            throw new Error(
              "Expected the Spec list to fail before any hierarchy reads",
            )
          },
        )
        expect(
          yield* Effect.flip(service.observeSpecs(repository)),
        ).toBeInstanceOf(GitHubRequestError)
      }),
  )
})

describe("GitHubService live implementation", () => {
  it.effect("normalizes primary reset headers into GitHub Throttled", () =>
    Effect.gen(function* () {
      let requests = 0
      yield* TestClock.setTime(virtualNow)
      const resetSeconds = virtualNow / 1_000 + 120
      const service = makeGitHubServiceFromToken("token", async () => {
        requests += 1
        return new Response("API rate limit exceeded", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetSeconds),
          },
        })
      })

      const error = yield* service.listReadyIssues(repository).pipe(Effect.flip)

      expect(error).toBeInstanceOf(GitHubThrottledError)
      expect(error.retryAt).toBe(resetSeconds * 1_000)
      expect(error.usedFallback).toBe(false)
      expect(requests).toBe(1)
    }),
  )

  it.effect(
    "uses a safe deadline for a recognized primary limit without reset headers",
    () =>
      Effect.gen(function* () {
        const service = makeGitHubServiceFromToken(
          "token",
          async () => new Response("API rate limit exceeded", { status: 403 }),
        )

        yield* TestClock.setTime(virtualNow)
        const error = yield* service
          .listReadyIssues(repository)
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubThrottledError)
        expect(error.retryAt).toBe(virtualNow + 60_000)
        expect(error.usedFallback).toBe(false)
      }),
  )

  it.effect(
    "keeps permission 403 responses as one non-retryable request error",
    () =>
      Effect.gen(function* () {
        let requests = 0
        const service = makeGitHubServiceFromToken("token", async () => {
          requests += 1
          return new Response("Resource not accessible by integration", {
            status: 403,
          })
        })

        const error = yield* service
          .listReadyIssues(repository)
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(error.retryable).toBe(false)
        expect(requests).toBe(1)
      }),
  )

  it.effect.each([
    [
      "missing single sign-on",
      new GenqlError(
        [
          {
            message:
              "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.",
          },
        ],
        null,
      ),
      "gh auth refresh --hostname github.com",
    ],
    [
      "a missing scope",
      new GenqlError(
        [
          {
            message:
              "Your token has not been granted the required scopes to execute this query.",
          },
        ],
        null,
      ),
      "--scopes repo,workflow,read:org",
    ],
    [
      "insufficient access",
      new GenqlError(
        [{ message: "Resource not accessible by personal access token" }],
        null,
      ),
      "Sign in with an account or token that has it.",
    ],
  ] as const)("tells the operator how to fix %s", ([, cause, remedy]) =>
    Effect.gen(function* () {
      const service = makeGitHubService({ query: () => Promise.reject(cause) })
      const error = yield* service
        .getOpenPullRequestNumber(repository, "rfa/issue-185")
        .pipe(Effect.flip)
      expect(error).toBeInstanceOf(GitHubRequestError)
      expect(error.message).toContain(remedy)
    }),
  )

  it.effect("tells the operator to sign in again after a 401", () =>
    Effect.gen(function* () {
      const service = makeGitHubServiceFromToken(
        "expired-token",
        async () => new Response("Bad credentials", { status: 401 }),
      )
      const error = yield* service
        .getOpenPullRequestNumber(repository, "rfa/issue-185")
        .pipe(Effect.flip)
      expect(error.message).toContain("gh auth login --hostname github.com")
      expect(error.message).not.toContain("expired-token")
    }),
  )

  it.effect("honors Retry-After and reports zero remaining after success", () =>
    Effect.gen(function* () {
      let reported: GitHubThrottledError | undefined
      yield* TestClock.setTime(virtualNow)
      const resetSeconds = virtualNow / 1_000 + 120
      const throttled = makeGitHubServiceFromToken(
        "token",
        async () =>
          new Response("secondary rate limit", {
            status: 429,
            headers: { "retry-after": "120" },
          }),
      )
      const throttle = yield* throttled
        .listReadyIssues(repository)
        .pipe(Effect.flip)
      expect(throttle.retryAt).toBe(virtualNow + 120_000)
      expect(throttle.usedFallback).toBe(false)

      const successful = makeGitHubServiceFromToken(
        "token",
        async () =>
          new Response(
            JSON.stringify({ data: { viewer: { login: "octocat" } } }),
            {
              headers: {
                "content-type": "application/json",
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String(resetSeconds),
              },
            },
          ),
        undefined,
        (error) => {
          reported = error
        },
        () => virtualNow,
      )
      expect(yield* successful.getAuthenticatedUserLogin(repository)).toBe(
        "octocat",
      )
      expect(reported?.retryAt).toBe(resetSeconds * 1_000)
    }),
  )

  it.effect(
    "normalizes a recognized GraphQL secondary-limit error without retry",
    () =>
      Effect.gen(function* () {
        let requests = 0
        const service = makeGitHubService({
          query: () => {
            requests += 1
            return Promise.reject(
              new GenqlError(
                [{ message: "You have exceeded a secondary rate limit." }],
                null,
              ),
            )
          },
        })

        const error = yield* service
          .getOpenPullRequestNumber(repository, "rfa/issue-876")
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubThrottledError)
        expect(error.usedFallback).toBe(true)
        expect(requests).toBe(1)
      }),
  )

  it.effect("preserves an HTTP authentication status", () =>
    Effect.gen(function* () {
      let requests = 0
      const service = makeGitHubServiceFromToken("expired-token", async () => {
        requests += 1
        return new Response("Bad credentials", {
          status: 401,
          statusText: "Unauthorized",
        })
      })

      const error = yield* service.listReadyIssues(repository).pipe(Effect.flip)

      expect(error).toBeInstanceOf(GitHubRequestError)
      expect((error as GitHubRequestError).statusCode).toBe(401)
      expect(requests).toBe(1)
    }),
  )

  it("surfaces HTTP 401 on merge in the flattened failure message", async () => {
    const secret = "ghp_this_must_never_appear_in_user_facing_text"
    const service = makeGitHubServiceFromToken(
      "expired-token",
      async (_input, init) => {
        const query = graphqlQueryText(init)
        if (query.includes("mergePullRequest")) {
          return new Response(`Bad credentials ${secret}`, {
            status: 401,
            statusText: "Unauthorized",
          })
        }
        return jsonGraphqlResponse({
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  {
                    id: "PR_kwDOOpen",
                    state: "OPEN",
                    merged: false,
                    headRefOid: "abc123",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: { state: "SUCCESS" },
                  },
                ],
              },
            },
          },
        })
      },
    )

    const error = await Effect.runPromise(
      service.mergePullRequest(repository, "branch").pipe(Effect.flip),
    )

    expect(error).toBeInstanceOf(GitHubRequestError)
    expect((error as GitHubRequestError).statusCode).toBe(401)
    const flattened = formatUserFacingError(error)
    expect(flattened).toContain("Failed to merge pull request")
    expect(flattened).toContain("HTTP 401")
    expect(flattened).not.toContain(secret)
    const detail = buildReasonDetail(error)
    expect(detail).not.toBeNull()
    expect(detail?.causeChain.length).toBeGreaterThan(1)
    expect(
      detail?.causeChain.some((link) =>
        link.message?.includes("Failed to merge pull request"),
      ),
    ).toBe(true)
    expect(
      detail?.causeChain.some((link) => link.message?.includes("Unauthorized")),
    ).toBe(true)
    expect(JSON.stringify(detail)).not.toContain(secret)
  })

  it.effect(
    "classifies GraphQL repository NOT_FOUND as unavailable and names the token identity",
    () =>
      Effect.gen(function* () {
        let repositoryQueries = 0
        const service = makeGitHubServiceFromToken(
          "token",
          async (_input, init) => {
            const query = graphqlQueryText(init)
            if (query.includes("viewer")) {
              return jsonGraphqlResponse({
                data: { viewer: { login: "octocat" } },
              })
            }
            repositoryQueries += 1
            return jsonGraphqlResponse({
              data: { repository: null },
              errors: [
                {
                  type: "NOT_FOUND",
                  path: ["repository"],
                  message:
                    "Could not resolve to a Repository with the name 'acme/widgets'.",
                },
              ],
            })
          },
        )

        const error = yield* service
          .getPullRequestCheckStatus(repository, "rfa/acme-widgets/8/wi-1")
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubRepositoryUnavailableError)
        expect(error).not.toBeInstanceOf(GitHubRequestError)
        expect(formatUserFacingError(error)).toBe(
          "acme/widgets is not visible to GitHub user octocat — it may not exist, or that account may not have access",
        )
        expect(
          error instanceof GitHubRepositoryUnavailableError
            ? error.authenticatedLogin
            : undefined,
        ).toBe("octocat")
        expect(repositoryQueries).toBe(1)
      }),
  )

  it.effect(
    "propagates a throttle from the identity lookup after repository NOT_FOUND",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(virtualNow)
        const resetSeconds = virtualNow / 1_000 + 120
        const service = makeGitHubServiceFromToken(
          "token",
          async (_input, init) => {
            const query = graphqlQueryText(init)
            if (query.includes("viewer")) {
              return new Response("API rate limit exceeded", {
                status: 403,
                headers: {
                  "x-ratelimit-remaining": "0",
                  "x-ratelimit-reset": String(resetSeconds),
                },
              })
            }
            return jsonGraphqlResponse({
              data: { repository: null },
              errors: [
                {
                  type: "NOT_FOUND",
                  path: ["repository"],
                  message:
                    "Could not resolve to a Repository with the name 'acme/widgets'.",
                },
              ],
            })
          },
        )

        const error = yield* service
          .getPullRequestCheckStatus(repository, "rfa/acme-widgets/8/wi-1")
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubThrottledError)
        expect(error.retryAt).toBe(resetSeconds * 1_000)
      }),
  )

  it.effect(
    "keeps GraphQL NOT_FOUND on a nested field as a non-retryable request error",
    () =>
      Effect.gen(function* () {
        let requests = 0
        const service = makeGitHubService({
          query: () => {
            requests += 1
            return Promise.reject(
              new GenqlError(
                [
                  {
                    type: "NOT_FOUND",
                    path: ["repository", "issue"],
                    message:
                      "Could not resolve to an Issue with the number of 99.",
                  },
                ],
                { repository: { issue: null } },
              ),
            )
          },
        })

        const error = yield* service
          .ensureIssueCompletedWithSummary(
            repository,
            99,
            "wi-01HXSQK2KG72RRYVWEQH4S83FK",
            "## Summary",
          )
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect((error as GitHubRequestError).retryable).toBe(false)
        expect(requests).toBe(1)
      }),
  )

  it("retries HTTP 5xx as a retryable request error", async () => {
    let requests = 0
    const service = makeGitHubServiceFromToken("token", async () => {
      requests += 1
      return new Response("backend unavailable", {
        status: 502,
        statusText: "Bad Gateway",
      })
    })

    const error = await Effect.runPromise(
      service
        .getPullRequestCheckStatus(repository, "rfa/acme-widgets/8/wi-1")
        .pipe(Effect.flip),
    )

    expect(error).toBeInstanceOf(GitHubRequestError)
    expect((error as GitHubRequestError).statusCode).toBe(502)
    expect((error as GitHubRequestError).retryable).toBe(true)
    expect(requests).toBe(3)
  })

  it.effect(
    "classifies TLS certificate trust failures as non-retryable GitHubTlsTrustError",
    () =>
      Effect.gen(function* () {
        let requests = 0
        const openssl = Object.assign(
          new Error("self-signed certificate in certificate chain"),
          { code: "SELF_SIGNED_CERT_IN_CHAIN" },
        )
        const service = makeGitHubServiceFromToken("token", async () => {
          requests += 1
          throw new TypeError("fetch failed", { cause: openssl })
        })

        const error = yield* service
          .listReadyIssues(repository)
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubTlsTrustError)
        expect(error._tag).toBe("GitHubTlsTrustError")
        expect(error.code).toBe("SELF_SIGNED_CERT_IN_CHAIN")
        expect(error.host).toBe("api.github.com")
        expect(error.message).toContain("NODE_EXTRA_CA_CERTS")
        expect(error.message).toContain("trusted TLS connection")
        // Permanent for the process: no bounded query retries.
        expect(requests).toBe(1)
      }),
  )

  it.effect(
    "does not retry UNABLE_TO_VERIFY_LEAF_SIGNATURE as a transient error",
    () =>
      Effect.gen(function* () {
        let requests = 0
        const openssl = Object.assign(new Error("unable to verify"), {
          code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        })
        const service = makeGitHubServiceFromToken("token", async () => {
          requests += 1
          throw new TypeError("fetch failed", { cause: openssl })
        })

        const error = yield* service
          .getOpenPullRequestNumber(repository, "rfa/branch")
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubTlsTrustError)
        expect(error.code).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
        expect(requests).toBe(1)
      }),
  )

  it.effect("aborts an in-flight request when interrupted", () =>
    Effect.gen(function* () {
      let requestSignal: AbortSignal | undefined
      const service = makeGitHubService({
        query: (_request, signal) => {
          requestSignal = signal
          return new Promise(() => undefined)
        },
      })

      const fiber = yield* service
        .getOpenPullRequestNumber(repository, "branch")
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)

      expect(requestSignal?.aborted).toBe(true)
    }),
  )

  it.effect("aborts and maps a request timeout to GitHubRequestError", () =>
    Effect.gen(function* () {
      let requestSignal: AbortSignal | undefined
      const service = makeGitHubService({
        query: (_request, signal) => {
          requestSignal = signal
          return new Promise(() => undefined)
        },
      })

      const fiber = yield* service
        .getOpenPullRequestNumber(repository, "branch")
        .pipe(Effect.result, Effect.forkChild)
      yield* Effect.yieldNow
      // Three attempts (initial + 2 retries), each with a 30s timeout and 500ms delay.
      yield* TestClock.adjust("92 seconds")
      const result = yield* Fiber.join(fiber)

      expect(requestSignal?.aborted).toBe(true)
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(GitHubRequestError)
        expect(result.failure.message).toContain("timed out")
      }
    }),
  )

  it("resolves the open pull request number for a branch", async () => {
    let request: unknown
    const service = makeGitHubService({
      query: (input) => {
        request = input
        return Promise.resolve({
          repository: { pullRequests: { nodes: [{ number: 321 }] } },
        }) as never
      },
    })

    expect(
      await Effect.runPromise(
        service.getOpenPullRequestNumber(repository, "rfa/issue-42"),
      ),
    ).toBe(321)
    expect(request).toEqual({
      repository: {
        __args: apiRepository,
        pullRequests: {
          __args: {
            first: 1,
            states: ["OPEN"],
            headRefName: "rfa/issue-42",
          },
          nodes: { number: true },
        },
      },
    })
  })

  it("soft-finds an open pull request number or null", async () => {
    const missing = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: { pullRequests: { nodes: [] } },
        }) as never,
    })
    expect(
      await Effect.runPromise(
        missing.findOpenPullRequestNumber(repository, "rfa/issue-42"),
      ),
    ).toBeNull()

    const present = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: { pullRequests: { nodes: [{ number: 99 }] } },
        }) as never,
    })
    expect(
      await Effect.runPromise(
        present.findOpenPullRequestNumber(repository, "rfa/issue-42"),
      ),
    ).toBe(99)
  })

  it("closes every matching open pull request sequentially before deleting its branch", async () => {
    const mutations: unknown[] = []
    let queries = 0
    const service = makeGitHubService({
      query: () => {
        queries += 1
        return Promise.resolve(
          queries === 1
            ? {
                repository: {
                  pullRequests: {
                    nodes: [
                      { id: "PR_1", state: "OPEN" },
                      { id: "PR_2", state: "OPEN" },
                    ],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              }
            : { repository: { ref: { id: "REF_branch" } } },
        ) as never
      },
      mutation: (request) => {
        mutations.push(request)
        if (mutations.length < 3) {
          return Promise.resolve({
            updatePullRequest: { pullRequest: { state: "CLOSED" } },
          }) as never
        }
        return Promise.resolve({
          deleteRef: { clientMutationId: null },
        }) as never
      },
    })

    await Effect.runPromise(
      service.closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881"),
    )

    expect(mutations).toHaveLength(3)
    expect(mutations[0]).toMatchObject({
      updatePullRequest: {
        __args: { input: { pullRequestId: "PR_1", state: "CLOSED" } },
      },
    })
    expect(mutations[1]).toMatchObject({
      updatePullRequest: {
        __args: { input: { pullRequestId: "PR_2", state: "CLOSED" } },
      },
    })
    expect(mutations[2]).toMatchObject({
      deleteRef: { __args: { input: { refId: "REF_branch" } } },
    })
  })

  it("closes one matching open pull request before deleting its branch", async () => {
    const mutations: unknown[] = []
    let queries = 0
    const service = makeGitHubService({
      query: () => {
        queries += 1
        return Promise.resolve(
          queries === 1
            ? {
                repository: {
                  pullRequests: {
                    nodes: [{ id: "PR_1", state: "OPEN" }],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              }
            : { repository: { ref: { id: "REF_branch" } } },
        ) as never
      },
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve(
          mutations.length === 1
            ? { updatePullRequest: { pullRequest: { state: "CLOSED" } } }
            : { deleteRef: { clientMutationId: null } },
        ) as never
      },
    })

    await Effect.runPromise(
      service.closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881"),
    )

    expect(mutations).toHaveLength(2)
    expect(mutations[0]).toMatchObject({
      updatePullRequest: {
        __args: { input: { pullRequestId: "PR_1", state: "CLOSED" } },
      },
    })
    expect(mutations[1]).toMatchObject({
      deleteRef: { __args: { input: { refId: "REF_branch" } } },
    })
  })

  it("returns a typed request error for malformed cleanup data", async () => {
    const service = makeGitHubService({
      query: () => Promise.resolve({ repository: {} }) as never,
    })

    const error = await Effect.runPromise(
      service
        .closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881")
        .pipe(Effect.flip),
    )

    expect(error).toBeInstanceOf(GitHubRequestError)
    expect(error.message).toContain("invalid open pull request data")
  })

  it("treats zero matching pull requests and a missing branch as cleanup success", async () => {
    let queries = 0
    let mutations = 0
    const service = makeGitHubService({
      query: () => {
        queries += 1
        return Promise.resolve(
          queries === 1
            ? {
                repository: {
                  pullRequests: {
                    nodes: [],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              }
            : { repository: { ref: null } },
        ) as never
      },
      mutation: () => {
        mutations += 1
        return Promise.resolve({}) as never
      },
    })

    await Effect.runPromise(
      service.closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881"),
    )

    expect(queries).toBe(2)
    expect(mutations).toBe(0)
  })

  it("keeps a malformed branch-delete response distinguishable from throttling", async () => {
    let queries = 0
    const service = makeGitHubService({
      query: () => {
        queries += 1
        return Promise.resolve(
          queries === 1
            ? {
                repository: {
                  pullRequests: {
                    nodes: [],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              }
            : { repository: { ref: { id: "REF_branch" } } },
        ) as never
      },
      mutation: () => Promise.resolve({ deleteRef: null }) as never,
    })

    const error = await Effect.runPromise(
      service
        .closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881")
        .pipe(Effect.flip),
    )

    expect(error).toBeInstanceOf(GitHubRequestError)
    expect(error.message).toContain("did not confirm remote branch deletion")
  })

  it("returns a typed request error for malformed pull request closure data", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [{ id: "PR_1", state: "OPEN" }],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        }) as never,
      mutation: () => Promise.resolve(null) as never,
    })

    const error = await Effect.runPromise(
      service
        .closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881")
        .pipe(Effect.flip),
    )

    expect(error).toBeInstanceOf(GitHubRequestError)
    expect(error.message).toContain("invalid pull request closure data")
  })

  it("returns a typed request error for malformed branch deletion data", async () => {
    let queries = 0
    const service = makeGitHubService({
      query: () => {
        queries += 1
        return Promise.resolve(
          queries === 1
            ? {
                repository: {
                  pullRequests: {
                    nodes: [],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              }
            : { repository: { ref: { id: "REF_branch" } } },
        ) as never
      },
      mutation: () => Promise.resolve({}) as never,
    })

    const error = await Effect.runPromise(
      service
        .closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881")
        .pipe(Effect.flip),
    )

    expect(error).toBeInstanceOf(GitHubRequestError)
    expect(error.message).toContain("invalid remote branch deletion data")
  })

  it("replays partial cleanup without re-closing an already-closed pull request", async () => {
    let attempt = 0
    const closedPullRequests: string[] = []
    const service = makeGitHubService({
      query: () => {
        attempt += 1
        if (attempt === 1) {
          return Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  { id: "PR_1", state: "OPEN" },
                  { id: "PR_2", state: "OPEN" },
                ],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          }) as never
        }
        if (attempt === 2) {
          return Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [{ id: "PR_2", state: "OPEN" }],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: { ref: { id: "REF_branch" } },
        }) as never
      },
      mutation: (request) => {
        const update = "updatePullRequest" in request
        if (update) {
          const id = request.updatePullRequest.__args.input.pullRequestId
          closedPullRequests.push(id)
          if (id === "PR_2" && closedPullRequests.length === 2) {
            return Promise.reject(
              new GitHubThrottledError({
                retryAt: virtualNow + 60_000,
                usedFallback: false,
              }),
            )
          }
          return Promise.resolve({
            updatePullRequest: { pullRequest: { state: "CLOSED" } },
          }) as never
        }
        return Promise.resolve({
          deleteRef: { clientMutationId: null },
        }) as never
      },
    })

    const throttled = await Effect.runPromise(
      service
        .closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881")
        .pipe(Effect.flip),
    )
    expect(throttled).toBeInstanceOf(GitHubThrottledError)

    await Effect.runPromise(
      service.closeOpenPullRequestsAndDeleteBranch(repository, "rfa/issue-881"),
    )
    expect(closedPullRequests).toEqual(["PR_1", "PR_2", "PR_2"])
  })

  it("updates open draft PR copy and leaves non-draft PRs unchanged", async () => {
    const mutations: unknown[] = []
    const draftService = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_draft",
                  number: 12,
                  isDraft: true,
                  title: "old",
                  body: "old body",
                },
              ],
            },
          },
        }) as never,
      mutation: (input) => {
        mutations.push(input)
        return Promise.resolve({
          updatePullRequest: { pullRequest: { number: 12 } },
        }) as never
      },
    })
    expect(
      await Effect.runPromise(
        draftService.updateOpenDraftPullRequestCopy(
          repository,
          "rfa/issue-12",
          { title: "new title", body: "new body\n\nCloses #12" },
        ),
      ),
    ).toBe(12)
    expect(mutations).toHaveLength(1)
    expect(mutations[0]).toMatchObject({
      updatePullRequest: {
        __args: {
          input: {
            pullRequestId: "PR_draft",
            title: "new title",
            body: "new body\n\nCloses #12",
          },
        },
      },
    })

    const readyMutations: unknown[] = []
    const readyService = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_ready",
                  number: 13,
                  isDraft: false,
                  title: "human",
                  body: "human body",
                },
              ],
            },
          },
        }) as never,
      mutation: (input) => {
        readyMutations.push(input)
        return Promise.resolve({}) as never
      },
    })
    expect(
      await Effect.runPromise(
        readyService.updateOpenDraftPullRequestCopy(
          repository,
          "rfa/issue-13",
          { title: "should not apply", body: "should not apply" },
        ),
      ),
    ).toBe(13)
    expect(readyMutations).toHaveLength(0)

    // Mutation failure after a successful draft lookup still returns the PR number.
    const failService = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_draft_fail",
                  number: 14,
                  isDraft: true,
                  title: "old",
                  body: "old",
                },
              ],
            },
          },
        }) as never,
      mutation: () => Promise.reject(new Error("rate limited")),
    })
    expect(
      await Effect.runPromise(
        failService.updateOpenDraftPullRequestCopy(repository, "rfa/issue-14", {
          title: "new",
          body: "new",
        }),
      ),
    ).toBe(14)
  })

  it("creates a draft pull request against the repository default base", async () => {
    const queries: unknown[] = []
    const mutations: unknown[] = []
    const service = makeGitHubService({
      query: (input) => {
        queries.push(input)
        return Promise.resolve({
          repository: {
            id: "repo-node-1",
            defaultBranchRef: { name: "main" },
          },
        }) as never
      },
      mutation: (input) => {
        mutations.push(input)
        return Promise.resolve({
          createPullRequest: {
            pullRequest: { number: 4242 },
          },
        }) as never
      },
    })

    expect(
      await Effect.runPromise(
        service.createDraftPullRequest(repository, {
          headRefName: "rfa/issue-42",
          title: "Ship widgets",
          body: "Closes #42",
        }),
      ),
    ).toBe(4242)
    expect(mutations).toHaveLength(1)
    expect(mutations[0]).toMatchObject({
      createPullRequest: {
        __args: {
          input: {
            repositoryId: "repo-node-1",
            baseRefName: "main",
            headRefName: "rfa/issue-42",
            title: "Ship widgets",
            body: "Closes #42",
            draft: true,
          },
        },
      },
    })
    expect(queries).toHaveLength(1)
  })

  it("counts open non-draft pull requests across pages and excludes drafts", async () => {
    const requests: unknown[] = []
    const pages = [
      {
        repository: {
          pullRequests: {
            nodes: [
              { isDraft: false },
              { isDraft: true },
              { isDraft: false },
              null,
            ],
            pageInfo: { endCursor: "page-2", hasNextPage: true },
          },
        },
      },
      {
        repository: {
          pullRequests: {
            nodes: [{ isDraft: false }, { isDraft: true }],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      },
    ]
    const service = makeGitHubService({
      query: (input) => {
        requests.push(input)
        return Promise.resolve(pages.shift()!) as never
      },
    })

    expect(
      await Effect.runPromise(
        service.countOpenNonDraftPullRequests(repository),
      ),
    ).toBe(3)
    expect(requests).toEqual([
      {
        repository: {
          __args: apiRepository,
          pullRequests: {
            __args: {
              first: 100,
              states: ["OPEN"],
            },
            nodes: { isDraft: true },
            pageInfo: { endCursor: true, hasNextPage: true },
          },
        },
      },
      {
        repository: {
          __args: apiRepository,
          pullRequests: {
            __args: {
              first: 100,
              states: ["OPEN"],
              after: "page-2",
            },
            nodes: { isDraft: true },
            pageInfo: { endCursor: true, hasNextPage: true },
          },
        },
      },
    ])
  })

  it("returns zero open non-draft pull requests when GitHub has none", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        }) as never,
    })

    expect(
      await Effect.runPromise(
        service.countOpenNonDraftPullRequests(repository),
      ),
    ).toBe(0)
  })

  it("fails when the repository is unavailable for open non-draft PR count", async () => {
    const service = makeGitHubService({
      query: () => Promise.resolve({ repository: null }) as never,
    })

    const result = await Effect.runPromise(
      service.countOpenNonDraftPullRequests(repository).pipe(Effect.result),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRepositoryUnavailableError)
    }
  })

  for (const [state, expected] of [
    ["PENDING", "pending"],
    ["EXPECTED", "expected"],
    ["SUCCESS", "succeeded"],
    ["FAILURE", "failed"],
    ["ERROR", "failed"],
  ] as const) {
    it(`maps aggregate PR check state ${state} to ${expected}`, async () => {
      const service = makeGitHubService({
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    state: "OPEN",
                    merged: false,
                    headRefOid: "abc123",
                    baseRefName: "main",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: { state },
                  },
                ],
              },
            },
          }) as never,
      })

      const status = await Effect.runPromise(
        service.getPullRequestCheckStatus(
          repository,
          "rfa/acme-widgets/42/wi-1",
        ),
      )

      expect(status).toEqual({
        _tag: expected,
        terminalChecks: [],
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: "abc123",
        createdAt: null,
        isDraft: null,
      })
    })
  }

  it("treats a not-yet-visible PR as pending and a PR without checks as no_checks", async () => {
    const responses = [
      { repository: { pullRequests: { nodes: [] } } },
      {
        repository: {
          pullRequests: {
            nodes: [
              {
                state: "OPEN",
                merged: false,
                baseRefName: "develop",
                mergeable: "CONFLICTING",
                statusCheckRollup: null,
              },
            ],
          },
        },
      },
    ]
    const service = makeGitHubService({
      query: () => Promise.resolve(responses.shift()!) as never,
    })

    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch"),
      ),
    ).toEqual({
      _tag: "pending",
      terminalChecks: [],
      mergeability: "unknown",
      baseRefName: null,
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    })
    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch"),
      ),
    ).toEqual({
      _tag: "no_checks",
      mergeability: "conflicting",
      baseRefName: "develop",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    })
  })

  it("reads PR creation, draft state, and current head commit pushedDate", async () => {
    let request: unknown
    const service = makeGitHubService({
      query: (input) => {
        request = input
        return Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  state: "OPEN",
                  merged: false,
                  isDraft: true,
                  createdAt: "2026-07-17T11:00:00.000Z",
                  headRefOid: "abc123",
                  baseRefName: "main",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: null,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: "abc123",
                          pushedDate: "2026-07-17T12:00:00.000Z",
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        }) as never
      },
    })

    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch"),
      ),
    ).toEqual({
      _tag: "no_checks",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: new Date("2026-07-17T12:00:00.000Z"),
      headSha: "abc123",
      createdAt: new Date("2026-07-17T11:00:00.000Z"),
      isDraft: true,
    })
    expect(request).toMatchObject({
      repository: {
        pullRequests: {
          nodes: {
            isDraft: true,
            createdAt: true,
            commits: {
              __args: { last: 1 },
              nodes: {
                commit: {
                  oid: true,
                  pushedDate: true,
                },
              },
            },
          },
        },
      },
    })
  })

  it("ignores invalid, mismatched, null, and malformed head push timestamps", async () => {
    const cases = [
      {
        headRefOid: "abc123",
        commits: {
          nodes: [
            {
              commit: {
                oid: "other",
                pushedDate: "2026-07-17T12:00:00.000Z",
              },
            },
          ],
        },
      },
      {
        headRefOid: "abc123",
        commits: {
          nodes: [{ commit: { oid: "abc123", pushedDate: null } }],
        },
      },
      {
        headRefOid: "abc123",
        commits: {
          nodes: [{ commit: { oid: "abc123", pushedDate: "not-a-date" } }],
        },
      },
      {
        headRefOid: "abc123",
        commits: { nodes: [] },
      },
      {
        headRefOid: "abc123",
        commits: null,
      },
    ] as const

    for (const pullRequest of cases) {
      const service = makeGitHubService({
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    state: "OPEN",
                    merged: false,
                    baseRefName: "main",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: null,
                    ...pullRequest,
                  },
                ],
              },
            },
          }) as never,
      })

      expect(
        await Effect.runPromise(
          service.getPullRequestCheckStatus(repository, "branch"),
        ),
      ).toEqual({
        _tag: "no_checks",
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: "abc123",
        createdAt: null,
        isDraft: null,
      })
    }
  })

  it("reports pull request lifecycle status for open, merged, closed, and missing PRs", async () => {
    const responses = [
      {
        repository: {
          pullRequests: {
            nodes: [{ state: "OPEN", merged: false }],
          },
        },
      },
      {
        repository: {
          pullRequests: {
            nodes: [{ number: 12, state: "MERGED", merged: true }],
          },
        },
      },
      {
        repository: {
          pullRequests: {
            nodes: [{ state: "CLOSED", merged: false }],
          },
        },
      },
      {
        repository: {
          pullRequests: { nodes: [] },
        },
      },
    ]
    const service = makeGitHubService({
      query: () => Promise.resolve(responses.shift()!) as never,
    })

    expect(
      await Effect.runPromise(
        service.getPullRequestLifecycleStatus(repository, "branch"),
      ),
    ).toEqual({ _tag: "open" })
    expect(
      await Effect.runPromise(
        service.getPullRequestLifecycleStatus(repository, "branch"),
      ),
    ).toEqual({ _tag: "merged", number: 12 })
    expect(
      await Effect.runPromise(
        service.getPullRequestLifecycleStatus(repository, "branch"),
      ),
    ).toEqual({ _tag: "closed" })
    expect(
      await Effect.runPromise(
        service.getPullRequestLifecycleStatus(repository, "branch"),
      ),
    ).toEqual({ _tag: "not_found" })
  })

  it("tracks the recorded PR when an older PR merged from the same branch", async () => {
    const older = { number: 4515, merged: true, state: "MERGED" }
    const current = {
      id: "PR_4518",
      number: 4518,
      merged: false,
      state: "OPEN",
      isDraft: true,
      mergeable: "MERGEABLE",
      baseRefName: "trunk",
      headRefOid: "shared-head",
      statusCheckRollup: { state: "SUCCESS" },
    }
    const service = makeGitHubService({
      query: (request) => {
        expect(request.repository?.pullRequest?.__args.number).toBe(4518)
        return Promise.resolve({
          repository: {
            pullRequest: current,
            pullRequests: { nodes: [older] },
          },
        }) as never
      },
      mutation: (request) => {
        expect(
          request.markPullRequestReadyForReview?.__args.input.pullRequestId,
        ).toBe("PR_4518")
        return Promise.resolve({
          markPullRequestReadyForReview: { pullRequest: { isDraft: false } },
        }) as never
      },
    })
    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch", 4518),
      ),
    ).toMatchObject({
      _tag: "succeeded",
      isDraft: true,
      mergeability: "mergeable",
    })
    expect(
      await Effect.runPromise(
        service.getPullRequestLifecycleStatus(repository, "branch", 4518),
      ),
    ).toEqual({ _tag: "open" })
    await Effect.runPromise(
      service.markPullRequestReadyForReview(repository, "branch", 4518),
    )
    current.merged = true
    current.state = "MERGED"
    expect(
      await Effect.runPromise(
        service.getPullRequestLifecycleStatus(repository, "branch", 4518),
      ),
    ).toEqual({ _tag: "merged", number: 4518 })
    expect(
      await Effect.runPromise(
        service.mergePullRequest(repository, "branch", {
          pullRequestNumber: 4518,
        }),
      ),
    ).toEqual({ _tag: "merged", number: 4518 })
  })

  it("distinguishes closed and merged PRs from a not-yet-visible PR", async () => {
    const responses = [
      {
        repository: {
          pullRequests: {
            nodes: [
              {
                state: "CLOSED",
                merged: false,
                baseRefName: "main",
                mergeable: "UNKNOWN",
                statusCheckRollup: null,
              },
            ],
          },
        },
      },
      {
        repository: {
          pullRequests: {
            nodes: [
              {
                state: "CLOSED",
                merged: true,
                baseRefName: "main",
                mergeable: "UNKNOWN",
                statusCheckRollup: null,
              },
            ],
          },
        },
      },
    ]
    const service = makeGitHubService({
      query: () => Promise.resolve(responses.shift()!) as never,
    })

    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch"),
      ),
    ).toEqual({
      _tag: "closed",
      mergeability: "unknown",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    })
    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch"),
      ),
    ).toEqual({
      _tag: "succeeded",
      terminalChecks: [],
      mergeability: "unknown",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    })
  })

  it("loads terminal checks via REST when the rollup is pending or red", async () => {
    let listedSha: string | undefined
    const service = makeGitHubService(
      {
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    state: "OPEN",
                    merged: false,
                    headRefOid: "sha-head",
                    baseRefName: "main",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: { state: "PENDING" },
                  },
                ],
              },
            },
          }) as never,
      },
      async (_repository, headSha) => {
        listedSha = headSha
        return [
          { externalId: "actions-job:100", name: "unit", outcome: "green" },
          { externalId: "actions-job:101", name: "lint", outcome: "red" },
          { externalId: "actions-job:102", name: "e2e", outcome: "red" },
        ]
      },
    )

    const status = await Effect.runPromise(
      service.getPullRequestCheckStatus(repository, "branch"),
    )

    expect(listedSha).toBe("sha-head")
    expect(status).toEqual({
      _tag: "pending",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: "sha-head",
      createdAt: null,
      isDraft: null,
      terminalChecks: [
        { externalId: "actions-job:100", name: "unit", outcome: "green" },
        { externalId: "actions-job:101", name: "lint", outcome: "red" },
        { externalId: "actions-job:102", name: "e2e", outcome: "red" },
      ],
    })
  })

  it("loads terminal checks when the rollup is already green", async () => {
    let listed = false
    const service = makeGitHubService(
      {
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    state: "OPEN",
                    merged: false,
                    headRefOid: "sha-head",
                    baseRefName: "main",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: { state: "SUCCESS" },
                  },
                ],
              },
            },
          }) as never,
      },
      async () => {
        listed = true
        return [
          { externalId: "actions-job:100", name: "unit", outcome: "green" },
        ]
      },
    )

    const status = await Effect.runPromise(
      service.getPullRequestCheckStatus(repository, "branch"),
    )

    expect(listed).toBe(true)
    expect(status).toEqual({
      _tag: "succeeded",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: "sha-head",
      createdAt: null,
      isDraft: null,
      terminalChecks: [
        { externalId: "actions-job:100", name: "unit", outcome: "green" },
      ],
    })
  })

  it("treats distinct check executions with the same name as separate", async () => {
    const service = makeGitHubService(
      {
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    state: "OPEN",
                    merged: false,
                    headRefOid: "sha-head",
                    baseRefName: "main",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: { state: "FAILURE" },
                  },
                ],
              },
            },
          }) as never,
      },
      async () => [
        { externalId: "actions-job:100", name: "lint", outcome: "red" },
        { externalId: "actions-job:101", name: "lint", outcome: "green" },
      ],
    )

    const status = await Effect.runPromise(
      service.getPullRequestCheckStatus(repository, "branch"),
    )

    expect(status).toEqual({
      _tag: "failed",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: "sha-head",
      createdAt: null,
      isDraft: null,
      terminalChecks: [
        { externalId: "actions-job:100", name: "lint", outcome: "red" },
        { externalId: "actions-job:101", name: "lint", outcome: "green" },
      ],
    })
  })

  it("falls back to Actions jobs when Checks REST returns 403", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("api.github.com/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      state: "OPEN",
                      merged: false,
                      headRefOid: "sha-head",
                      baseRefName: "main",
                      mergeable: "MERGEABLE",
                      statusCheckRollup: { state: "FAILURE" },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            message: "Resource not accessible by personal access token",
          }),
          { status: 403, statusText: "Forbidden" },
        )
      }
      if (url.includes("/actions/runs?") || url.includes("/actions/runs&")) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            workflow_runs: [{ id: 55, name: "CI" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/actions/runs/55/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 200,
                name: "lint",
                status: "completed",
                conclusion: "failure",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/statuses")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const status = await Effect.runPromise(
      service.getPullRequestCheckStatus(repository, "branch"),
    )

    expect(status).toEqual({
      _tag: "failed",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: "sha-head",
      createdAt: null,
      isDraft: null,
      terminalChecks: [
        { externalId: "actions-job:200", name: "CI/lint", outcome: "red" },
      ],
    })
  })

  it.effect("does not fall back from a throttled Checks API response", () =>
    Effect.gen(function* () {
      let actionsRequests = 0
      yield* TestClock.setTime(virtualNow)
      const resetSeconds = virtualNow / 1_000 + 120
      const service = makeGitHubServiceFromToken(
        "token",
        async (input) => {
          const url = String(input)
          if (url.includes("api.github.com/graphql")) {
            return new Response(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequests: {
                      nodes: [
                        {
                          state: "OPEN",
                          merged: false,
                          headRefOid: "sha-head",
                          baseRefName: "main",
                          mergeable: "MERGEABLE",
                          statusCheckRollup: { state: "FAILURE" },
                        },
                      ],
                    },
                  },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (url.includes("/check-runs")) {
            return new Response("API rate limit exceeded", {
              status: 403,
              headers: {
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String(resetSeconds),
              },
            })
          }
          if (url.includes("/actions/")) {
            actionsRequests += 1
            return new Response(
              JSON.stringify({ total_count: 0, workflow_runs: [] }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (url.includes("/statuses")) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          return new Response("not found", { status: 404 })
        },
        undefined,
        undefined,
        () => virtualNow,
      )

      const error = yield* service
        .getPullRequestCheckStatus(repository, "branch")
        .pipe(Effect.flip)

      expect(error).toBeInstanceOf(GitHubThrottledError)
      expect(error.retryAt).toBe(resetSeconds * 1_000)
      expect(actionsRequests).toBe(0)
    }),
  )

  it("maps the production success+skipped Actions fallback shape and excludes skipped jobs", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("api.github.com/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      state: "OPEN",
                      merged: false,
                      headRefOid: "sha-head",
                      baseRefName: "main",
                      mergeable: "MERGEABLE",
                      statusCheckRollup: { state: "SUCCESS" },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/check-runs")) {
        return new Response(
          JSON.stringify({
            message: "Resource not accessible by personal access token",
          }),
          { status: 403, statusText: "Forbidden" },
        )
      }
      if (url.includes("/actions/runs?") || url.includes("/actions/runs&")) {
        return new Response(
          JSON.stringify({
            total_count: 2,
            workflow_runs: [
              { id: 29906669357, name: "PR Review" },
              { id: 29906669358, name: "Claude Code Review" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/actions/runs/29906669357/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 1001,
                name: "main",
                status: "completed",
                conclusion: "success",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/actions/runs/29906669358/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 1002,
                name: "claude-review",
                status: "completed",
                conclusion: "skipped",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/statuses")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const status = await Effect.runPromise(
      service.getPullRequestCheckStatus(repository, "branch"),
    )

    expect(status).toEqual({
      _tag: "succeeded",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: "sha-head",
      createdAt: null,
      isDraft: null,
      terminalChecks: [
        {
          externalId: "actions-job:1001",
          name: "PR Review/main",
          outcome: "green",
        },
      ],
    })
  })

  it("reruns a whole Actions workflow run via REST", async () => {
    const calls: string[] = []
    const service = makeGitHubServiceFromToken("token", async (input, init) => {
      const url = String(input)
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (
        url.includes("/actions/runs/29906669357/rerun") &&
        init?.method === "POST"
      ) {
        return new Response(null, { status: 201 })
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    await Effect.runPromise(service.rerunWorkflowRun(repository, 29906669357))
    expect(calls).toEqual([
      "POST https://api.github.com/repos/acme/widgets/actions/runs/29906669357/rerun",
    ])
  })

  it("accepts HTTP 204 as a successful workflow rerun", async () => {
    const service = makeGitHubServiceFromToken("token", async (input, init) => {
      if (
        String(input).includes("/actions/runs/204/rerun") &&
        init?.method === "POST"
      ) {
        return new Response(null, { status: 204 })
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    await Effect.runPromise(service.rerunWorkflowRun(repository, 204))
  })

  it.effect(
    "maps a permission 403 on workflow rerun without copying the GitHub body",
    () =>
      Effect.gen(function* () {
        const service = makeGitHubServiceFromToken(
          "token",
          async (input, init) => {
            if (
              String(input).includes("/actions/runs/33232172979/rerun") &&
              init?.method === "POST"
            ) {
              return new Response(
                JSON.stringify({
                  message: "Resource not accessible by personal access token",
                  documentation_url:
                    "https://docs.github.com/rest/actions/workflow-runs",
                }),
                {
                  status: 403,
                  statusText: "Forbidden",
                  headers: {
                    "X-Accepted-GitHub-Permissions": "actions=write",
                  },
                },
              )
            }
            return new Response("not found", { status: 404 })
          },
        )

        const error = yield* service
          .rerunWorkflowRun(repository, 33232172979)
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(error.statusCode).toBe(403)
        expect(error.retryable).toBe(false)
        expect(error.message).not.toContain(
          "Resource not accessible by personal access token",
        )
        expect(error.message).not.toContain("documentation_url")
        expect(formatUserFacingError(error)).not.toContain(
          "Resource not accessible by personal access token",
        )
      }),
  )

  it.effect(
    "keeps the GitHub status and message when a failed-job retry is rejected",
    () =>
      Effect.gen(function* () {
        const service = makeGitHubServiceFromToken(
          "token",
          async (input, init) => {
            if (
              String(input).includes(
                "/actions/runs/44464201725/rerun-failed-jobs",
              ) &&
              init?.method === "POST"
            ) {
              return new Response(
                JSON.stringify({
                  message: "Resource not accessible by personal access token",
                }),
                { status: 403, statusText: "Forbidden" },
              )
            }
            return new Response("not found", { status: 404 })
          },
        )
        const error = yield* service
          .rerunFailedJobs(repository, 44464201725)
          .pipe(Effect.flip)
        if (!(error instanceof GitHubRequestError)) throw error
        expect(error.statusCode).toBe(403)
        expect(error.message).toContain("HTTP 403")
        expect(error.message).toContain(
          "Resource not accessible by personal access token",
        )
        expect(error.message).not.toBe(
          "Failed to rerun workflow run 44464201725 for acme/widgets: Actions write required",
        )
      }),
  )

  it.effect("loads diagnostics from the exact replacement attempt", () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const service = makeGitHubServiceFromToken("token", async (input) => {
        const url = new URL(String(input))
        calls.push(url.pathname)
        if (url.pathname.endsWith("/attempts/2/jobs")) {
          return Response.json({
            jobs: [
              { id: 42, name: "Deploy demo", conclusion: "timed_out" },
              { id: 43, name: "Build", conclusion: "success" },
            ],
          })
        }
        return Response.json({
          id: 10,
          run_attempt: 2,
          status: "completed",
          conclusion: "failure",
        })
      })
      expect(yield* service.readCiRepairRun(repository, 10, 1)).toEqual({
        attempt: 2,
        status: "completed",
        conclusion: "failure",
        failedJobs: [{ id: 42, name: "Deploy demo", conclusion: "timed_out" }],
      })
      expect(calls).toEqual([
        "/repos/acme/widgets/actions/runs/10",
        "/repos/acme/widgets/actions/runs/10/attempts/2/jobs",
      ])
    }),
  )

  it.effect(
    "keeps a throttled 403 on workflow rerun as GitHub throttling",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(virtualNow)
        const resetSeconds = virtualNow / 1_000 + 120
        const service = makeGitHubServiceFromToken(
          "token",
          async () => {
            return new Response("API rate limit exceeded", {
              status: 403,
              headers: {
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": String(resetSeconds),
              },
            })
          },
          undefined,
          undefined,
          () => virtualNow,
        )

        const error = yield* service
          .rerunWorkflowRun(repository, 1)
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubThrottledError)
        expect(error.retryAt).toBe(resetSeconds * 1_000)
      }),
  )

  it("uploads a user attachment and returns the GitHub CDN URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rfa-upload-"))
    const filePath = join(dir, "before.png")
    await writeFile(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const calls: string[] = []
    const service = makeGitHubServiceFromToken("token", async (input, init) => {
      const url = String(input)
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url === "https://api.github.com/repos/acme/widgets") {
        return new Response(JSON.stringify({ id: 424242 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (
        url.startsWith("https://uploads.github.com/user-attachments/assets?") &&
        init?.method === "POST"
      ) {
        const uploaded = new URL(url)
        expect(uploaded.searchParams.get("name")).toBe("before.png")
        expect(uploaded.searchParams.get("content_type")).toBe("image/png")
        expect(uploaded.searchParams.get("repository_id")).toBe("424242")
        expect(init.headers).toMatchObject({
          Authorization: "Bearer token",
          Accept: "application/json",
          "Content-Type": "image/png",
        })
        expect(init.body).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
        return new Response(
          JSON.stringify({
            url: "https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    try {
      const url = await Effect.runPromise(
        service.uploadUserAttachment(repository, {
          name: "before.png",
          contentType: "image/png",
          filePath,
        }),
      )
      expect(url).toBe(
        "https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      )
      expect(calls).toEqual([
        "GET https://api.github.com/repos/acme/widgets",
        "POST https://uploads.github.com/user-attachments/assets?name=before.png&content_type=image%2Fpng&repository_id=424242",
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("surfaces a 404 user-attachment upload as a request error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rfa-upload-"))
    const filePath = join(dir, "after.png")
    await writeFile(filePath, Buffer.from("png"))
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url === "https://api.github.com/repos/acme/widgets") {
        return new Response(JSON.stringify({ id: 7 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response("Not Found", { status: 404, statusText: "Not Found" })
    })

    try {
      const error = await Effect.runPromise(
        service
          .uploadUserAttachment(repository, {
            name: "after.png",
            contentType: "image/png",
            filePath,
          })
          .pipe(Effect.flip),
      )
      expect(error).toBeInstanceOf(GitHubRequestError)
      expect(error.statusCode).toBe(404)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("fails when the attachment file cannot be read", async () => {
    const service = makeGitHubServiceFromToken("token", async () => {
      throw new Error("should not call GitHub when the file is missing")
    })

    const error = await Effect.runPromise(
      service
        .uploadUserAttachment(repository, {
          name: "missing.png",
          contentType: "image/png",
          filePath: join(tmpdir(), "rfa-missing-attachment.png"),
        })
        .pipe(Effect.flip),
    )
    expect(error).toBeInstanceOf(GitHubRequestError)
    expect(error.retryable).toBe(false)
  })

  it("loads Actions job log diagnostics for actions-job external ids", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("/actions/jobs/200/logs")) {
        return new Response(
          "line 1\nerror TS6305: Output file has not been built\nline 3\n",
          {
            status: 200,
            headers: { "content-type": "text/plain" },
          },
        )
      }
      if (url.includes("/actions/jobs/200")) {
        return new Response(
          JSON.stringify({
            id: 200,
            name: "lint",
            html_url: "https://github.com/acme/widgets/actions/runs/55/job/200",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const diagnostics = await Effect.runPromise(
      service.getPrStatusCheckDiagnostics(
        repository,
        [{ externalId: "actions-job:200", name: "lint" }],
        { maxExcerptChars: 80 },
      ),
    )

    expect(diagnostics).toEqual([
      {
        externalId: "actions-job:200",
        name: "lint",
        source: "actions-job",
        htmlUrl: "https://github.com/acme/widgets/actions/runs/55/job/200",
        logFetch: {
          _tag: "ok",
          excerpt:
            "line 1\nerror TS6305: Output file has not been built\nline 3\n",
          localPath: null,
        },
      },
    ])
  })

  it.effect(
    "propagates Actions job log throttles to the coordinator boundary",
    () =>
      Effect.gen(function* () {
        const service = makeGitHubServiceFromToken("token", async (input) => {
          const url = String(input)
          if (url.includes("/actions/jobs/200")) {
            return new Response("You have exceeded a secondary rate limit.", {
              status: 429,
            })
          }
          return new Response("not found", {
            status: 404,
            statusText: "Not Found",
          })
        })

        const error = yield* service
          .getPrStatusCheckDiagnostics(repository, [
            { externalId: "actions-job:200", name: "lint" },
          ])
          .pipe(Effect.flip)

        expect(error).toBeInstanceOf(GitHubThrottledError)
        expect(error.usedFallback).toBe(true)
      }),
  )

  it.effect(
    "propagates an authentication failure while loading Actions job logs",
    () =>
      Effect.gen(function* () {
        const service = makeGitHubServiceFromToken(
          "token",
          async () => new Response("Bad credentials", { status: 401 }),
        )
        const error = yield* service
          .getPrStatusCheckDiagnostics(repository, [
            { externalId: "actions-job:200", name: "lint" },
          ])
          .pipe(Effect.flip)

        expect(isGitHubAuthenticationError(error)).toBe(true)
      }),
  )

  it("marks commit-status diagnostics unavailable without treating them as hard failure", async () => {
    const service = makeGitHubServiceFromToken("token", async () => {
      throw new Error("should not call GitHub for status diagnostics")
    })

    const diagnostics = await Effect.runPromise(
      service.getPrStatusCheckDiagnostics(repository, [
        { externalId: "status:ci/travis", name: "ci/travis" },
      ]),
    )

    expect(diagnostics).toEqual([
      {
        externalId: "status:ci/travis",
        name: "ci/travis",
        source: "status",
        htmlUrl: null,
        logFetch: {
          _tag: "unavailable",
          reason:
            "Commit status contexts do not expose Actions job logs; inspect the status target URL if present",
        },
      },
    ])
  })

  it("observes no automated-review evidence for ordinary green CI and skipped recognized reviewers", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("/pulls?") && url.includes("state=open")) {
        return new Response(JSON.stringify([{ number: 42 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/issues/42/comments")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/pulls/42/comments")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/pulls/42/reviews")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/actions/jobs/100")) {
        return new Response(
          JSON.stringify({
            id: 100,
            name: "claude-review",
            conclusion: "skipped",
            steps: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/actions/jobs/101")) {
        throw new Error("should not load ordinary CI job steps")
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const observation = await Effect.runPromise(
      service.observeAutomatedReviewEvidence(
        repository,
        "rfa/acme-widgets/42/wi-1",
        [
          {
            externalId: "actions-job:100",
            name: "Claude Code Review/claude-review",
          },
          { externalId: "actions-job:101", name: "PR Review/main" },
        ],
      ),
    )

    expect(observation).toEqual({
      _tag: "none",
      reason: "green-no-review-evidence",
    })
  })

  it("observes positive evidence when a recognized reviewer job executed steps", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("/pulls?") && url.includes("state=open")) {
        return new Response(JSON.stringify([{ number: 7 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (
        url.includes("/issues/7/comments") ||
        url.includes("/pulls/7/comments") ||
        url.includes("/pulls/7/reviews")
      ) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/actions/jobs/300")) {
        return new Response(
          JSON.stringify({
            id: 300,
            name: "claude-review",
            conclusion: "success",
            steps: [
              { name: "Checkout", conclusion: "success" },
              { name: "Run Claude", conclusion: "success" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const observation = await Effect.runPromise(
      service.observeAutomatedReviewEvidence(repository, "feature/review", [
        {
          externalId: "actions-job:300",
          name: "Claude Code Review/claude-review",
        },
      ]),
    )

    expect(observation._tag).toBe("positive")
    if (observation._tag === "positive") {
      expect(observation.kind).toBe("executed_reviewer_job")
    }
  })

  it("treats recognized reviewer success without job steps as ambiguous", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("/pulls?") && url.includes("state=open")) {
        return new Response(JSON.stringify([{ number: 8 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (
        url.includes("/issues/8/comments") ||
        url.includes("/pulls/8/comments") ||
        url.includes("/pulls/8/reviews")
      ) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/actions/jobs/301")) {
        return new Response(
          JSON.stringify({
            id: 301,
            name: "claude-review",
            conclusion: "success",
            steps: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const observation = await Effect.runPromise(
      service.observeAutomatedReviewEvidence(repository, "feature/no-steps", [
        {
          externalId: "actions-job:301",
          name: "Claude Code Review/claude-review",
        },
      ]),
    )

    expect(observation._tag).toBe("ambiguous")
    if (observation._tag === "ambiguous") {
      expect(observation.reason).toContain("without inspectable steps")
    }
  })

  it("observes positive evidence from a recognized automated-review comment", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("/pulls?") && url.includes("state=open")) {
        return new Response(JSON.stringify([{ number: 9 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/issues/9/comments")) {
        return new Response(
          JSON.stringify([
            {
              user: { login: "claude[bot]" },
              body: "**Claude finished**\n\n## Findings\nAll good.\n- [x] Aggregate findings and post review",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const observation = await Effect.runPromise(
      service.observeAutomatedReviewEvidence(repository, "feature/comment", [
        { externalId: "actions-job:1", name: "lint" },
      ]),
    )

    expect(observation).toEqual({
      _tag: "positive",
      kind: "review_comment",
      detail: "Issue comment from claude[bot]",
    })
  })

  it("observes incomplete Automated Review Output from the latest recognized comment body", async () => {
    const incompleteBody = `**Claude finished @berenddeboer's task in 2m 35s** —— [View job](https://github.com/acme/widgets/actions/runs/31549139160)

### Claude is reviewing this PR
- [x] Gather context
- [ ] Aggregate findings and post review
`
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("/pulls?") && url.includes("state=open")) {
        return new Response(JSON.stringify([{ number: 11 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/issues/11/comments")) {
        return new Response(
          JSON.stringify([
            {
              user: { login: "claude[bot]" },
              body: "**Claude finished**\n\n## Findings\nold complete attempt\n- [x] Aggregate findings and post review",
            },
            {
              user: { login: "claude[bot]" },
              body: incompleteBody,
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const observation = await Effect.runPromise(
      service.observeAutomatedReviewEvidence(repository, "feature/incomplete", [
        {
          externalId: "actions-job:400",
          name: "Claude Code Review/claude-review",
        },
      ]),
    )

    expect(observation).toEqual({
      _tag: "incomplete",
      signature: INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE,
      workflowRunId: 31549139160,
      workflowName: "Claude Code Review",
      detail: "Visibly incomplete automated review comment from claude[bot]",
    })
  })

  it("loads only the latest commit status for each context", async () => {
    const service = makeGitHubServiceFromToken("token", async (input) => {
      const url = String(input)
      if (url.includes("api.github.com/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      state: "OPEN",
                      merged: false,
                      headRefOid: "sha-head",
                      baseRefName: "main",
                      mergeable: "MERGEABLE",
                      statusCheckRollup: { state: "FAILURE" },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/check-runs")) {
        return new Response(JSON.stringify({ check_runs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.includes("/statuses")) {
        return new Response(
          JSON.stringify([
            {
              id: 3,
              node_id: "SC_3",
              context: "ci/build",
              state: "failure",
            },
            {
              id: 2,
              node_id: "SC_2",
              context: "ci/build",
              state: "success",
            },
            {
              id: 1,
              node_id: "SC_1",
              context: "ci/deploy",
              state: "success",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("not found", { status: 404, statusText: "Not Found" })
    })

    const status = await Effect.runPromise(
      service.getPullRequestCheckStatus(repository, "branch"),
    )

    expect(status).toMatchObject({
      _tag: "failed",
      terminalChecks: [
        { externalId: "status:SC_1", name: "ci/deploy", outcome: "green" },
        { externalId: "status:SC_3", name: "ci/build", outcome: "red" },
      ],
    })
  })

  it("retries transient GraphQL failures", async () => {
    let attempts = 0
    const service = makeGitHubService({
      query: () => {
        attempts += 1
        if (attempts < 3) {
          return Promise.reject(new Error("temporary outage"))
        }
        return Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  state: "OPEN",
                  merged: false,
                  baseRefName: "main",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: null,
                },
              ],
            },
          },
        }) as never
      },
    })

    expect(
      await Effect.runPromise(
        service.getPullRequestCheckStatus(repository, "branch"),
      ),
    ).toEqual({
      _tag: "no_checks",
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    })
    expect(attempts).toBe(3)
  })

  it("marks a draft PR ready for review and no-ops when already ready", async () => {
    const mutations: unknown[] = []
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDODraft",
                  isDraft: true,
                  state: "OPEN",
                },
              ],
            },
          },
        }) as never,
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          markPullRequestReadyForReview: {
            pullRequest: { isDraft: false },
          },
        }) as never
      },
    })

    await Effect.runPromise(
      service.markPullRequestReadyForReview(repository, "branch"),
    )
    expect(mutations).toHaveLength(1)

    const alreadyReady = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOReady",
                  isDraft: false,
                  state: "OPEN",
                },
              ],
            },
          },
        }) as never,
      mutation: () => {
        throw new Error("mutation should not run for a non-draft PR")
      },
    })

    await Effect.runPromise(
      alreadyReady.markPullRequestReadyForReview(repository, "branch"),
    )
  })

  it("does not retry failed GraphQL mutations", async () => {
    let mutationAttempts = 0
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDODraft",
                  isDraft: true,
                  state: "OPEN",
                },
              ],
            },
          },
        }) as never,
      mutation: () => {
        mutationAttempts += 1
        return Promise.reject(new Error("response lost"))
      },
    })

    await expect(
      Effect.runPromise(
        service.markPullRequestReadyForReview(repository, "branch"),
      ),
    ).rejects.toBeInstanceOf(GitHubRequestError)
    expect(mutationAttempts).toBe(1)
  })

  it("fails when the PR for the branch is missing", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: { pullRequests: { nodes: [] } },
        }) as never,
    })

    const exit = await Effect.runPromise(
      Effect.result(
        service.markPullRequestReadyForReview(repository, "branch"),
      ),
    )
    expect(Result.isFailure(exit)).toBe(true)
    if (Result.isFailure(exit)) {
      expect(exit.failure).toBeInstanceOf(GitHubRequestError)
    }
  })

  it("fails when the PR was closed after its checks passed", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOClosed",
                  isDraft: false,
                  state: "CLOSED",
                },
              ],
            },
          },
        }) as never,
    })

    const result = await Effect.runPromise(
      Effect.result(
        service.markPullRequestReadyForReview(repository, "branch"),
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRequestError)
    }
  })

  it("merges an open PR and no-ops when already merged", async () => {
    const mutations: unknown[] = []
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              ],
            },
          },
        }) as never,
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          mergePullRequest: {
            pullRequest: { merged: true, state: "MERGED" },
          },
        }) as never
      },
    })

    await Effect.runPromise(service.mergePullRequest(repository, "branch"))
    expect(mutations).toHaveLength(1)
    expect(mutations[0]).toMatchObject({
      mergePullRequest: {
        __args: {
          input: {
            pullRequestId: "PR_kwDOOpen",
            expectedHeadOid: "abc123",
            mergeMethod: "SQUASH",
          },
        },
      },
    })

    const alreadyMerged = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOMerged",
                  state: "MERGED",
                  merged: true,
                },
              ],
            },
          },
        }) as never,
      mutation: () => {
        throw new Error("mutation should not run for an already merged PR")
      },
    })

    await Effect.runPromise(
      alreadyMerged.mergePullRequest(repository, "branch"),
    )
  })

  it("returns a human outcome when the PR is closed unmerged", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOClosed",
                  state: "CLOSED",
                  merged: false,
                },
              ],
            },
          },
        }) as never,
    })

    const result = await Effect.runPromise(
      service.mergePullRequest(repository, "branch"),
    )
    expect(result).toMatchObject({
      _tag: "needs_human",
      reason: "closed_unmerged",
    })
  })

  it.each([
    ["an absent check rollup", null],
    ["an EXPECTED required context", { state: "EXPECTED" }],
  ] as const)(
    "returns a missing-check Needs Human outcome for %s",
    async (_description, statusCheckRollup) => {
      const service = makeGitHubService({
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    id: "PR_kwDOOpen",
                    state: "OPEN",
                    merged: false,
                    headRefOid: "abc123",
                    mergeable: "MERGEABLE",
                    statusCheckRollup,
                  },
                ],
              },
            },
          }) as never,
      })

      const result = await Effect.runPromise(
        service.mergePullRequest(repository, "branch"),
      )
      expect(result).toMatchObject({
        _tag: "needs_human",
        reason: "missing_successful_checks",
      })
    },
  )

  it("merges Always when the check rollup is absent", async () => {
    const mutations: unknown[] = []
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: null,
                },
              ],
            },
          },
        }) as never,
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          mergePullRequest: {
            pullRequest: { number: 12, merged: true, state: "MERGED" },
          },
        }) as never
      },
    })

    const result = await Effect.runPromise(
      service.mergePullRequest(repository, "branch", {
        acceptNoChecks: true,
      }),
    )
    expect(result).toEqual({ _tag: "merged", number: 12 })
    expect(mutations).toHaveLength(1)
  })

  it("still returns missing-check Needs Human for Always when a required context is EXPECTED", async () => {
    const mutations: unknown[] = []
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "EXPECTED" },
                },
              ],
            },
          },
        }) as never,
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          mergePullRequest: {
            pullRequest: { merged: true, state: "MERGED" },
          },
        }) as never
      },
    })

    const result = await Effect.runPromise(
      service.mergePullRequest(repository, "branch", {
        acceptNoChecks: true,
      }),
    )
    expect(result).toMatchObject({
      _tag: "needs_human",
      reason: "missing_successful_checks",
    })
    expect(mutations).toHaveLength(0)
  })

  it.each([
    ["non-green checks", "MERGEABLE", "FAILURE", "checks_not_green"],
    ["a conflict", "CONFLICTING", "SUCCESS", "mergeability_changed"],
    ["unknown mergeability", "UNKNOWN", "SUCCESS", "mergeability_changed"],
  ] as const)(
    "returns a revalidation outcome for %s",
    async (_description, mergeable, checkState, reason) => {
      const service = makeGitHubService({
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    id: "PR_kwDOOpen",
                    state: "OPEN",
                    merged: false,
                    headRefOid: "abc123",
                    mergeable,
                    statusCheckRollup: { state: checkState },
                  },
                ],
              },
            },
          }) as never,
      })

      const result = await Effect.runPromise(
        service.mergePullRequest(repository, "branch"),
      )
      expect(result).toMatchObject({ _tag: "revalidation", reason })
    },
  )

  it.each([
    [
      "a changed head",
      {
        state: "OPEN",
        merged: false,
        headRefOid: "def456",
        mergeable: "MERGEABLE",
        statusCheckRollup: { state: "SUCCESS" },
      },
      "revalidation",
      "head_changed",
    ],
    [
      "newly non-green checks",
      {
        state: "OPEN",
        merged: false,
        headRefOid: "abc123",
        mergeable: "MERGEABLE",
        statusCheckRollup: { state: "PENDING" },
      },
      "revalidation",
      "checks_not_green",
    ],
    [
      "changed mergeability",
      {
        state: "OPEN",
        merged: false,
        headRefOid: "abc123",
        mergeable: "CONFLICTING",
        statusCheckRollup: { state: "SUCCESS" },
      },
      "revalidation",
      "mergeability_changed",
    ],
    [
      "an unchanged rejected merge",
      {
        state: "OPEN",
        merged: false,
        headRefOid: "abc123",
        mergeable: "MERGEABLE",
        statusCheckRollup: { state: "SUCCESS" },
      },
      "needs_human",
      "merge_rejected",
    ],
  ] as const)(
    "classifies %s returned by the merge mutation",
    async (_description, pullRequest, tag, reason) => {
      const service = makeGitHubService({
        query: () =>
          Promise.resolve({
            repository: {
              pullRequests: {
                nodes: [
                  {
                    id: "PR_kwDOOpen",
                    state: "OPEN",
                    merged: false,
                    headRefOid: "abc123",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: { state: "SUCCESS" },
                  },
                ],
              },
            },
          }) as never,
        mutation: () =>
          Promise.resolve({ mergePullRequest: { pullRequest } }) as never,
      })

      const result = await Effect.runPromise(
        service.mergePullRequest(repository, "branch"),
      )
      expect(result).toMatchObject({ _tag: tag, reason })
    },
  )

  it.each([
    "At least 1 approving review is required by reviewers with write access.",
    "Waiting on code owner review from acme/reviewers.",
  ])("asks for an independent review when GitHub says: %s", async (message) => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              ],
            },
          },
        }) as never,
      mutation: () => Promise.reject(new GenqlError([{ message }], null)),
    })

    expect(
      await Effect.runPromise(service.mergePullRequest(repository, "branch")),
    ).toMatchObject({
      _tag: "needs_human",
      reason: "merge_rejected",
      message: expect.stringContaining("requires an independent review"),
    })
  })

  it("keeps malformed merge responses as operational failures", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              ],
            },
          },
        }) as never,
      mutation: () => Promise.resolve({ mergePullRequest: null }) as never,
    })

    const result = await Effect.runPromise(
      Effect.result(service.mergePullRequest(repository, "branch")),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRequestError)
    }
  })

  it("revalidates after an expected-head GraphQL rejection", async () => {
    let queries = 0
    const requests: unknown[] = []
    const service = makeGitHubService({
      query: (request) => {
        requests.push(request)
        queries += 1
        return Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: queries === 1 ? "abc123" : "def456",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              ],
            },
          },
        }) as never
      },
      mutation: () =>
        Promise.reject(
          new GenqlError([{ message: "Head branch was modified" }], null),
        ),
    })

    const result = await Effect.runPromise(
      service.mergePullRequest(repository, "branch"),
    )
    expect(result).toMatchObject({
      _tag: "revalidation",
      reason: "head_changed",
    })
    expect(queries).toBe(2)
    expect(requests[1]).toMatchObject({
      repository: {
        pullRequests: {
          __args: { states: ["OPEN", "CLOSED", "MERGED"] },
        },
      },
    })
  })

  it("keeps unrelated GraphQL merge errors operational", async () => {
    let queries = 0
    const service = makeGitHubService({
      query: () => {
        queries += 1
        return Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              ],
            },
          },
        }) as never
      },
      mutation: () =>
        Promise.reject(
          new GenqlError(
            [{ message: "Resource not accessible by personal access token" }],
            null,
          ),
        ),
    })

    const result = await Effect.runPromise(
      Effect.result(service.mergePullRequest(repository, "branch")),
    )
    expect(Result.isFailure(result)).toBe(true)
    expect(queries).toBe(1)
  })

  it("keeps malformed mutation rollups operational", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOOpen",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "abc123",
                  mergeable: "MERGEABLE",
                  statusCheckRollup: { state: "SUCCESS" },
                },
              ],
            },
          },
        }) as never,
      mutation: () =>
        Promise.resolve({
          mergePullRequest: {
            pullRequest: {
              state: "OPEN",
              merged: false,
              headRefOid: "abc123",
              mergeable: "MERGEABLE",
              statusCheckRollup: { state: "BROKEN" },
            },
          },
        }) as never,
    })

    const result = await Effect.runPromise(
      Effect.result(service.mergePullRequest(repository, "branch")),
    )
    expect(Result.isFailure(result)).toBe(true)
  })

  it.each(["complete", "comment"] as const)(
    "posts a marked Issue comment (outcome: %s)",
    async (outcome) => {
      const mutations: unknown[] = []
      const workItemId = "wi-01HXSQK2KG72RRYVWEQH4S83FK"
      const marker = "<!-- ready-for-agent:spec-validation-decision:test -->"
      const summary = "## Findings\n\nNo repository changes were required."
      const comments = [{ body: "unrelated comment" }]
      const service = makeGitHubService({
        query: (request) => {
          const issueSelection = (
            request as {
              repository?: { issue?: { comments?: unknown } }
            }
          ).repository?.issue
          if (issueSelection?.comments !== undefined) {
            return Promise.resolve({
              repository: {
                issue: {
                  comments: {
                    nodes: comments,
                    pageInfo: { endCursor: null, hasNextPage: false },
                  },
                },
              },
            }) as never
          }
          return Promise.resolve({
            repository: {
              issue: {
                id: "I_kwDOOpen",
                state: "OPEN",
              },
            },
          }) as never
        },
        mutation: (request) => {
          mutations.push(request)
          if ((request as { addComment?: unknown }).addComment !== undefined) {
            const body = (
              request as {
                addComment: { __args: { input: { body: string } } }
              }
            ).addComment.__args.input.body
            comments.push({ body })
            return Promise.resolve({
              addComment: {
                commentEdge: { node: { body } },
              },
            }) as never
          }
          return Promise.resolve({
            closeIssue: {
              issue: { state: "CLOSED" },
            },
          }) as never
        },
      })

      if (outcome === "comment") {
        if (!service.ensureIssueComment)
          throw new Error("Missing comment adapter")
        const publish = service.ensureIssueComment(
          repository,
          42,
          marker,
          summary,
        )
        await Effect.runPromise(publish)
        await Effect.runPromise(publish)
        expect(mutations).toHaveLength(1)
        expect(comments[1]?.body).toBe(`${summary}\n\n${marker}`)
        return
      }
      await Effect.runPromise(
        service.ensureIssueCompletedWithSummary(
          repository,
          42,
          workItemId,
          summary,
        ),
      )

      expect(mutations).toHaveLength(2)
      expect(mutations[0]).toMatchObject({
        addComment: {
          __args: {
            input: {
              subjectId: "I_kwDOOpen",
              body: expect.stringContaining(summary),
            },
          },
        },
      })
      const postedBody = (
        mutations[0] as {
          addComment: { __args: { input: { body: string } } }
        }
      ).addComment.__args.input.body
      expect(postedBody).toContain(
        `<!-- ready-for-agent:work-item:${workItemId} -->`,
      )
      expect(mutations[1]).toMatchObject({
        closeIssue: {
          __args: {
            input: {
              issueId: "I_kwDOOpen",
              stateReason: "COMPLETED",
            },
          },
        },
      })
    },
  )

  it("reuses an existing marked comment without posting a duplicate", async () => {
    const mutations: unknown[] = []
    const workItemId = "wi-01HXSQK2KG72RRYVWEQH4S83FK"
    const marker = `<!-- ready-for-agent:work-item:${workItemId} -->`
    const service = makeGitHubService({
      query: (request) => {
        const issueSelection = (
          request as {
            repository?: { issue?: { comments?: unknown } }
          }
        ).repository?.issue
        if (issueSelection?.comments !== undefined) {
          return Promise.resolve({
            repository: {
              issue: {
                comments: {
                  nodes: [{ body: "noise" }, { body: `## Done\n\n${marker}` }],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: {
            issue: {
              id: "I_kwDOOpen",
              state: "OPEN",
            },
          },
        }) as never
      },
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          closeIssue: {
            issue: { state: "CLOSED" },
          },
        }) as never
      },
    })

    await Effect.runPromise(
      service.ensureIssueCompletedWithSummary(
        repository,
        42,
        workItemId,
        "## Summary",
      ),
    )

    expect(mutations).toHaveLength(1)
    expect(mutations[0]).toMatchObject({
      closeIssue: {
        __args: {
          input: {
            issueId: "I_kwDOOpen",
            stateReason: "COMPLETED",
          },
        },
      },
    })
  })

  it("finds a marked comment beyond the first comments page", async () => {
    const mutations: unknown[] = []
    const workItemId = "wi-01HXSQK2KG72RRYVWEQH4S83FK"
    const marker = `<!-- ready-for-agent:work-item:${workItemId} -->`
    let commentPages = 0
    const service = makeGitHubService({
      query: (request) => {
        const issueSelection = (
          request as {
            repository?: {
              issue?: {
                comments?: { __args?: { after?: string } }
              }
            }
          }
        ).repository?.issue
        if (issueSelection?.comments !== undefined) {
          commentPages += 1
          const after = issueSelection.comments.__args?.after
          if (after === null || after === undefined) {
            return Promise.resolve({
              repository: {
                issue: {
                  comments: {
                    nodes: [{ body: "page one only" }],
                    pageInfo: { endCursor: "cursor-1", hasNextPage: true },
                  },
                },
              },
            }) as never
          }
          expect(after).toBe("cursor-1")
          return Promise.resolve({
            repository: {
              issue: {
                comments: {
                  nodes: [{ body: `found on page two ${marker}` }],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: {
            issue: {
              id: "I_kwDOOpen",
              state: "OPEN",
            },
          },
        }) as never
      },
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          closeIssue: {
            issue: { state: "CLOSED" },
          },
        }) as never
      },
    })

    await Effect.runPromise(
      service.ensureIssueCompletedWithSummary(
        repository,
        42,
        workItemId,
        "## Summary",
      ),
    )

    expect(commentPages).toBe(2)
    expect(mutations).toHaveLength(1)
    expect(
      (mutations[0] as { addComment?: unknown }).addComment,
    ).toBeUndefined()
  })

  it("succeeds for an already-closed Issue after ensuring the summary", async () => {
    const mutations: unknown[] = []
    const workItemId = "wi-01HXSQK2KG72RRYVWEQH4S83FK"
    const marker = `<!-- ready-for-agent:work-item:${workItemId} -->`
    const service = makeGitHubService({
      query: (request) => {
        const issueSelection = (
          request as {
            repository?: { issue?: { comments?: unknown } }
          }
        ).repository?.issue
        if (issueSelection?.comments !== undefined) {
          return Promise.resolve({
            repository: {
              issue: {
                comments: {
                  nodes: [{ body: `## Already done\n\n${marker}` }],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: {
            issue: {
              id: "I_kwDOClosed",
              state: "CLOSED",
            },
          },
        }) as never
      },
      mutation: () => {
        throw new Error("mutation should not run for an already-closed Issue")
      },
    })

    await Effect.runPromise(
      service.ensureIssueCompletedWithSummary(
        repository,
        42,
        workItemId,
        "## Summary",
      ),
    )
    expect(mutations).toHaveLength(0)
  })

  it("posts a missing marked summary on an already-closed Issue without re-closing", async () => {
    const mutations: unknown[] = []
    const workItemId = "wi-01HXSQK2KG72RRYVWEQH4S83FK"
    const service = makeGitHubService({
      query: (request) => {
        const issueSelection = (
          request as {
            repository?: { issue?: { comments?: unknown } }
          }
        ).repository?.issue
        if (issueSelection?.comments !== undefined) {
          return Promise.resolve({
            repository: {
              issue: {
                comments: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: {
            issue: {
              id: "I_kwDOClosed",
              state: "CLOSED",
            },
          },
        }) as never
      },
      mutation: (request) => {
        mutations.push(request)
        const body = (
          request as {
            addComment: { __args: { input: { body: string } } }
          }
        ).addComment.__args.input.body
        return Promise.resolve({
          addComment: {
            commentEdge: { node: { body } },
          },
        }) as never
      },
    })

    await Effect.runPromise(
      service.ensureIssueCompletedWithSummary(
        repository,
        42,
        workItemId,
        "## Late summary",
      ),
    )

    expect(mutations).toHaveLength(1)
    expect(mutations[0]).toMatchObject({
      addComment: {
        __args: {
          input: {
            subjectId: "I_kwDOClosed",
          },
        },
      },
    })
  })

  it("retries after comment creation without posting a duplicate comment", async () => {
    const workItemId = "wi-01HXSQK2KG72RRYVWEQH4S83FK"
    const marker = `<!-- ready-for-agent:work-item:${workItemId} -->`
    const summary = "## Findings"
    let posted = false
    const mutations: unknown[] = []

    const makeClient = (
      issueState: "OPEN" | "CLOSED",
    ): GitHubGraphqlClient => ({
      query: (request) => {
        const issueSelection = (
          request as {
            repository?: { issue?: { comments?: unknown } }
          }
        ).repository?.issue
        if (issueSelection?.comments !== undefined) {
          return Promise.resolve({
            repository: {
              issue: {
                comments: {
                  nodes: posted
                    ? [{ body: `${summary}\n\n${marker}` }]
                    : [{ body: "unrelated" }],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: {
            issue: {
              id: "I_kwDOOpen",
              state: issueState,
            },
          },
        }) as never
      },
      mutation: (request) => {
        mutations.push(request)
        if ((request as { addComment?: unknown }).addComment !== undefined) {
          posted = true
          const body = (
            request as {
              addComment: { __args: { input: { body: string } } }
            }
          ).addComment.__args.input.body
          return Promise.resolve({
            addComment: {
              commentEdge: { node: { body } },
            },
          }) as never
        }
        return Promise.reject(new Error("close failed"))
      },
    })

    const first = makeGitHubService(makeClient("OPEN"))
    await expect(
      Effect.runPromise(
        first.ensureIssueCompletedWithSummary(
          repository,
          42,
          workItemId,
          summary,
        ),
      ),
    ).rejects.toBeInstanceOf(GitHubRequestError)

    expect(mutations).toHaveLength(2)
    expect((mutations[0] as { addComment?: unknown }).addComment).toBeDefined()
    expect((mutations[1] as { closeIssue?: unknown }).closeIssue).toBeDefined()

    mutations.length = 0
    const second = makeGitHubService({
      ...makeClient("OPEN"),
      mutation: (request) => {
        mutations.push(request)
        return Promise.resolve({
          closeIssue: {
            issue: { state: "CLOSED" },
          },
        }) as never
      },
    })

    await Effect.runPromise(
      second.ensureIssueCompletedWithSummary(
        repository,
        42,
        workItemId,
        summary,
      ),
    )

    expect(mutations).toHaveLength(1)
    expect(
      (mutations[0] as { addComment?: unknown }).addComment,
    ).toBeUndefined()
    expect(mutations[0]).toMatchObject({
      closeIssue: {
        __args: {
          input: {
            issueId: "I_kwDOOpen",
            stateReason: "COMPLETED",
          },
        },
      },
    })
  })

  it("maps missing Issue and credential failures for completion", async () => {
    const missing = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: { issue: null },
        }) as never,
    })
    const missingResult = await Effect.runPromise(
      Effect.result(
        missing.ensureIssueCompletedWithSummary(
          repository,
          99,
          "wi-01HXSQK2KG72RRYVWEQH4S83FK",
          "## Summary",
        ),
      ),
    )
    expect(Result.isFailure(missingResult)).toBe(true)
    if (Result.isFailure(missingResult)) {
      expect(missingResult.failure).toBeInstanceOf(GitHubRequestError)
    }

    const unavailable = makeGitHubService({
      query: () => Promise.resolve({ repository: null }) as never,
    })
    const unavailableResult = await Effect.runPromise(
      Effect.result(
        unavailable.ensureIssueCompletedWithSummary(
          repository,
          99,
          "wi-01HXSQK2KG72RRYVWEQH4S83FK",
          "## Summary",
        ),
      ),
    )
    expect(unavailableResult).toEqual(
      Result.fail(new GitHubRepositoryUnavailableError(repository)),
    )

    let mutationAttempts = 0
    const failingMutation = makeGitHubService({
      query: (request) => {
        const issueSelection = (
          request as {
            repository?: { issue?: { comments?: unknown } }
          }
        ).repository?.issue
        if (issueSelection?.comments !== undefined) {
          return Promise.resolve({
            repository: {
              issue: {
                comments: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            },
          }) as never
        }
        return Promise.resolve({
          repository: {
            issue: { id: "I_kwDOOpen", state: "OPEN" },
          },
        }) as never
      },
      mutation: () => {
        mutationAttempts += 1
        return Promise.reject(new Error("token rejected"))
      },
    })
    await expect(
      Effect.runPromise(
        failingMutation.ensureIssueCompletedWithSummary(
          repository,
          42,
          "wi-01HXSQK2KG72RRYVWEQH4S83FK",
          "## Summary",
        ),
      ),
    ).rejects.toBeInstanceOf(GitHubRequestError)
    expect(mutationAttempts).toBe(1)
  })

  it("revalidates a PR whose current head checks are not successful", async () => {
    const service = makeGitHubService({
      query: () =>
        Promise.resolve({
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: "PR_kwDOPending",
                  state: "OPEN",
                  merged: false,
                  headRefOid: "new-head",
                  statusCheckRollup: { state: "PENDING" },
                },
              ],
            },
          },
        }) as never,
      mutation: () => {
        throw new Error("mutation should not run for unchecked head")
      },
    })

    const result = await Effect.runPromise(
      service.mergePullRequest(repository, "branch"),
    )
    expect(result).toMatchObject({
      _tag: "revalidation",
      reason: "checks_not_green",
    })
  })

  it("fetches every ready-for-agent page and returns mapped issues by number", async () => {
    const requests: unknown[] = []
    const responses = [
      {
        repository: {
          issues: {
            nodes: [
              {
                number: 9,
                title: "Later issue",
                body: "Later body",
                url: "https://github.com/acme/widgets/issues/9",
                createdAt: "2026-07-09T12:00:00Z",
                state: "OPEN",
                status: { category: { key: "backlog" } },
                parent: {
                  number: 1,
                  url: "https://github.com/acme/widgets/issues/1",
                  state: "OPEN",
                  repository: { nameWithOwner: "acme/widgets" },
                  parent: null,
                },
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [
                    {
                      number: 3,
                      url: "https://github.com/acme/widgets/issues/3",
                      state: "OPEN",
                    },
                    {
                      number: 4,
                      url: "https://github.com/acme/widgets/issues/4",
                      state: "CLOSED",
                    },
                  ],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                closedByPullRequestsReferences: {
                  nodes: [
                    {
                      number: 22,
                      state: "OPEN",
                      merged: false,
                      isDraft: true,
                      repository: { nameWithOwner: "acme/widgets" },
                    },
                  ],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: "page-2", hasNextPage: true },
          },
        },
      },
      {
        repository: {
          issues: {
            nodes: [
              {
                number: 2,
                title: "Earlier issue",
                body: "Earlier body",
                url: "https://github.com/acme/widgets/issues/2",
                createdAt: "2026-07-02T12:00:00Z",
                state: "CLOSED",
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      },
    ]
    const client = {
      query: async (request: unknown) => {
        requests.push(request)
        return responses.shift()
      },
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result.map(({ number }) => number)).toEqual([2, 9])
    expect(result[0]).toEqual({
      number: 2,
      nativeId: "2",
      displayId: "2",
      title: "Earlier issue",
      body: "Earlier body",
      url: "https://github.com/acme/widgets/issues/2",
      createdAt: new Date("2026-07-02T12:00:00Z"),
      state: "CLOSED",
      author: null,
      parent: null,
      parentPosition: null,
      hasChildren: false,
      hierarchySupported: true,
      blockedBy: [],
      closingPullRequests: [],
    })
    expect(result[1]?.isBacklog).toBe(true)
    expect(result[1]?.parent).toEqual({
      number: 1,
      url: "https://github.com/acme/widgets/issues/1",
      nativeId: "1",
      displayId: "1",
      state: "OPEN",
      isReadyLabeled: false,
    })
    expect(result[1]?.blockedBy).toEqual([
      {
        number: 3,
        url: "https://github.com/acme/widgets/issues/3",
        nativeId: "3",
        displayId: "3",
      },
    ])
    expect(result[1]?.closingPullRequests).toEqual([
      {
        number: 22,
        repository: "acme/widgets",
        state: "OPEN",
        isDraft: true,
        sourceBranch: null,
        sourceRepository: null,
      },
    ])
    expect(requests).toHaveLength(2)

    const firstRequest = requests[0] as {
      repository: {
        __args: { owner: string; name: string }
        issues: {
          __args: {
            first: number
            after: string | null
            labels: string[]
            states: string[]
          }
          nodes: Record<string, boolean>
        }
      }
    }
    expect(firstRequest.repository.__args).toEqual(apiRepository)
    expect(firstRequest.repository.issues.__args).toEqual({
      first: 100,
      after: null,
      labels: ["ready-for-agent"],
      states: ["OPEN"],
    })
    expect(firstRequest.repository.issues.nodes).toEqual({
      number: true,
      title: true,
      body: true,
      url: true,
      createdAt: true,
      state: true,
      status: { category: { key: true } },
      labels: {
        __args: { first: 100, after: null },
        nodes: { name: true },
        pageInfo: { endCursor: true, hasNextPage: true },
      },
      author: {
        login: true,
      },
      parent: {
        number: true,
        url: true,
        state: true,
        repository: { nameWithOwner: true },
        parent: {
          number: true,
          url: true,
          repository: { nameWithOwner: true },
        },
      },
      subIssuesSummary: { total: true },
      subIssues: {
        __args: { first: 100 },
        nodes: {
          id: true,
          number: true,
          url: true,
          repository: { nameWithOwner: true },
          subIssuesSummary: { total: true },
        },
        pageInfo: { endCursor: true, hasNextPage: true },
      },
      blockedBy: {
        __args: { first: 100 },
        nodes: { number: true, url: true, state: true },
        pageInfo: { endCursor: true, hasNextPage: true },
      },
      closedByPullRequestsReferences: {
        __args: { first: 100, includeClosedPrs: true },
        nodes: {
          number: true,
          state: true,
          merged: true,
          isDraft: true,
          repository: { nameWithOwner: true },
          headRefName: true,
          headRepository: { nameWithOwner: true },
        },
        pageInfo: { endCursor: true, hasNextPage: true },
      },
    })

    const secondRequest = requests[1] as typeof firstRequest
    expect(secondRequest.repository.issues.__args.after).toBe("page-2")
  })

  it("fetches additional dependency pages only when needed", async () => {
    const requests: unknown[] = []
    const responses = [
      {
        repository: {
          issues: {
            nodes: [
              {
                number: 7,
                title: "Blocked issue",
                body: "Body",
                url: "https://github.com/acme/widgets/issues/7",
                createdAt: "2026-07-07T12:00:00Z",
                state: "OPEN",
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [
                    {
                      number: 5,
                      url: "https://github.com/acme/widgets/issues/5",
                      state: "OPEN",
                    },
                  ],
                  pageInfo: {
                    endCursor: "dependency-page-2",
                    hasNextPage: true,
                  },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      },
      {
        repository: {
          issue: {
            blockedBy: {
              nodes: [
                {
                  number: 2,
                  url: "https://github.com/acme/widgets/issues/2",
                  state: "OPEN",
                },
              ],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      },
    ]
    const client = {
      query: async (request: unknown) => {
        requests.push(request)
        return responses.shift()
      },
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result[0]?.blockedBy.map(({ number }) => number)).toEqual([2, 5])
    expect(requests).toHaveLength(2)
    const dependencyRequest = requests[1] as {
      repository: {
        issue: {
          __args: { number: number }
          blockedBy: { __args: { first: number; after: string } }
        }
      }
    }
    expect(dependencyRequest.repository.issue.__args).toEqual({ number: 7 })
    expect(dependencyRequest.repository.issue.blockedBy.__args).toEqual({
      first: 100,
      after: "dependency-page-2",
    })
  })

  it("fetches every open and closed Issue-closing PR page", async () => {
    const requests: unknown[] = []
    const responses = [
      {
        repository: {
          issues: {
            nodes: [
              {
                number: 7,
                title: "Issue with pull requests",
                body: "Body",
                url: "https://github.com/acme/widgets/issues/7",
                createdAt: "2026-07-07T12:00:00Z",
                state: "OPEN",
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                closedByPullRequestsReferences: {
                  nodes: [
                    {
                      number: 20,
                      state: "CLOSED",
                      merged: false,
                      isDraft: false,
                      repository: { nameWithOwner: "acme/widgets" },
                    },
                  ],
                  pageInfo: {
                    endCursor: "pull-request-page-2",
                    hasNextPage: true,
                  },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      },
      {
        repository: {
          issue: {
            closedByPullRequestsReferences: {
              nodes: [
                {
                  number: 10,
                  state: "CLOSED",
                  merged: true,
                  isDraft: false,
                  repository: { nameWithOwner: "acme/widgets" },
                },
              ],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      },
    ]
    const client = {
      query: async (request: unknown) => {
        requests.push(request)
        return responses.shift()
      },
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result[0]?.closingPullRequests).toEqual([
      {
        number: 10,
        repository: "acme/widgets",
        state: "MERGED",
        isDraft: false,
        sourceBranch: null,
        sourceRepository: null,
      },
      {
        number: 20,
        repository: "acme/widgets",
        state: "CLOSED",
        isDraft: false,
        sourceBranch: null,
        sourceRepository: null,
      },
    ])
    const continuation = requests[1] as {
      repository: {
        issue: {
          closedByPullRequestsReferences: {
            __args: {
              first: number
              after: string
              includeClosedPrs: boolean
            }
          }
        }
      }
    }
    expect(
      continuation.repository.issue.closedByPullRequestsReferences.__args,
    ).toEqual({
      first: 100,
      after: "pull-request-page-2",
      includeClosedPrs: true,
    })
  })

  it("maps Issue-closing PR source branch and fork repository identity", async () => {
    const client = {
      query: async () => ({
        repository: {
          issues: {
            nodes: [
              {
                number: 7,
                title: "Has a fork PR",
                body: "Body",
                url: "https://github.com/acme/widgets/issues/7",
                createdAt: "2026-07-07T12:00:00Z",
                state: "OPEN",
                author: { login: "alice" },
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                closedByPullRequestsReferences: {
                  nodes: [
                    {
                      number: 88,
                      state: "OPEN",
                      merged: false,
                      isDraft: false,
                      repository: { nameWithOwner: "acme/widgets" },
                      headRefName: "rfa/acme-widgets/7/wi-1",
                      headRepository: { nameWithOwner: "alice/widgets" },
                    },
                  ],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result[0]?.closingPullRequests).toEqual([
      {
        number: 88,
        repository: "acme/widgets",
        state: "OPEN",
        isDraft: false,
        sourceBranch: "rfa/acme-widgets/7/wi-1",
        sourceRepository: "alice/widgets",
      },
    ])
  })

  it("marks an entire hierarchy unsupported when an unlabeled child has a child", async () => {
    const child = {
      number: 2,
      title: "Direct child",
      body: "Body",
      url: "https://github.com/acme/widgets/issues/2",
      createdAt: "2026-07-02T12:00:00Z",
      state: "OPEN",
      parent: {
        number: 1,
        url: "https://github.com/acme/widgets/issues/1",
        state: "OPEN",
        repository: { nameWithOwner: "acme/widgets" },
        parent: null,
      },
      subIssuesSummary: { total: 0 },
      subIssues: {
        nodes: [],
        pageInfo: { endCursor: null, hasNextPage: false },
      },
      blockedBy: {
        nodes: [],
        pageInfo: { endCursor: null, hasNextPage: false },
      },
    }
    const client = {
      query: async () => ({
        repository: {
          issues: {
            nodes: [
              {
                number: 1,
                title: "Root",
                body: "Body",
                url: "https://github.com/acme/widgets/issues/1",
                createdAt: "2026-07-01T12:00:00Z",
                state: "OPEN",
                parent: null,
                subIssuesSummary: { total: 1 },
                subIssues: {
                  nodes: [
                    {
                      number: 2,
                      url: "https://github.com/acme/widgets/issues/2",
                      repository: { nameWithOwner: "acme/widgets" },
                      subIssuesSummary: { total: 1 },
                    },
                  ],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
              child,
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result.map(({ hierarchySupported }) => hierarchySupported)).toEqual([
      false,
      false,
    ])
    expect(result.map(({ hasChildren }) => hasChildren)).toEqual([true, false])
    expect(result[1]?.parent?.isReadyLabeled).toBe(true)
    expect(result[1]?.parentPosition).toBe(0)
  })

  it("checks every sub-issue page for cross-Repository relationships", async () => {
    const requests: unknown[] = []
    const responses = [
      {
        repository: {
          issues: {
            nodes: [
              {
                number: 1,
                title: "Root",
                body: "Body",
                url: "https://github.com/acme/widgets/issues/1",
                createdAt: "2026-07-01T12:00:00Z",
                state: "OPEN",
                parent: null,
                subIssuesSummary: { total: 1 },
                subIssues: {
                  nodes: [],
                  pageInfo: {
                    endCursor: "sub-issue-page-2",
                    hasNextPage: true,
                  },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      },
      {
        repository: {
          issue: {
            subIssues: {
              nodes: [
                {
                  number: 2,
                  url: "https://github.com/acme/other/issues/2",
                  repository: { nameWithOwner: "acme/other" },
                  subIssuesSummary: { total: 0 },
                },
              ],
              pageInfo: { endCursor: null, hasNextPage: false },
            },
          },
        },
      },
    ]
    const client = {
      query: async (request: unknown) => {
        requests.push(request)
        return responses.shift()
      },
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result[0]?.hierarchySupported).toBe(false)
    const continuation = requests[1] as {
      repository: {
        issue: {
          subIssues: { __args: { first: number; after: string } }
        }
      }
    }
    expect(continuation.repository.issue.subIssues.__args).toEqual({
      first: 100,
      after: "sub-issue-page-2",
    })
  })

  it("does not mark Todo or unset GitHub Issue statuses as Backlog", async () => {
    const emptyConnection = {
      nodes: [],
      pageInfo: { endCursor: null, hasNextPage: false },
    }
    const client = {
      query: async () => ({
        repository: {
          issues: {
            ...emptyConnection,
            nodes: [{ category: { key: "planned" } }, null].map(
              (status, index) => ({
                number: index + 1,
                title: "Ready issue",
                body: "",
                url: `https://github.com/acme/widgets/issues/${index + 1}`,
                createdAt: "2026-07-01T12:00:00Z",
                state: "OPEN",
                status,
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: emptyConnection,
                blockedBy: emptyConnection,
              }),
            ),
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )
    expect(result.map((issue) => issue.isBacklog)).toEqual([
      undefined,
      undefined,
    ])
  })

  it("fails when the Repository is missing or inaccessible", async () => {
    const client = {
      query: async () => ({ repository: null }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository).pipe(Effect.result),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toEqual(
        new GitHubRepositoryUnavailableError(repository),
      )
    }
  })

  it("wraps GenQL failures as request errors", async () => {
    const cause = new Error("Bad credentials")
    const client = {
      query: async () => Promise.reject(cause),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository).pipe(Effect.result),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRequestError)
      expect(result.failure.cause).toBe(cause)
    }
  })

  it("rejects malformed Issue data before returning a partial result", async () => {
    const client = {
      query: async () => ({
        repository: {
          issues: {
            nodes: [
              {
                number: 1,
                title: "Valid title",
                body: "Valid body",
                url: "not-a-url",
                createdAt: "2026-07-01T12:00:00Z",
                state: "OPEN",
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository).pipe(Effect.result),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRequestError)
      expect(result.failure.message).toContain("invalid Issue data")
    }
  })

  it("wraps malformed sub-issue positions as request errors", async () => {
    const client = {
      query: async () => ({
        repository: {
          issues: {
            nodes: [
              {
                number: 1,
                title: "Root",
                body: "Body",
                url: "https://github.com/acme/widgets/issues/1",
                createdAt: "2026-07-01T12:00:00Z",
                state: "OPEN",
                parent: null,
                subIssuesSummary: { total: 2 },
                subIssues: {
                  nodes: [
                    {
                      number: 2,
                      url: "https://github.com/acme/other/issues/2",
                      repository: { nameWithOwner: "acme/other" },
                      subIssuesSummary: { total: 0 },
                    },
                    {
                      number: "invalid",
                      url: "https://github.com/acme/widgets/issues/3",
                      repository: { nameWithOwner: "acme/widgets" },
                      subIssuesSummary: { total: 0 },
                    },
                  ],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository).pipe(Effect.result),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRequestError)
      expect(result.failure.message).toContain("invalid sub-issue data")
    }
  })

  it("fails when GitHub reports another page without a cursor", async () => {
    const client = {
      query: async () => ({
        repository: {
          issues: {
            nodes: [],
            pageInfo: { endCursor: null, hasNextPage: true },
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository).pipe(Effect.result),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(GitHubRequestError)
      expect(result.failure.message).toContain("omitted the next page cursor")
    }
  })
})

describe("user-facing error formatting", () => {
  const esc = String.fromCharCode(0x1b)
  const csiOpen = `${esc}[`

  it("strips ANSI CSI sequences from Effect-style dumps", () => {
    const colored = `{\n  ${esc}[0m_tag${esc}[2m:${esc}[0m ${esc}[32m"GitHubRequestError"${esc}[0m,\n  ${esc}[0mmessage${esc}[2m:${esc}[0m ${esc}[32m"boom happened"${esc}[0m,\n}`
    expect(stripAnsi(colored).includes(csiOpen)).toBe(false)
    expect(sanitizeUserFacingText(colored)).toBe("boom happened")
    expect(formatUserFacingError(colored, "fallback")).toBe("boom happened")
  })

  it("redacts token-shaped secrets from user-facing text", () => {
    const secret = "ghp_this_must_never_appear_in_user_facing_text"
    expect(sanitizeUserFacingText(`auth failed with ${secret}`)).not.toContain(
      secret,
    )
    expect(sanitizeUserFacingText(`auth failed with ${secret}`)).toContain(
      "[redacted]",
    )
  })

  it("prefers Error.message over inspect dumps", () => {
    const error = new GitHubRequestError({
      message: "Failed to get pull request check status for acme/widgets",
    })
    expect(formatUserFacingError(error, "fallback")).toBe(
      "Failed to get pull request check status for acme/widgets",
    )
  })

  it("includes HTTP status and a short cause from a Forge HTTP error", () => {
    const secret = "ghp_this_must_never_appear_in_user_facing_text"
    const httpCause = Object.assign(
      new Error(`Unauthorized: Bad credentials ${secret}`),
      { statusCode: 401 },
    )
    const error = new GitHubRequestError({
      message: "Failed to merge pull request for acme/widgets:branch",
      cause: httpCause,
      statusCode: 401,
    })

    const flattened = formatUserFacingError(error)
    expect(flattened).toContain(
      "Failed to merge pull request for acme/widgets:branch",
    )
    expect(flattened).toContain("HTTP 401")
    expect(flattened).toContain("Unauthorized")
    expect(flattened).not.toContain(secret)
    expect(flattened).not.toContain("Bad credentials")
  })

  it("lets the operator tell auth, permission, conflict, and transport apart", () => {
    const mergeMessage = "Failed to merge pull request for acme/widgets:branch"
    expect(
      formatUserFacingError(
        new GitHubRequestError({ message: mergeMessage, statusCode: 401 }),
      ),
    ).toContain("HTTP 401")
    expect(
      formatUserFacingError(
        new GitHubRequestError({ message: mergeMessage, statusCode: 403 }),
      ),
    ).toContain("HTTP 403")
    expect(
      formatUserFacingError(
        new GitHubRequestError({ message: mergeMessage, statusCode: 409 }),
      ),
    ).toContain("HTTP 409")

    const transport = new GitHubRequestError({
      message: mergeMessage,
      code: "ENOTFOUND",
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), {
        code: "ENOTFOUND",
      }),
    })
    expect(formatUserFacingError(transport)).toBe(mergeMessage)
    expect(formatUserFacingError(transport)).not.toMatch(/HTTP \d{3}/)
  })

  it("lifts HTTP status out of postcondition diagnostics", () => {
    const flattened = formatUserFacingError({
      _tag: "CreatePrPostconditionError",
      message:
        "No open pull request found for acme/widgets:branch after native attempt and agent fallback",
      diagnostics:
        "createDraftPullRequest failed: Failed to create draft pull request for acme/widgets:branch: HTTP 401 Unauthorized",
    })
    expect(flattened).toContain("HTTP 401")
    expect(flattened).toContain("No open pull request found")
  })

  it("treats 401 and 403 as deterministic Forge auth failures, not 503", () => {
    expect(
      isDeterministicForgeAuthFailure(
        new GitHubRequestError({
          message: "Failed to merge pull request for acme/widgets:branch",
          statusCode: 401,
        }),
      ),
    ).toBe(true)
    expect(
      isDeterministicForgeAuthFailure(
        new GitHubRequestError({
          message: "Failed to merge pull request for acme/widgets:branch",
          statusCode: 403,
        }),
      ),
    ).toBe(true)
    expect(
      isDeterministicForgeAuthFailure(
        new GitHubRequestError({
          message: "Failed to merge pull request for acme/widgets:branch",
          statusCode: 503,
        }),
      ),
    ).toBe(false)
    expect(
      isDeterministicForgeAuthFailure({
        _tag: "CreatePrPostconditionError",
        message: "No open pull request found",
        diagnostics: "createDraftPullRequest failed: HTTP 401 Unauthorized",
      }),
    ).toBe(true)
    expect(isDeterministicForgeAuthHttpStatus(401)).toBe(true)
    expect(isDeterministicForgeAuthHttpStatus(403)).toBe(true)
    expect(isDeterministicForgeAuthHttpStatus(503)).toBe(false)
    const permission = new GitHubRequestError({
      message: "Failed to rerun workflow run for acme/widgets",
      statusCode: 403,
    })
    const unauthorized = new GitHubRequestError({
      message: "Failed to rerun workflow run for acme/widgets",
      statusCode: 401,
    })
    const serverError = new GitHubRequestError({
      message: "Failed to rerun workflow run for acme/widgets",
      statusCode: 502,
    })
    expect(isGitHubRequestError(permission)).toBe(true)
    expect(isGitHubPermissionError(permission)).toBe(true)
    expect(isGitHubPermissionError(unauthorized)).toBe(false)
    expect(isGitHubClientRejection(permission)).toBe(true)
    expect(isGitHubClientRejection(unauthorized)).toBe(true)
    expect(isGitHubClientRejection(serverError)).toBe(false)
    expect(
      extractHttpStatus(
        new GitHubRequestError({
          message: "Failed to merge pull request for acme/widgets:branch",
          statusCode: 503,
        }),
      ),
    ).toBe(503)
  })

  it("does not duplicate an HTTP status already in the message", () => {
    const error = new GitHubRequestError({
      message:
        "Failed to merge pull request 42 for acme/widgets: Azure DevOps returned HTTP 401",
      statusCode: 401,
    })
    const flattened = formatUserFacingError(error)
    expect(flattened.match(/HTTP 401/g)).toEqual(["HTTP 401"])
  })
})

describe("error cause chain", () => {
  it("walks nested causes and surfaces the leaf code", () => {
    const leaf = Object.assign(
      new Error("self-signed certificate in certificate chain"),
      {
        code: "SELF_SIGNED_CERT_IN_CHAIN",
      },
    )
    const transport = new TypeError("fetch failed", { cause: leaf })
    const wrapped = new GitHubRequestError({
      message: "Failed to list Ready-labeled Issues for acme/widgets",
      cause: transport,
      code: "SELF_SIGNED_CERT_IN_CHAIN",
    })

    expect(extractErrorCode(wrapped)).toBe("SELF_SIGNED_CERT_IN_CHAIN")
    expect(extractCauseChain(wrapped)).toEqual([
      {
        name: "GitHubRequestError",
        code: "SELF_SIGNED_CERT_IN_CHAIN",
        message: "Failed to list Ready-labeled Issues for acme/widgets",
      },
      {
        name: "TypeError",
        message: "fetch failed",
      },
      {
        name: "Error",
        code: "SELF_SIGNED_CERT_IN_CHAIN",
        message: "self-signed certificate in certificate chain",
      },
    ])

    const annotations = logErrorAnnotations(wrapped)
    expect(annotations.error).toBe(
      "Failed to list Ready-labeled Issues for acme/widgets",
    )
    expect(annotations.code).toBe("SELF_SIGNED_CERT_IN_CHAIN")
    expect(annotations.causeChain).toHaveLength(3)

    const detail = buildReasonDetail(wrapped)
    expect(detail).not.toBeNull()
    expect(detail?.code).toBe("SELF_SIGNED_CERT_IN_CHAIN")
    expect(JSON.parse(serializeReasonDetail(detail)!)).toEqual(detail)
  })

  it("returns an empty chain for uninformative values", () => {
    expect(extractCauseChain(null)).toEqual([])
    expect(extractCauseChain(undefined)).toEqual([])
    expect(extractErrorCode({})).toBeUndefined()
    expect(buildReasonDetail(null)).toBeNull()
  })

  it("persists a trustworthy provider retryAt on the Step Run reason", () => {
    const retryAt = "2026-08-15T13:00:00.000Z"
    const error = {
      _tag: "AgentBackendExitError",
      classification: "retryable_provider_error",
      retryAt: Date.parse(retryAt),
      message: "rate limited",
    }
    const detail = buildReasonDetail(error)
    expect(detail?.retryAt).toBe(retryAt)
    expect(parseReasonDetail(serializeReasonDetail(detail))).toEqual(detail)
  })

  it("maps Effect TimeoutError to code TIMEOUT", () => {
    const timeout = Object.assign(new Error(), {
      name: "TimeoutError",
      _tag: "TimeoutError",
    })
    expect(extractErrorCode(timeout)).toBe("TIMEOUT")
    expect(extractCauseChain(timeout)).toEqual([
      { name: "TimeoutError", code: "TIMEOUT" },
    ])
  })

  it("derives a cause-chain code from exitCode when code is absent", () => {
    const exitFailure = Object.assign(new Error("model overloaded"), {
      name: "AgentBackendExitError",
      _tag: "AgentBackendExitError",
      exitCode: 1,
    })
    expect(extractErrorCode(exitFailure)).toBe("1")
    expect(extractCauseChain(exitFailure)).toEqual([
      {
        name: "AgentBackendExitError",
        code: "1",
        message: "model overloaded",
      },
    ])
  })

  it("parses a persisted reason_detail blob into the typed cause chain", () => {
    const detail = {
      causeChain: [
        {
          name: "GitHubRequestError",
          code: "SELF_SIGNED_CERT_IN_CHAIN",
          message: "Failed to list Ready-labeled Issues for acme/widgets",
        },
        {
          name: "Error",
          code: "SELF_SIGNED_CERT_IN_CHAIN",
          message: "self-signed certificate in certificate chain",
        },
      ],
      code: "SELF_SIGNED_CERT_IN_CHAIN",
    }

    expect(parseReasonDetail(JSON.stringify(detail))).toEqual(detail)
  })

  it("returns null for missing, empty, or unparseable reason_detail", () => {
    expect(parseReasonDetail(null)).toBeNull()
    expect(parseReasonDetail(undefined)).toBeNull()
    expect(parseReasonDetail("")).toBeNull()
    expect(parseReasonDetail("   ")).toBeNull()
    expect(parseReasonDetail("not-json")).toBeNull()
    expect(parseReasonDetail("[]")).toBeNull()
    expect(parseReasonDetail(JSON.stringify({}))).toBeNull()
  })

  it("re-sanitizes stored link messages on parse", () => {
    const esc = String.fromCharCode(0x1b)
    const parsed = parseReasonDetail(
      JSON.stringify({
        causeChain: [
          {
            name: "Error",
            code: "ENOENT",
            message: `${esc}[31mENOENT: Executable not found in $PATH: "claude"${esc}[0m`,
          },
        ],
        code: "ENOENT",
      }),
    )

    expect(parsed).toEqual({
      causeChain: [
        {
          name: "Error",
          code: "ENOENT",
          message: 'ENOENT: Executable not found in $PATH: "claude"',
        },
      ],
      code: "ENOENT",
    })
  })
})

describe("GitHubService identity and Issue Author", () => {
  it("returns the authenticated viewer login", async () => {
    const client = {
      query: async () => ({
        viewer: { login: "OctoCat" },
      }),
    } as GitHubGraphqlClient

    const login = await Effect.runPromise(
      makeGitHubService(client).getAuthenticatedUserLogin(repository),
    )

    expect(login).toBe("OctoCat")
  })

  it("maps Issue Author login and null/ghost authors", async () => {
    const client = {
      query: async () => ({
        repository: {
          issues: {
            nodes: [
              {
                number: 1,
                title: "Mine",
                body: "body",
                url: "https://github.com/acme/widgets/issues/1",
                createdAt: "2026-07-01T12:00:00Z",
                state: "OPEN",
                author: { login: "octocat" },
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
              {
                number: 2,
                title: "Ghost",
                body: "body",
                url: "https://github.com/acme/widgets/issues/2",
                createdAt: "2026-07-02T12:00:00Z",
                state: "OPEN",
                author: null,
                parent: null,
                subIssuesSummary: { total: 0 },
                subIssues: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
                blockedBy: {
                  nodes: [],
                  pageInfo: { endCursor: null, hasNextPage: false },
                },
              },
            ],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
        },
      }),
    } as GitHubGraphqlClient

    const result = await Effect.runPromise(
      makeGitHubService(client).listReadyIssues(repository),
    )

    expect(result.map(({ number, author }) => ({ number, author }))).toEqual([
      { number: 1, author: "octocat" },
      { number: 2, author: null },
    ])
  })
})

describe("makeGitHubServiceTest", () => {
  it("looks up Repository fixtures case-insensitively and sorts their issues", async () => {
    const layer = makeGitHubServiceTest([
      { repository, issues: [issue(9), issue(2, "CLOSED")] },
    ])

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.listReadyIssues({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "ACME/Widgets",
        })
      }).pipe(Effect.provide(layer)),
    )

    expect(result.map(({ number }) => number)).toEqual([2, 9])
  })

  it("returns a configured request failure", async () => {
    const error = new GitHubRequestError({ message: "Rate limited" })
    const layer = makeGitHubServiceTest([{ repository, error }])

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.listReadyIssues(repository)
      }).pipe(Effect.provide(layer), Effect.result),
    )

    expect(result).toEqual(Result.fail(error))
  })

  it("fails unavailable for a Repository without a fixture", async () => {
    const layer = makeGitHubServiceTest([])

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.listReadyIssues(repository)
      }).pipe(Effect.provide(layer), Effect.result),
    )

    expect(result).toEqual(
      Result.fail(new GitHubRepositoryUnavailableError(repository)),
    )
  })

  it("can succeed or fail a user-attachment upload", async () => {
    const successUrl =
      "https://github.com/user-attachments/assets/11111111-2222-3333-4444-555555555555"
    const successLayer = makeGitHubServiceTest([{ repository, issues: [] }])
    const defaultUrl = await Effect.runPromise(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.uploadUserAttachment(repository, {
          name: "before.png",
          contentType: "image/png",
          filePath: "/tmp/before.png",
        })
      }).pipe(Effect.provide(successLayer)),
    )
    expect(
      defaultUrl.startsWith("https://github.com/user-attachments/assets/"),
    ).toBe(true)

    const uploadError = new GitHubRequestError({
      message: "upload failed",
      statusCode: 404,
    })
    const failureLayer = makeGitHubServiceTest([{ repository, issues: [] }], {
      uploadUserAttachment: () => Effect.fail(uploadError),
    })
    const failed = await Effect.runPromise(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.uploadUserAttachment(repository, {
          name: "before.png",
          contentType: "image/png",
          filePath: "/tmp/before.png",
        })
      }).pipe(Effect.provide(failureLayer), Effect.result),
    )
    expect(failed).toEqual(Result.fail(uploadError))

    const overrideLayer = makeGitHubServiceTest([{ repository, issues: [] }], {
      uploadUserAttachment: () => Effect.succeed(successUrl),
    })
    const overridden = await Effect.runPromise(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.uploadUserAttachment(repository, {
          name: "before.png",
          contentType: "image/png",
          filePath: "/tmp/before.png",
        })
      }).pipe(Effect.provide(overrideLayer)),
    )
    expect(overridden).toBe(successUrl)
  })
})
