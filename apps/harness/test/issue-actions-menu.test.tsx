import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query"
import { Window } from "happy-dom"
import { type ReactNode, act } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import {
  ParentIssueGroup,
  RepositoryIssueRow,
  RepositoryIssuesSkeleton,
  issuesQuery,
  kanbanStatusQuery,
  repositoriesQuery,
  workItemsQuery,
} from "../src/home-page-content.js"
import { IssueActionsMenu } from "../src/issue-actions-menu.js"
import * as membership from "../src/refresh-repositories-live.js"
import { RepositoryLiveUpdates } from "../src/repository-live-updates.js"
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

const defaultProps = {
  displayId: "1034",
  issueId: "issue-1034",
  implementPending: false,
  canImplementCiRepair: false,
  onImplementNow: () => undefined,
  onImplementCiRepair: () => undefined,
  onImplementWith: () => undefined,
  onImplementLocally: () => undefined,
  onQueue: () => undefined,
}

test("a failed first Issues read replaces loading feedback while retrying", async () => {
  const client = new QueryClient()
  const observer = new QueryObserver(client, {
    ...issuesQuery("r"),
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
  test("actionable Issues offer Implement now, Implement with..., Implement locally in that order", () => {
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
    expect(html).not.toContain("Implement locally")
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
              workItemsLoading={hidden}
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

  for (const succeeds of [true, false]) {
    test(
      succeeds
        ? "successful Implement refreshes the list and invalidates the inactive board without waiting"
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
          const list = Promise.withResolvers<(typeof workItem)[]>()
          const reading = Promise.withResolvers<void>()
          const listKey = workItemsQuery(repositoryId).queryKey
          const observer = new QueryObserver(client, {
            queryKey: listKey,
            initialData: [],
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
                workItemsLoading={false}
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
            ).toBe("Implement locally")
            act(() => root?.render(null))
          }
          mutation.resolve(
            Response.json(
              succeeds
                ? { data: { implementNow: workItem } }
                : { errors: [{ message: "Rejected" }] },
            ),
          )
          expect(await settled).toBe(succeeds ? "success" : "error")
          if (succeeds) {
            await reading.promise
            act(() => root?.render(row(true)))
            expect(node.querySelector("[role='status']")).toBeNull()
            expect(
              node.querySelector("[aria-label='Implement issue #1']"),
            ).toBeNull()
            act(() => root?.render(null))
            expect(client.getQueryState(board.queryKey)?.isInvalidated).toBe(
              true,
            )
            expect(client.getQueryState(listKey)?.fetchStatus).toBe("fetching")
            list.resolve([workItem])
          } else {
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
          stopList()
        } finally {
          fetchSpy.mockRestore()
          client.clear()
        }
      },
    )
  }

  test("opens Implement now, Implement with..., Implement locally in that order", () => {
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
    expect(items).toEqual([
      "Implement now",
      "Implement with...",
      "Implement locally",
    ])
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
      "Implement locally",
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
