import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { GitHubRequestError } from "../src/index.js"
import { GenqlError } from "../src/internal/generated/runtime/error.js"
import {
  type GitHubGraphqlClient,
  makeGitHubService,
} from "../src/lib/github-service-live.js"

const repository = {
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/widgets",
}

interface FakeIssue {
  readonly number: number
  state: "OPEN" | "CLOSED"
  labels: string[]
  parent: number | null
  repo: string
  blockedBy: number[]
  closingPullRequests: { number: number; state: string }[]
}

type Selection = { readonly [key: string]: unknown }

const isSelection = (value: unknown): value is Selection =>
  typeof value === "object" && value !== null

/** Answers the real selections with real paging, so sizes are comparable. */
const project = (value: unknown, selection: unknown): unknown => {
  if (!isSelection(selection)) return value
  if (Array.isArray(value)) {
    const args = isSelection(selection.__args) ? selection.__args : {}
    const start = args.after == null ? 0 : Number(args.after)
    const end = start + Number(args.first)
    const hasNextPage = end < value.length
    return {
      nodes: value
        .slice(start, end)
        .map((node) => project(node, selection.nodes)),
      pageInfo: { endCursor: hasNextPage ? String(end) : null, hasNextPage },
    }
  }
  if (!isSelection(value)) return value ?? null
  return Object.fromEntries(
    Object.entries(selection)
      .filter(([key]) => key !== "__args")
      .map(([key, child]) => {
        const field = value[key]
        return [
          key,
          project(typeof field === "function" ? field() : field, child),
        ]
      }),
  )
}

const makeFakeGitHub = () => {
  const issues = new Map<number, FakeIssue>()
  const requests: Selection[] = []
  let bytes = 0
  /** Runs before each answer; may change Issues or replace the answer. */
  let intercept: (request: Selection, index: number) => unknown = () =>
    undefined

  const node = (issue: FakeIssue): Selection => {
    const children = () =>
      [...issues.values()].filter(({ parent }) => parent === issue.number)
    return {
      id: `I_${issue.number}`,
      number: issue.number,
      title: `Issue ${issue.number}`,
      body: `Body ${issue.number} `.repeat(100),
      url: `https://github.com/${issue.repo}/issues/${issue.number}`,
      createdAt: "2026-07-01T00:00:00Z",
      state: issue.state,
      status: null,
      author: { login: "octocat" },
      repository: { nameWithOwner: issue.repo },
      labels: issue.labels.map((name) => ({ name })),
      parent: () => {
        const parent = issues.get(issue.parent ?? 0)
        return parent ? node(parent) : null
      },
      subIssuesSummary: () => ({ total: children().length }),
      subIssues: () => children().map(node),
      blockedBy: () =>
        issue.blockedBy.flatMap((number) => {
          const blocker = issues.get(number)
          return blocker ? [node(blocker)] : []
        }),
      closedByPullRequestsReferences: issue.closingPullRequests.map(
        ({ number, state }) => ({
          number,
          state,
          merged: state === "MERGED",
          isDraft: false,
          repository: { nameWithOwner: "acme/widgets" },
          headRefName: `pr-${number}`,
          headRepository: { nameWithOwner: "acme/widgets" },
        }),
      ),
    }
  }

  const answer = (request: Selection): unknown => {
    if (isSelection(request.nodes) && isSelection(request.nodes.__args)) {
      const ids = request.nodes.__args.ids as readonly string[]
      if (ids.length > 100) throw new Error("GitHub accepts at most 100 ids")
      const selection = request.nodes.on_Issue
      return {
        nodes: ids.map((id) => {
          const issue = issues.get(Number(id.slice(2)))
          return issue ? project(node(issue), selection) : null
        }),
      }
    }
    const selection = request.repository as Selection
    if (isSelection(selection.issue)) {
      const { number } = selection.issue.__args as { number: number }
      const issue = issues.get(number)
      if (issue === undefined) {
        throw new GenqlError(
          [
            {
              type: "NOT_FOUND",
              path: ["repository", "issue"],
              message: `Could not resolve to an Issue with the number of ${number}.`,
            },
          ] as never,
          null,
        )
      }
      return { repository: { issue: project(node(issue), selection.issue) } }
    }
    const args = (selection.issues as Selection).__args as {
      labels: string[]
      states?: string[]
    }
    const listed = [...issues.values()]
      .filter(
        ({ repo, labels, state }) =>
          repo === "acme/widgets" &&
          labels.includes(args.labels[0] ?? "") &&
          (args.states?.includes(state) ?? true),
      )
      .map(node)
    return { repository: { issues: project(listed, selection.issues) } }
  }

  const client = {
    query: async (request: Selection) => {
      const replaced = intercept(request, requests.length)
      requests.push(request)
      const response = replaced ?? answer(request)
      bytes += JSON.stringify(response).length
      return response
    },
  } as unknown as GitHubGraphqlClient

  return {
    client,
    requests,
    get cost() {
      return { requests: requests.length, bytes }
    },
    set intercept(next: typeof intercept) {
      intercept = next
    },
    issue: (number: number): FakeIssue => {
      const issue = issues.get(number)
      if (issue === undefined) throw new Error(`No Issue ${number}`)
      return issue
    },
    add: (number: number, overrides: Partial<FakeIssue> = {}) => {
      issues.set(number, {
        number,
        state: "OPEN",
        labels: ["ready-for-agent"],
        parent: null,
        repo: "acme/widgets",
        blockedBy: [],
        closingPullRequests: [],
        ...overrides,
      })
    },
    discover: (trackedIssueNumbers: readonly number[] = []) =>
      makeGitHubService(client).listReadyIssues(repository, {
        trackedIssueNumbers,
      }),
  }
}

const numbers = (issues: readonly { readonly number: number }[]) =>
  issues.map(({ number }) => number)

const range = (first: number, count: number) =>
  Array.from({ length: count }, (_, index) => first + index)

it.effect("does no extra work for unrelated closed history", () =>
  Effect.gen(function* () {
    const measure = (closedHistory: number) =>
      Effect.gen(function* () {
        const github = makeFakeGitHub()
        github.add(1)
        github.add(2, { blockedBy: [1] })
        github.add(3)
        github.add(4, { parent: 3 })
        github.add(5, { parent: 3, state: "CLOSED" })
        // Closed roots, and children of a closed parent.
        for (const number of range(1_000, closedHistory)) {
          github.add(number, {
            state: "CLOSED",
            parent: number % 2 === 0 ? null : 1_000,
          })
        }
        expect(numbers(yield* github.discover())).toEqual([1, 2, 3, 4, 5])
        return github
      })

    const small = yield* measure(0)
    const large = yield* measure(1_209)
    expect(small.cost.requests).toBe(2)
    expect(large.cost).toEqual(small.cost)

    // The same listing without the state filter is what discovery used to do.
    const listing = ((large.requests[0] ?? {}).repository as Selection)
      .issues as Selection
    const { states, ...unfiltered } = listing.__args as Selection
    expect(states).toEqual(["OPEN"])
    const before = { requests: 0, bytes: 0 }
    let after: string | null = null
    do {
      const page = (yield* Effect.promise(() =>
        large.client.query({
          repository: {
            issues: { ...listing, __args: { ...unfiltered, after } },
          },
        } as never),
      )) as unknown as {
        repository: { issues: { pageInfo: { endCursor: string | null } } }
      }
      before.requests += 1
      before.bytes += JSON.stringify(page).length
      after = page.repository.issues.pageInfo.endCursor
    } while (after !== null)
    expect(before.requests).toBe(13)
    expect(before.bytes).toBeGreaterThan(small.cost.bytes * 100)
  }),
)

it.effect("reads open Issues, children and child batches beyond 100", () =>
  Effect.gen(function* () {
    const github = makeFakeGitHub()
    github.add(1)
    const roots = range(2, 129)
    for (const number of roots) github.add(number)
    const children = range(1_000, 230)
    for (const number of children) {
      github.add(number, { parent: 1, state: "CLOSED" })
    }

    const result = yield* github.discover()

    expect(numbers(result)).toEqual([1, ...roots, ...children])
    expect(
      result
        .filter(({ parent }) => parent !== null)
        .map(({ parentPosition }) => parentPosition),
    ).toEqual(range(0, 230))
    // Two Issue pages, two further child pages, three batches of children.
    expect(github.cost.requests).toBe(7)
  }),
)

it.effect("keeps the facts that decide relevance of a closed child", () =>
  Effect.gen(function* () {
    const github = makeFakeGitHub()
    github.add(1)
    github.add(2, { parent: 1 })
    github.add(3, {
      parent: 1,
      state: "CLOSED",
      labels: ["Ready-For-Agent"],
      blockedBy: [2],
      closingPullRequests: [{ number: 30, state: "MERGED" }],
    })
    github.add(4, { parent: 1, state: "CLOSED", labels: [] })
    github.add(5, { parent: 1, labels: [] })
    github.add(6, {
      parent: 1,
      state: "CLOSED",
      labels: ["ready-for-agent", "spec"],
    })

    const result = yield* github.discover()

    expect(numbers(result)).toEqual([1, 2, 3])
    expect(result[2]).toMatchObject({
      state: "CLOSED",
      author: "octocat",
      parentPosition: 1,
      hierarchySupported: true,
      parent: { number: 1, state: "OPEN", isReadyLabeled: true },
      blockedBy: [{ number: 2 }],
      closingPullRequests: [{ number: 30, state: "MERGED" }],
    })
  }),
)

it.effect("still rejects deep and cross-Repository hierarchies", () =>
  Effect.gen(function* () {
    const github = makeFakeGitHub()
    github.add(1)
    github.add(2, { parent: 1 })
    github.add(3, { parent: 1, state: "CLOSED" })
    github.add(4, { parent: 3, state: "CLOSED", labels: [] })
    github.add(10)
    github.add(11, { parent: 10 })
    github.add(12, { parent: 10, repo: "acme/other" })
    github.add(20)

    const result = yield* github.discover()

    expect(
      result.map(({ number, hierarchySupported }) => [
        number,
        hierarchySupported,
      ]),
    ).toEqual([
      [1, false],
      [2, false],
      [10, false],
      [11, false],
      [20, true],
    ])
    expect(github.cost.requests).toBe(1)
  }),
)

it.effect("converges after state, label and parent changes", () =>
  Effect.gen(function* () {
    const github = makeFakeGitHub()
    github.add(1)
    github.add(2)
    github.add(3, { parent: 1 })
    github.add(4)
    const discover = () => github.discover().pipe(Effect.map(numbers))
    expect(yield* discover()).toEqual([1, 2, 3, 4])

    github.issue(3).state = "CLOSED"
    github.issue(4).state = "CLOSED"
    expect(yield* discover()).toEqual([1, 2, 3])

    github.issue(4).state = "OPEN"
    github.issue(3).parent = 2
    const moved = yield* github.discover()
    expect(numbers(moved)).toEqual([1, 2, 3, 4])
    expect(moved[2]?.parent?.number).toBe(2)

    github.issue(2).labels = []
    expect(yield* discover()).toEqual([1, 4])

    github.issue(2).labels = ["ready-for-agent"]
    github.issue(3).labels = []
    expect(yield* discover()).toEqual([1, 2, 4])

    github.issue(3).labels = ["ready-for-agent"]
    github.issue(2).state = "CLOSED"
    expect(yield* discover()).toEqual([1, 4])

    github.issue(3).state = "OPEN"
    github.issue(3).parent = null
    expect(yield* discover()).toEqual([1, 3, 4])
  }),
)

it.effect("keeps a child that closes while the listing is being read", () =>
  Effect.gen(function* () {
    const github = makeFakeGitHub()
    for (const number of range(1, 100)) github.add(number)
    github.add(101, { parent: 1 })
    github.add(102)
    github.intercept = (_, index) => {
      if (index === 1) github.issue(101).state = "CLOSED"
      return undefined
    }

    expect(numbers(yield* github.discover())).toEqual(range(1, 102))
  }),
)

it.effect("fails instead of returning a partial working set", () =>
  Effect.gen(function* () {
    const failures: readonly [number, unknown][] = [
      [0, { repository: { issues: { nodes: null, pageInfo: {} } } }],
      [0, { repository: { issues: { nodes: [null], pageInfo: {} } } }],
      [1, { repository: { issue: null } }],
      [
        1,
        {
          repository: {
            issue: {
              subIssues: {
                nodes: null,
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        },
      ],
      [2, { nodes: [null] }],
      [3, { nodes: [] }],
      [3, new GenqlError([{ message: "Something went wrong" }] as never, null)],
    ]
    for (const [failAt, response] of failures) {
      const github = makeFakeGitHub()
      github.add(1)
      for (const number of range(2, 150)) {
        github.add(number, { parent: 1, state: "CLOSED" })
      }
      github.intercept = (_, index) => {
        if (index !== failAt) return undefined
        if (response instanceof Error) throw response
        return response
      }
      expect(yield* Effect.flip(github.discover())).toBeInstanceOf(
        GitHubRequestError,
      )
    }
  }),
)

it.effect("reads closed Issues of active Work Items", () =>
  Effect.gen(function* () {
    const github = makeFakeGitHub()
    github.add(1)
    github.add(2, {
      state: "CLOSED",
      closingPullRequests: [{ number: 20, state: "MERGED" }],
    })
    github.add(3, { state: "CLOSED", labels: [] })
    github.add(4, { state: "CLOSED" })

    // 99 was deleted from GitHub; its Work Item must not block discovery.
    const result = yield* github.discover([1, 2, 3, 99])

    expect(numbers(result)).toEqual([1, 2])
    expect(result[1]).toMatchObject({
      state: "CLOSED",
      closingPullRequests: [{ number: 20, state: "MERGED" }],
    })
    expect(github.cost.requests).toBe(4)

    github.intercept = (_, index) => {
      if (index === 5)
        throw new GenqlError([{ message: "Boom" }] as never, null)
      return undefined
    }
    expect(yield* Effect.flip(github.discover([2]))).toBeInstanceOf(
      GitHubRequestError,
    )
  }),
)
