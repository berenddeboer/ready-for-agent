// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  RouterProvider,
  createMemoryHistory,
  createRouter,
} from "@tanstack/react-router"
import { createRoot } from "react-dom/client"
import { expect, test, vi } from "vitest"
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
