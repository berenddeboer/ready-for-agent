import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  useQuery,
} from "@tanstack/react-query"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { Window } from "happy-dom"
import { type ReactNode, act } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { DbService } from "@ready-for-agent/db-service"
import {
  ParentIssueGroup,
  RepositoryIssueCardsView,
  RepositoryIssueRow,
  RepositoryIssuesSkeleton,
  configQuery,
  kanbanStatusQuery,
  repositoriesQuery,
  repositoryIssueCardsQuery,
} from "../src/home-page-content.js"
import { IssueActionsMenu } from "../src/issue-actions-menu.js"
import * as membership from "../src/refresh-repositories-live.js"
import { RepositoryLiveUpdates } from "../src/repository-live-updates.js"
import { issueCardFixture } from "./repository-issue-cards-fixture.js"
import { afterEach, describe, expect, spyOn, test } from "bun:test"

const INSTALLED_GLOBAL_KEYS = [
  "window",
  "document",
  "Event",
  "HTMLElement",
  "Element",
  "Node",
  "DocumentFragment",
  "SVGElement",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
] as const

const installDom = () => {
  const previous = new Map<string, { had: boolean; value: unknown }>()
  const g = globalThis as unknown as Record<string, unknown>
  for (const key of INSTALLED_GLOBAL_KEYS) {
    previous.set(key, { had: Object.hasOwn(g, key), value: g[key] })
  }
  const happyWindow = new Window({ url: "https://localhost/" })
  g.window = happyWindow
  g.document = happyWindow.document
  g.Event = happyWindow.Event
  g.HTMLElement = happyWindow.HTMLElement
  g.Element = happyWindow.Element
  g.Node = happyWindow.Node
  g.DocumentFragment = happyWindow.DocumentFragment
  g.SVGElement = happyWindow.SVGElement
  g.navigator = happyWindow.navigator
  g.IS_REACT_ACT_ENVIRONMENT = true
  return {
    document: happyWindow.document as unknown as Document,
    fire: (target: EventTarget, type: string) => {
      target.dispatchEvent(
        new happyWindow.Event(type, {
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      )
    },
    restore: async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      })
      happyWindow.close()
      for (const key of INSTALLED_GLOBAL_KEYS) {
        const prior = previous.get(key)
        if (prior === undefined) continue
        if (prior.had) {
          g[key] = prior.value
        } else {
          delete g[key]
        }
      }
    },
  }
}

function actionsSettled(client: QueryClient) {
  const settled = Promise.withResolvers<void>()
  const unsubscribe = client.getMutationCache().subscribe((event) => {
    if (
      event.type === "updated" &&
      event.action.type === "success" &&
      client.isMutating() === 0
    ) {
      unsubscribe()
      settled.resolve()
    }
  })
  return settled.promise
}

function ObservedCards({
  repository,
  cards,
}: {
  repository: Awaited<ReturnType<typeof repositoriesQuery.queryFn>>[number]
  cards: ReturnType<typeof repositoryIssueCardsQuery>
}) {
  return (
    <RepositoryIssueCardsView
      repository={repository}
      cards={useQuery(cards)}
      onOpenSession={() => undefined}
    />
  )
}

const defaultProps = {
  displayId: "1034",
  issueId: "issue-1034",
  repositoryId: "repo-1034",
  implementPending: false,
  canImplementCiRepair: false,
  onImplementNow: () => undefined,
  onImplementCiRepair: () => undefined,
  onImplementWith: () => undefined,
  onImplementLocally: () => undefined,
  onImplementRemotely: null,
  onQueue: () => undefined,
}

test("a failed first Issues read replaces loading feedback while retrying", async () => {
  const client = new QueryClient()
  const observer = new QueryObserver(client, {
    ...repositoryIssueCardsQuery("r"),
    queryFn: async () => {
      throw new Error("offline")
    },
  })
  const feedback = () =>
    renderToStaticMarkup(
      <RepositoryIssuesSkeleton
        failed={observer.getCurrentResult().errorUpdateCount > 0}
      />,
    )
  const stop = observer.subscribe(() => {})
  try {
    expect(feedback()).toContain("Loading issues")
    await observer.refetch({ cancelRefetch: false })
    expect(feedback()).toContain('role="alert"')
    expect(feedback()).toContain("Retrying automatically")
    expect(feedback()).not.toContain("Loading issues")
  } finally {
    stop()
    client.clear()
  }
})

describe("IssueActionsMenu", () => {
  test("actionable Issues offer Implement now, Implement with..., Build only in that order", () => {
    const html = renderToStaticMarkup(
      <IssueActionsMenu {...defaultProps} canImplement canQueue={false} />,
    )
    expect(html).toContain('aria-label="Actions for issue #1034"')
    expect(html).toContain('aria-haspopup="menu"')
    expect(html).not.toContain("Implement now")
    expect(html).not.toContain("Queue")
  })

  test("blocked Issues show Queue only", () => {
    const html = renderToStaticMarkup(
      <IssueActionsMenu {...defaultProps} canImplement={false} canQueue />,
    )
    expect(html).toContain('aria-label="Actions for issue #1034"')
    expect(html).not.toContain("Implement now")
    expect(html).not.toContain("Implement with...")
    expect(html).not.toContain("Build only")
    expect(html).not.toContain("Queue")
  })

  test("hides the kebab when the Issue is not actionable and cannot be queued", () => {
    const html = renderToStaticMarkup(
      <IssueActionsMenu
        {...defaultProps}
        canImplement={false}
        canQueue={false}
      />,
    )
    expect(html).toBe("")
  })
})

describe("IssueActionsMenu interaction", () => {
  let restore: (() => Promise<void>) | undefined
  let container: HTMLElement | undefined
  let root: ReturnType<typeof createRoot> | undefined
  let fireEvent: ((target: EventTarget, type: string) => void) | undefined

  afterEach(async () => {
    if (root !== undefined && container !== undefined) {
      await act(async () => root?.unmount())
    }
    await restore?.()
    restore = undefined
    container = undefined
    root = undefined
    fireEvent = undefined
  })

  const render = (tree: ReactNode) => {
    const installed = installDom()
    restore = installed.restore
    fireEvent = installed.fire
    container = installed.document.createElement("div")
    installed.document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root?.render(tree)
    })
    return container
  }

  const fire = (target: EventTarget | null, type: string) => {
    if (target === null || fireEvent === undefined) {
      throw new Error("missing event target")
    }
    fireEvent(target, type)
  }

  test("a recovered subscription starts without the previous outage warning after Completed", async () => {
    const client = new QueryClient()
    const responses = Promise.withResolvers<Response>()
    const fetchSpy = spyOn(globalThis, "fetch").mockReturnValue(
      responses.promise,
    )
    const follow = membership.followRepositoryMembershipLive
    const warned = Promise.withResolvers<void>()
    const connected = Promise.withResolvers<void>()
    let healthy = false
    const follower = spyOn(
      membership,
      "followRepositoryMembershipLive",
    ).mockImplementation((options) =>
      follow({
        ...options,
        repositoriesQuery: {
          ...options.repositoriesQuery,
          queryFn: async () => [],
        },
        warningGraceMs: 0,
        onLiveUpdatesUnavailable: (value) => {
          options.onLiveUpdatesUnavailable?.(value)
          if (value) warned.resolve()
        },
        stream: async ({ signal, onConnected }) => {
          if (healthy) {
            await onConnected()
            connected.resolve()
          }
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          )
          return undefined
        },
      }),
    )
    const view = (enabled: boolean) => (
      <QueryClientProvider client={client}>
        <RepositoryLiveUpdates enabled={enabled}>
          {enabled ? "Pipeline" : "Completed"}
        </RepositoryLiveUpdates>
      </QueryClientProvider>
    )
    try {
      const node = render(view(true))
      await act(async () => {
        await warned.promise
      })
      expect(node.textContent).toContain(
        membership.LIVE_UPDATES_UNAVAILABLE_MESSAGE,
      )
      act(() => root?.render(view(false)))
      healthy = true
      act(() => root?.render(view(true)))
      await connected.promise
      expect(node.textContent).toBe("Pipeline")
    } finally {
      act(() => root?.render(null))
      responses.resolve(new Response(null, { status: 503 }))
      follower.mockRestore()
      fetchSpy.mockRestore()
      client.clear()
    }
  })

  const repositoryId = "repo-1"
  const issue = {
    id: "issue-1",
    repositoryId,
    issueNumber: 1,
    issueTracker: "github",
    nativeId: "1",
    displayId: "1",
    title: "Test",
    url: "",
    state: "OPEN" as const,
    issueAuthor: null,
    parent: null,
    hasChildren: false,
    blockedBy: [],
  }
  const repositoryData = {
    id: repositoryId,
    forge: "github",
    issueTracker: "github",
    effectiveAgentBackend: "opencode",
    mergePolicy: "OFF",
    ciGate: { status: "OPEN" },
  }
  const repositoryResponse = () =>
    Response.json({
      data: {
        repositories: [repositoryData],
        repositoryCredentials: [{ repositoryId }],
      },
    })

  test("each pending start shows one status on its row, even with hidden controls", async () => {
    const client = new QueryClient()
    const request = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      repositoryResponse(),
    )
    try {
      const [repository] = await repositoriesQuery.queryFn()
      if (!repository) throw new Error("Missing test repository")
      const parent = {
        ...issue,
        id: "parent",
        nativeId: "2",
        displayId: "2",
        issueNumber: 2,
        hasChildren: true,
      }
      const renderGroup = (hidden: boolean) =>
        renderToStaticMarkup(
          <QueryClientProvider client={client}>
            <ParentIssueGroup
              parent={parent}
              repository={repository}
              childIssues={[issue]}
              closedChildren={0}
              workItems={[]}
              startPending={hidden}
              onOpenSession={() => undefined}
            />
          </QueryClientProvider>,
        )
      for (const [target, action] of [
        [parent, "implementAll"],
        [parent, "implementWith"],
        [issue, "implementNow"],
        [issue, "implementWith"],
        [issue, "implementLocally"],
        [issue, "implementRemotely"],
        [issue, "queueIssue"],
        [issue, "implementCiRepair"],
      ] as const) {
        const mutationKey = [
          "issue-action",
          repositoryId,
          target.issueTracker,
          target.nativeId,
          action,
        ]
        const mutation = client
          .getMutationCache()
          .build(client, { mutationKey, mutationFn: async () => undefined })
        const pending = mutation.execute(undefined)
        for (const hidden of [false, true]) {
          const html = renderGroup(hidden)
          expect(html.match(/Starting\.\.\./g)).toHaveLength(1)
          expect(html.split("</summary>")[target === parent ? 0 : 1]).toContain(
            '<span role="status">Starting...</span>',
          )
        }
        await pending
        expect(renderGroup(false)).not.toContain("Starting...")
      }
    } finally {
      request.mockRestore()
      client.clear()
    }
  })

  for (const action of ["Implement", "Queue", "Implement all"] as const) {
    test(`${action} stays pending until Repos reads the updated cards`, async () => {
      const fixture = await issueCardFixture()
      const client = new QueryClient({
        defaultOptions: { queries: { staleTime: 30_000 } },
      })
      const fetchSpy = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(repositoryResponse())
        .mockImplementation(fixture.fetch)
      try {
        const [repository] = await repositoriesQuery.queryFn()
        if (!repository) throw new Error("Missing repository")
        const cards = repositoryIssueCardsQuery(fixture.repositoryId)
        const initial = await client.fetchQuery(cards)
        const reading = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const node = render(
          <QueryClientProvider client={client}>
            <ObservedCards
              repository={{ ...repository, id: fixture.repositoryId }}
              cards={{
                ...cards,
                queryFn: async () => {
                  reading.resolve()
                  await resume.promise
                  return cards.queryFn()
                },
              }}
            />
          </QueryClientProvider>,
        )
        const implement = () =>
          node.querySelector("[aria-label='Implement issue #1']")
        const queueMenu = () =>
          node.querySelector("[aria-label='Actions for issue #2']")
        const parent = () =>
          node.querySelector("[aria-label='Actions for parent issue #10']")
        expect(implement()).not.toBeNull()
        expect(queueMenu()).not.toBeNull()
        // #3 displays its latest attempt, while its older Needs Human
        // attempt still prevents another start. #4 has a retryable failure.
        expect(node.textContent).toContain("latest-session")
        expect(node.textContent).not.toContain("session-3")
        for (const n of [3, 4]) {
          expect(
            node.querySelector(`[aria-label='Implement issue #${n}']`),
          ).toBeNull()
        }
        if (action !== "Implement") {
          act(() => fire(action === "Queue" ? queueMenu() : parent(), "click"))
        }
        const target =
          action === "Implement"
            ? implement()
            : node.querySelector("[role='menuitem']")
        expect(target?.textContent).toContain(action)
        const settled = actionsSettled(client)
        await act(async () => {
          fire(target, "click")
          await reading.promise
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        })
        expect(client.isMutating()).toBe(1)
        expect(client.getQueryData(cards.queryKey)).toEqual(initial)
        expect(node.textContent).toContain("Starting...")
        expect(implement()).toBeNull()
        expect(queueMenu()).toBeNull()
        expect(parent()).toBeNull()
        await act(async () => {
          resume.resolve()
          await settled
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        })
        expect(node.textContent).not.toContain("Starting...")
        if (action !== "Queue") expect(node.textContent).toContain("Queued")
        if (action !== "Implement") {
          expect(node.textContent).toContain("Waiting for blockers")
        }
        expect(implement() === null).toBe(action !== "Queue")
        expect(queueMenu() === null).toBe(action !== "Implement")
        expect(node.textContent).toContain("latest-session")
      } finally {
        act(() => root?.render(null))
        fetchSpy.mockRestore()
        client.clear()
        await fixture.runtime.dispose()
      }
    })
  }

  test("a failed follow-up shows stale cards and background retries leave actions available", async () => {
    const fixture = await issueCardFixture()
    const { repositoryId } = fixture
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000 } },
    })
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(repositoryResponse())
      .mockImplementation(fixture.fetch)
    try {
      const [repository] = await repositoriesQuery.queryFn()
      if (!repository) throw new Error("Missing repository")
      const cards = repositoryIssueCardsQuery(repositoryId)
      const initial = await client.fetchQuery(cards)
      const retry = Promise.withResolvers<typeof initial>()
      let attempts = 0
      const node = render(
        <QueryClientProvider client={client}>
          <ObservedCards
            repository={{ ...repository, id: repositoryId }}
            cards={{
              ...cards,
              queryFn: async () => {
                if (++attempts === 1) throw new Error("offline")
                return retry.promise
              },
            }}
          />
        </QueryClientProvider>,
      )
      const expectControls = () => {
        for (const label of [
          "Implement issue #1",
          "Actions for issue #2",
          "Actions for parent issue #10",
        ]) {
          expect(node.querySelector(`[aria-label='${label}']`)).not.toBeNull()
        }
        expect(
          node.querySelector("[aria-label='Implement issue #3']"),
        ).toBeNull()
        expect(node.textContent).toContain("latest-session")
      }
      expectControls()
      const settled = actionsSettled(client)
      await act(async () => {
        fire(node.querySelector("[aria-label='Implement issue #1']"), "click")
        await settled
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      })
      expect(node.querySelector("[role='status']")?.textContent).toContain(
        "Could not refresh issues",
      )
      expect(node.textContent).toContain("retrying automatically")
      expectControls()
      await act(async () => {
        void client.refetchQueries({ queryKey: cards.queryKey })
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      })
      expectControls()
      await act(async () => {
        retry.resolve(await cards.queryFn())
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      })
      expect(node.querySelector("[aria-label='Implement issue #1']")).toBeNull()
      expect(node.textContent).toContain("Queued")
      expect(node.textContent).not.toContain("Could not refresh issues")
    } finally {
      act(() => root?.render(null))
      fetchSpy.mockRestore()
      client.clear()
      await fixture.runtime.dispose()
    }
  })

  test("a successful start with no cached cards shows a retry alert if the read fails", async () => {
    const client = new QueryClient()
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(repositoryResponse())
      .mockResolvedValueOnce(
        Response.json({ data: { implementNow: { id: "wi-1" } } }),
      )
      .mockRejectedValue(new Error("offline"))
    try {
      const [repository] = await repositoriesQuery.queryFn()
      if (!repository) throw new Error("Missing test repository")
      // Render the Issue independently so the follow-up has no cached snapshot.
      const node = render(
        <QueryClientProvider client={client}>
          <RepositoryIssueRow
            issue={issue}
            repository={repository}
            workItems={[]}
            startPending={false}
            onOpenSession={() => undefined}
          />
        </QueryClientProvider>,
      )
      const settled = actionsSettled(client)
      await act(async () => {
        fire(node.querySelector("[aria-label='Implement issue #1']"), "click")
        await settled
      })
      const cards = repositoryIssueCardsQuery(repositoryId)
      expect(client.getQueryState(cards.queryKey)?.status).toBe("error")
      act(() =>
        root?.render(
          <QueryClientProvider client={client}>
            <RepositoryIssueCardsView
              repository={repository}
              cards={new QueryObserver(client, cards).getCurrentResult()}
              onOpenSession={() => undefined}
            />
          </QueryClientProvider>,
        ),
      )
      expect(node.querySelector('[role="alert"]')?.textContent).toContain(
        "Retrying automatically",
      )
      expect(node.textContent).not.toContain("Showing saved results")
      expect(node.querySelector("[aria-label='Implement issue #1']")).toBeNull()
    } finally {
      act(() => root?.render(null))
      fetchSpy.mockRestore()
      client.clear()
    }
  })

  for (const succeeds of [true, false]) {
    test(
      succeeds
        ? "successful Implement awaits the cards after leaving Repos and invalidates the board"
        : "Implement pending and error feedback survive navigation",
      async () => {
        const client = new QueryClient({
          defaultOptions: { queries: { staleTime: 30000, retry: false } },
        })
        const workItem = {
          id: "wi-1",
          repositoryId,
          status: "QUEUED",
        }
        const board = kanbanStatusQuery(repositoryId)

        const mutation = Promise.withResolvers<Response>()
        const fetchSpy = spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(repositoryResponse())
          .mockReturnValueOnce(mutation.promise)
        try {
          const [repository] = await repositoriesQuery.queryFn()
          if (!repository) throw new Error("Missing test repository")
          client.setQueryData(board.queryKey, { repositoryId: null, lanes: [] })
          const initialData = { issues: [issue], workItems: [] }
          const list = Promise.withResolvers<typeof initialData>()
          const reading = Promise.withResolvers<void>()
          const listKey = repositoryIssueCardsQuery(repositoryId).queryKey
          const observer = new QueryObserver(client, {
            queryKey: listKey,
            initialData,
            queryFn: () => {
              reading.resolve()
              return list.promise
            },
          })
          const stopList = observer.subscribe(() => {})

          const row = (blocked = false) => (
            <QueryClientProvider client={client}>
              <RepositoryIssueRow
                repository={repository}
                workItems={[]}
                startPending={false}
                onOpenSession={() => undefined}
                issue={
                  blocked
                    ? {
                        ...issue,
                        blockedBy: [
                          {
                            issueNumber: 2,
                            issueUrl: "/2",
                            nativeId: "2",
                            displayId: "2",
                          },
                        ],
                      }
                    : issue
                }
              />
            </QueryClientProvider>
          )
          const node = render(row())
          const settled = new Promise<string>((resolve) => {
            client.getMutationCache().subscribe((event) => {
              if (
                event.type === "updated" &&
                ["success", "error"].includes(event.action.type)
              ) {
                resolve(event.action.type)
              }
            })
          })
          act(() =>
            fire(node.querySelector("button[aria-haspopup='menu']"), "click"),
          )
          await act(async () => {
            fire(
              node.querySelectorAll("[role='menuitem']").item(succeeds ? 0 : 2),
              "click",
            )
            // TanStack batches observer notifications into the next task.
            await new Promise<void>((resolve) => setTimeout(resolve, 0))
          })
          act(() => root?.render(null))
          // Leaving Repos also removes the last observer of its cards.
          stopList()
          if (succeeds) {
            act(() => root?.render(row(true)))
            const button = node.querySelector(
              "[aria-label='Implement issue #1']",
            )
            expect(button).toBeNull()
            expect(node.querySelector("[role='status']")?.textContent).toBe(
              "Starting...",
            )
            act(() => root?.render(null))
          } else {
            act(() => root?.render(row()))
            act(() =>
              fire(node.querySelector("button[aria-haspopup='menu']"), "click"),
            )
            expect(
              node.querySelector("[role='menuitem']")?.hasAttribute("disabled"),
            ).toBe(true)

            expect(
              node.querySelector("[aria-label='Implement issue #1']")
                ?.textContent,
            ).toBe("Implement")
            expect(node.querySelector("[role='status']")?.textContent).toBe(
              "Starting...",
            )
            expect(
              node.querySelectorAll("[role='menuitem']").item(2).textContent,
            ).toBe("Build only")
            act(() => root?.render(null))
          }
          mutation.resolve(
            Response.json(
              succeeds
                ? { data: { implementNow: workItem } }
                : { errors: [{ message: "Rejected" }] },
            ),
          )
          if (succeeds) {
            await Promise.race([reading.promise, settled])
            expect(client.isMutating()).toBe(1)
            act(() => root?.render(row(true)))
            expect(node.querySelector("[role='status']")?.textContent).toBe(
              "Starting...",
            )
            expect(
              node.querySelector("[aria-label='Implement issue #1']"),
            ).toBeNull()
            act(() => root?.render(null))
            expect(client.getQueryState(board.queryKey)?.isInvalidated).toBe(
              true,
            )
            expect(client.getQueryState(listKey)?.fetchStatus).toBe("fetching")
            list.resolve(initialData)
            expect(await settled).toBe("success")
          } else {
            expect(await settled).toBe("error")
            act(() => root?.render(row()))
            expect(node.querySelector('[role="alert"]')?.textContent).toContain(
              "Rejected",
            )
            fetchSpy.mockResolvedValue(
              Response.json({ errors: [{ message: "Catalog offline" }] }),
            )
            act(() =>
              fire(node.querySelector("button[aria-haspopup='menu']"), "click"),
            )
            act(() =>
              fire(node.querySelectorAll("[role='menuitem']").item(1), "click"),
            )
            const cancel = Array.from(
              node.querySelectorAll("dialog button"),
            ).find((button) => button.textContent === "Cancel")
            act(() => fire(cancel ?? null, "click"))
            expect(node.querySelector("dialog")).toBeNull()
            expect(node.textContent).not.toContain("Rejected")
            act(() => root?.render(null))
          }
        } finally {
          fetchSpy.mockRestore()
          client.clear()
        }
      },
    )
  }

  describe("Implement remotely", () => {
    const missingBootstrap = "Declare a bootstrap task in the root mise.toml."
    const configureRemote = Effect.gen(function* () {
      const db = yield* DbService
      yield* db.updateConfig({
        ...(yield* db.getConfig),
        remoteExecution: {
          profile: "runtime",
          region: "ap-southeast-2",
          architecture: "ARM_64",
          memoryMiB: 4096,
          lifetimeSeconds: 28_800,
        },
      })
    })
    const setTracker = (tracker: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE repository SET issue_tracker = ${tracker}`
        yield* sql`UPDATE issue SET issue_tracker = ${tracker}`
      })
    const setBackends = (harness: string, repository: string | null) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE config SET selected_agent_backend = ${harness}`
        yield* sql`UPDATE repository SET selected_agent_backend = ${repository}`
      })
    const pause = () =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

    /** Issue #1 on Repos, read from the real API. */
    const openRepos = async (
      configure: Effect.Effect<
        unknown,
        unknown,
        DbService | SqlClient.SqlClient
      >,
      experimental = true,
    ) => {
      const fixture = await issueCardFixture({ experimental })
      const client = new QueryClient()
      await fixture.runtime.runPromise(configure)
      const requests: string[] = []
      /** Holds the next remote start until resolved. */
      const gate: { hold: Promise<void> | null; hangCheck: boolean } = {
        hold: null,
        hangCheck: false,
      }
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async (url: RequestInfo | URL, init?: RequestInit) => {
            const body = String(init?.body)
            for (const field of ["remoteExecutionProblem", "implementRemotely"])
              if (body.includes(field)) requests.push(field)
            if (body.includes("implementRemotely")) await gate.hold
            if (gate.hangCheck && body.includes("remoteExecutionProblem"))
              await new Promise((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () =>
                  reject(new Error("timed out")),
                )
              })
            return fixture.fetch(url, init)
          },
          { preconnect: fetch.preconnect },
        ),
      )
      const cards = repositoryIssueCardsQuery(fixture.repositoryId)
      const [repositories] = await Promise.all([
        repositoriesQuery.queryFn(),
        client.fetchQuery(configQuery),
        client.fetchQuery(cards),
      ])
      const repository = repositories.find(
        ({ id }) => id === fixture.repositoryId,
      )
      if (!repository) throw new Error("Missing repository")
      const node = render(
        <QueryClientProvider client={client}>
          <ObservedCards repository={repository} cards={cards} />
        </QueryClientProvider>,
      )
      const toggleMenu = () =>
        act(() =>
          fire(
            node.querySelector("[aria-label='Actions for issue #1']"),
            "click",
          ),
        )
      const items = () => [
        ...node.querySelectorAll<HTMLButtonElement>("[role='menuitem']"),
      ]
      return {
        fixture,
        client,
        node,
        requests,
        gate,
        toggleMenu,
        items,
        remoteItem: () => {
          const item = items().find(
            ({ textContent }) => textContent === "Implement remotely",
          )
          if (!item) throw new Error("Implement remotely is not offered")
          return item
        },
        /** Remote flag of each unfinished Work Item of Issue #1. */
        started: async () =>
          (await client.fetchQuery({ ...cards, staleTime: 0 })).workItems
            .filter(
              ({ issueNumber, isTerminal, issueSource }) =>
                issueNumber === 1 &&
                !isTerminal &&
                issueSource?.tracker === "github",
            )
            .map(({ remote }) => remote),
        close: async () => {
          act(() => root?.render(null))
          fetchSpy.mockRestore()
          client.clear()
          await fixture.runtime.dispose()
        },
      }
    }

    for (const { name, configure, experimental, offered } of [
      { name: "without settings", configure: Effect.void, offered: false },
      {
        name: "without --experimental, even when configured",
        configure: configureRemote,
        experimental: false,
        offered: false,
      },
      {
        name: "for a GitHub Repository tracked in Linear",
        configure: Effect.andThen(configureRemote, setTracker("linear")),
        offered: false,
      },
      {
        name: "when the Repository overrides OpenCode",
        configure: Effect.andThen(
          configureRemote,
          setBackends("opencode", "grok"),
        ),
        offered: false,
      },
      {
        name: "when the Repository inherits another backend",
        configure: Effect.andThen(configureRemote, setBackends("grok", null)),
        offered: false,
      },
      {
        name: "when the Repository overrides to OpenCode",
        configure: Effect.andThen(
          configureRemote,
          setBackends("grok", "opencode"),
        ),
        offered: true,
      },
    ]) {
      test(`is ${offered ? "offered" : "omitted"} ${name}`, async () => {
        const repos = await openRepos(configure, experimental)
        try {
          repos.toggleMenu()
          await pause()
          const labels = repos.items().map(({ textContent }) => textContent)
          expect(labels.slice(0, 3)).toEqual([
            "Implement now",
            "Implement with...",
            "Build only",
          ])
          expect(labels).toHaveLength(offered ? 4 : 3)
          if (offered) expect(labels[3]).toBe("Implement remotely")
          else expect(repos.requests).toEqual([])
        } finally {
          await repos.close()
        }
      })
    }

    test("explains a missing prerequisite, then starts once with a Remote badge", async () => {
      const repos = await openRepos(configureRemote)
      const { fixture, node, requests, gate, remoteItem, toggleMenu } = repos
      try {
        const reason = () =>
          node.querySelector(
            `[id='${remoteItem().getAttribute("aria-describedby")}']`,
          )?.textContent
        fixture.remote.problem = missingBootstrap
        expect(requests).toEqual([])
        toggleMenu()
        expect(remoteItem().disabled).toBe(true)
        expect(reason()).toContain("Checking the repository")
        await act(async () => {
          while (reason()?.includes("Checking"))
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
        })
        expect(remoteItem().disabled).toBe(true)
        expect(reason()).toBe(missingBootstrap)
        expect(repos.items().filter(({ disabled }) => disabled)).toHaveLength(1)

        // Reopening the menu notices the fix.
        toggleMenu()
        fixture.remote.problem = null
        toggleMenu()
        await act(async () => {
          while (remoteItem().disabled)
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
        })
        expect(reason()).toBeUndefined()

        const accept = Promise.withResolvers<void>()
        gate.hold = accept.promise
        const settled = actionsSettled(repos.client)
        const item = remoteItem()
        act(() => fire(item, "click"))
        act(() => fire(item, "click"))
        await pause()
        expect(node.textContent).toContain("Starting...")
        expect(node.textContent).not.toContain("Remote")
        // No second start while the first is pending.
        for (const label of ["Implement issue #1", "Actions for issue #1"])
          expect(node.querySelector(`[aria-label='${label}']`)).toBeNull()
        await act(async () => {
          accept.resolve()
          await settled
        })
        await pause()
        expect(
          requests.filter((request) => request === "implementRemotely"),
        ).toHaveLength(1)
        expect(
          node.querySelector("[aria-label='Implement issue #1']"),
        ).toBeNull()
        expect(
          [...node.querySelectorAll("button")].filter(
            ({ textContent }) => textContent === "Remote",
          ),
        ).toHaveLength(1)
        expect(await repos.started()).toEqual([true])
      } finally {
        await repos.close()
      }
    })

    test("a check that never answers times out and can be repeated", async () => {
      const repos = await openRepos(configureRemote)
      const { node, gate, remoteItem, toggleMenu } = repos
      gate.hangCheck = true
      const limit = new AbortController()
      const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
        limit.signal,
      )
      const untilSettled = (done: () => boolean) =>
        act(async () => {
          while (!done())
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
        })
      try {
        toggleMenu()
        await pause()
        expect(node.textContent).toContain("Checking the repository")
        limit.abort()
        await untilSettled(
          () => !node.textContent?.includes("Checking the repository"),
        )
        expect(node.textContent).toContain("Could not check the repository")
        expect(remoteItem().disabled).toBe(true)

        toggleMenu()
        timeout.mockRestore()
        gate.hangCheck = false
        toggleMenu()
        await untilSettled(() => !remoteItem().disabled)
      } finally {
        timeout.mockRestore()
        await repos.close()
      }
    })

    test("a start that loses to another window shows the error", async () => {
      const repos = await openRepos(configureRemote)
      const { fixture, node, gate, remoteItem, toggleMenu } = repos
      try {
        toggleMenu()
        await act(async () => {
          while (remoteItem().disabled)
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
        })
        const accept = Promise.withResolvers<void>()
        gate.hold = accept.promise
        act(() => fire(remoteItem(), "click"))
        // Two other windows submit at the same time.
        const start = async () => {
          const response = await fixture.fetch("", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              query: `mutation ($r: ID!) {
                implementRemotely(repositoryId: $r, nativeId: "1") { remote }
              }`,
              variables: { r: fixture.repositoryId },
            }),
          })
          const payload: { data?: { implementRemotely: unknown } | null } =
            await response.json()
          return payload.data?.implementRemotely ?? null
        }
        const results = await Promise.all([start(), start()])
        expect(results.filter((result) => result !== null)).toEqual([
          { remote: true },
        ])
        await act(async () => {
          accept.resolve()
          while (repos.client.isMutating())
            await new Promise<void>((resolve) => setTimeout(resolve, 5))
        })
        await pause()
        expect(node.querySelector("[role='alert']")?.textContent).toMatch(
          /unfinished Work Item/i,
        )
        expect(await repos.started()).toEqual([true])
      } finally {
        await repos.close()
      }
    })
  })

  test("opens Implement now, Implement with..., Build only in that order", () => {
    const calls: string[] = []
    const node = render(
      <IssueActionsMenu
        {...defaultProps}
        canImplement
        canQueue={false}
        onImplementNow={() => calls.push("now")}
        onImplementWith={() => calls.push("with")}
        onImplementLocally={() => calls.push("locally")}
      />,
    )
    const kebab = node.querySelector("button[aria-haspopup='menu']")
    expect(kebab).not.toBeNull()
    flushSync(() => {
      fire(kebab, "click")
    })
    const items = [...node.querySelectorAll("[role='menuitem']")].map(
      (item) => item.textContent,
    )
    expect(items).toEqual(["Implement now", "Implement with...", "Build only"])
  })

  test("offers Implement CI Gate Bypass beside Implement now only while Closed", () => {
    const calls: string[] = []
    const node = render(
      <IssueActionsMenu
        {...defaultProps}
        canImplement
        canQueue={false}
        canImplementCiRepair
        onImplementNow={() => calls.push("now")}
        onImplementCiRepair={() => calls.push("repair")}
      />,
    )
    const kebab = node.querySelector("button[aria-haspopup='menu']")
    flushSync(() => {
      fire(kebab, "click")
    })
    const items = [...node.querySelectorAll("[role='menuitem']")].map(
      (item) => item.textContent,
    )
    expect(items).toEqual([
      "Implement now",
      "Implement CI Gate Bypass",
      "Implement with...",
      "Build only",
    ])
    expect(items.join(" ")).not.toContain("Skip CI")
    expect(items.join(" ")).not.toContain("Force merge")
    const repairItem = [...node.querySelectorAll("[role='menuitem']")].find(
      (item) => item.textContent === "Implement CI Gate Bypass",
    )
    flushSync(() => {
      fire(repairItem ?? null, "click")
    })
    expect(calls).toEqual(["repair"])
  })

  test("blocked Issue kebab offers only Queue", () => {
    const node = render(
      <IssueActionsMenu {...defaultProps} canImplement={false} canQueue />,
    )
    const kebab = node.querySelector("button[aria-haspopup='menu']")
    flushSync(() => {
      fire(kebab, "click")
    })
    const items = [...node.querySelectorAll("[role='menuitem']")].map(
      (item) => item.textContent,
    )
    expect(items).toEqual(["Queue"])
  })

  test("Implement with... notifies without starting Implement now", () => {
    const calls: string[] = []
    const node = render(
      <IssueActionsMenu
        {...defaultProps}
        canImplement
        canQueue={false}
        onImplementNow={() => calls.push("now")}
        onImplementWith={() => calls.push("with")}
        onImplementLocally={() => calls.push("locally")}
      />,
    )
    const kebab = node.querySelector("button[aria-haspopup='menu']")
    flushSync(() => {
      fire(kebab, "click")
    })
    const withItem = [...node.querySelectorAll("[role='menuitem']")].find(
      (item) => item.textContent === "Implement with...",
    )
    flushSync(() => {
      fire(withItem ?? null, "click")
    })
    expect(calls).toEqual(["with"])
  })
})
