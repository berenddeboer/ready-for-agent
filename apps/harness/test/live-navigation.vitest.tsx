// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, test, vi } from "vitest"
import {
  repositoryCardCollapseId,
  writeCardCollapsed,
} from "../src/card-collapse.js"
import {
  RepositoryCards,
  repositoryIssueCardsQuery,
} from "../src/home-page-content.js"
import { refreshLists } from "../src/refresh-lists.js"
import { routeTree } from "../src/routeTree.gen.js"

test("Repos and Pipeline navigation reuses connected streams", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000, retry: false } },
  })
  const subscriptions: string[] = []
  const signals: AbortSignal[] = []
  vi.stubGlobal(
    "fetch",
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body)
      if (body.includes("subscription")) {
        subscriptions.push(body)
        const signal = init?.signal
        if (!signal) throw Error("missing abort signal")
        signals.push(signal)
        return new Response(
          new ReadableStream({
            start(stream) {
              signal.addEventListener("abort", () => stream.close(), {
                once: true,
              })
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      return Response.json({
        data: {
          committedPullRequestsCount: 0,
          repositories: [],
          repositoryCredentials: [],
          config: {},
          agentBackendStatuses: [],
          agentBackends: [],
          models: [],
          addRepositoryCommand: "add",
          directoryPickerAvailable: false,
        },
      })
    },
  )
  client.setQueryData(["repositories"], [])
  const node = document.createElement("div")
  const root = createRoot(node)
  // Mount the real route tree inside the test DOM, without its outer document.
  const shell = Reflect.get(routeTree.options, "shellComponent")
  Reflect.deleteProperty(routeTree.options, "shellComponent")
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/repos"] }),
    context: { queryClient: client },
    isServer: false,
  })
  try {
    await router.load()
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )
    await vi.waitFor(() =>
      expect(node.textContent).toContain("No repositories configured"),
    )
    await vi.waitFor(() => expect(signals).toHaveLength(3))
    for (const to of ["/", "/repos", "/"] as const) {
      await router.navigate({ to })
      await vi.waitFor(() => {
        expect(router.state.matches.at(-1)?.routeId).toBe(to)
        expect(client.isFetching()).toBe(0)
      })
      expect(node.textContent).toContain("No repositories configured")
    }
    expect(subscriptions).toHaveLength(3)
    for (const topic of [
      "repositoriesChanged",
      "repositoryIssuesChanged",
      "repositoryWorkItemsChanged",
    ])
      expect(subscriptions.join(" ")).toContain(topic)

    expect(signals.every((signal) => !signal.aborted)).toBe(true)
  } finally {
    root.unmount()
    Reflect.set(routeTree.options, "shellComponent", shell)
    vi.unstubAllGlobals()
    client.clear()
  }
  expect(signals.every((signal) => signal.aborted)).toBe(true)
})

test.each(["/completed", "/statistics"])(
  "a server change updates the GitHub warning while %s stays open",
  async (path) => {
    const message = "GitHub authentication failed — run gh auth login."
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 30000, retry: false } },
    })
    let authenticationError: string | null = null
    let announce: (() => void) | undefined
    vi.stubGlobal(
      "fetch",
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = String(init?.body)
        if (body.includes("subscription")) {
          return new Response(
            new ReadableStream({
              start(stream) {
                if (body.includes("repositoriesChanged"))
                  announce = () =>
                    stream.enqueue(
                      new TextEncoder().encode(
                        'event: next\ndata: {"data":{"repositoriesChanged":true}}\n\n',
                      ),
                    )
                init?.signal?.addEventListener("abort", () => stream.close(), {
                  once: true,
                })
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        if (body.includes("githubConnection"))
          return Response.json({
            data: {
              githubConnection: {
                authenticationError,
                throttleRetryAtMs: null,
              },
            },
          })
        // Other page data stays pending; the warning must not depend on it.
        return new Promise<Response>(() => {})
      },
    )
    client.setQueryData(["repositories"], [])
    const node = document.createElement("div")
    const root = createRoot(node)
    const shell = Reflect.get(routeTree.options, "shellComponent")
    Reflect.deleteProperty(routeTree.options, "shellComponent")
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [path] }),
      context: { queryClient: client },
      isServer: false,
    })
    try {
      void router.load()
      root.render(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      )
      await vi.waitFor(() => expect(announce).toBeDefined())
      authenticationError = message
      announce?.()
      await vi.waitFor(() => expect(node.textContent).toContain(message))
      authenticationError = null
      announce?.()
      await vi.waitFor(() => expect(node.textContent).not.toContain(message))
    } finally {
      root.unmount()
      Reflect.set(routeTree.options, "shellComponent", shell)
      vi.unstubAllGlobals()
      client.clear()
    }
  },
)

const repositoryFixture = (id: string) => ({
  id,
  projectPath: "acme/widgets",
  localPath: "/repos/widgets",
  forge: "github",
  issueTracker: "github",
  forgeHost: "github.com",
  effectiveAgentBackend: "opencode",
  selectedAgentBackend: null,
  linearProjectId: null,
  linearWorkflowStatuses: [],
  selectedCiGateDefinitions: [],
  mergePolicy: "OFF",
  savedPullRequestCount: 0,
  blockingUnfinishedWorkItemCount: 1,
  credential: { configured: true },
  issuesReconciledAt: new Date().toISOString(),
  ciGate: {
    status: "DISABLED",
    activeIncident: null,
    definitions: [],
    incidentHistory: [],
    activeRepair: null,
  },
})

test("collapsed repositories skip card reads until expansion and keep settings available", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  })
  const id = "repo-1"
  const key = repositoryCardCollapseId(id)
  writeCardCollapsed(key, true)
  const cards = repositoryIssueCardsQuery(id)
  const repository = repositoryFixture(id)
  client.setQueryData(["repositories"], [repository])
  client.setQueryData(["addRepositoryCommand"], "add")
  let reads = 0
  vi.stubGlobal(
    "fetch",
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (String(init?.body).includes("repositoryIssueCards")) {
        reads++
        return Response.json({
          data: {
            repositoryIssueCards: {
              issues: [
                {
                  id: "one",
                  repositoryId: id,
                  title: `Revision ${reads}`,
                  displayId: "1",
                  issueTracker: "github",
                  nativeId: "1",
                  state: "OPEN",
                  issueAuthor: null,
                  parent: null,
                  hasChildren: false,
                  blockedBy: [],
                },
              ],
              workItems: [],
            },
          },
        })
      }
      const payload = {
        data: {
          repositories: [
            {
              ...repository,
              blockingUnfinishedWorkItemCount: 2,
            },
          ],
          repositoryCredentials: [{ repositoryId: id, configured: true }],
          config: {},
          models: [],
          agentBackends: [],
          ciGateCatalog: { definitions: [], error: null },
        },
      }
      const request: unknown = JSON.parse(String(init?.body))
      return Response.json(
        Array.isArray(request) ? request.map(() => payload) : payload,
      )
    },
  )
  const node = document.createElement("div")
  const root = createRoot(node)
  const router = createRouter({
    routeTree: createRootRoute({ component: RepositoryCards }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  })
  const toggle = () =>
    node.querySelector<HTMLButtonElement>(
      "[aria-controls='repository-card-body-repo-1']",
    )
  const waitForCollapsed = () =>
    vi.waitFor(() =>
      expect(toggle()?.getAttribute("aria-expanded")).toBe("false"),
    )
  const invalidate = () => refreshLists(client, ["work-items", id])
  try {
    await router.load()
    const view = (
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    )
    // Before effects restore the saved preference, there is no card data yet.
    const initial = renderToStaticMarkup(view)
    expect(initial).toContain('aria-label="Loading issues"')
    expect(initial).not.toContain("No relevant issues")
    root.render(view)
    await waitForCollapsed()
    expect(node.querySelector('[title="0 open pull requests"]')).not.toBeNull()
    await invalidate()
    expect(reads).toBe(0)
    expect(client.getQueryData(cards.queryKey)).toBeUndefined()
    for (const revision of [1, 2, 3]) {
      toggle()?.click()
      await vi.waitFor(() =>
        expect(node.textContent).toContain(`Revision ${revision}`),
      )
      toggle()?.click()
      await waitForCollapsed()
      // Check re-expansion both with and without a missed notification.
      if (revision === 1) await invalidate()
      expect(reads).toBe(revision)
    }
    node
      .querySelector<HTMLButtonElement>(
        "[aria-label='Actions for acme/widgets']",
      )
      ?.click()
    await vi.waitFor(() =>
      expect(node.querySelector("[role=menuitem]")?.textContent).toBe(
        "Settings",
      ),
    )
    node.querySelector<HTMLButtonElement>("[role=menuitem]")?.click()
    await vi.waitFor(() =>
      expect(node.querySelector("dialog")?.open).toBe(true),
    )
    await vi.waitFor(() => {
      expect(client.getQueryData(["agentBackends"])).toEqual([])
      expect(client.isFetching()).toBe(0)
    })
    await vi.waitFor(() =>
      expect(node.querySelector("dialog")?.textContent).toContain(
        "2 unfinished Work Items",
      ),
    )
    expect(
      node.querySelector<HTMLSelectElement>("[name=selectedAgentBackend]")
        ?.disabled,
    ).toBe(true)
    expect(reads).toBe(3)
  } finally {
    root.unmount()
    vi.unstubAllGlobals()
    client.clear()
    writeCardCollapsed(key, false)
  }
})

test.each([
  ["github", "GitHub", "GitHub token required"],
  ["gitlab", "GitLab", "GitLab authentication required"],
  ["azure-devops", "Azure DevOps", "Azure DevOps authentication required"],
])(
  "%s: an unchecked credential reads as checking, not missing",
  async (forge, name, missing) => {
    const render = async (configured: boolean | null) => {
      const client = new QueryClient()
      client.setQueryData(
        ["repositories"],
        [
          {
            ...repositoryFixture("repo-1"),
            forge,
            credential: {
              configured,
              githubTokenSecretName: "TOKEN",
              githubTokenCreationUrl: "https://example.com/token",
            },
          },
        ],
      )
      client.setQueryData(["addRepositoryCommand"], "add")
      const router = createRouter({
        routeTree: createRootRoute({ component: RepositoryCards }),
        history: createMemoryHistory({ initialEntries: ["/"] }),
        isServer: false,
      })
      await router.load()
      const node = document.createElement("div")
      node.innerHTML = renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      )
      client.clear()
      return {
        text: node.textContent,
        refresh: node.querySelector<HTMLButtonElement>(
          "[aria-label='Refresh issues']",
        ),
      }
    }
    const checking = `Checking ${name} credential`

    const unchecked = await render(null)
    expect(unchecked.text).toContain(checking)
    expect(unchecked.text).not.toContain(missing)
    expect(unchecked.refresh?.disabled).toBe(false)

    const absent = await render(false)
    expect(absent.text).toContain(missing)
    expect(absent.text).not.toContain(checking)
    expect(absent.refresh?.disabled).toBe(true)

    const present = await render(true)
    expect(present.text).not.toContain(missing)
    expect(present.text).not.toContain(checking)
    expect(present.refresh?.disabled).toBe(false)
  },
)
