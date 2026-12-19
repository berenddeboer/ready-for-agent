import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  isCancelledError,
} from "@tanstack/react-query"
import { Window } from "happy-dom"
import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import {
  RepositoryIssueRow,
  kanbanStatusQuery,
  repositoriesQuery,
  workItemsQuery,
} from "../src/home-page-content.js"
import { IssueActionsMenu } from "../src/issue-actions-menu.js"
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
  implementNowPending: false,
  implementCiRepairPending: false,
  implementLocallyPending: false,
  queuePending: false,
  canImplementCiRepair: false,
  onImplementNow: () => undefined,
  onImplementCiRepair: () => undefined,
  onImplementWith: () => undefined,
  onImplementLocally: () => undefined,
  onQueue: () => undefined,
}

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
      flushSync(() => root?.unmount())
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
    flushSync(() => {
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

  for (const action of ["implementNow", "queue"] as const) {
    for (const succeeds of [true, false]) {
      test(`${action} ${succeeds ? "refreshes Pipeline on remount" : "failure keeps Pipeline fresh"}`, async () => {
        const client = new QueryClient({
          defaultOptions: { queries: { staleTime: 30_000, retry: false } },
        })
        const repositoryId = "repo-1"
        const workItem = { id: "wi-1", repositoryId }
        const boards = [
          kanbanStatusQuery(null),
          kanbanStatusQuery(repositoryId),
        ]
        const repositoryData = {
          id: repositoryId,
          forge: "github",
          ciGate: { status: "OPEN" },
        }
        const lane = {
          id: "ATTENTION",
          label: "Attention",
          count: 1,
          workItems: [{ workItem }],
        }
        const fetchSpy = spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(
            Response.json({
              data: {
                repositories: [repositoryData],
                repositoryCredentials: [{ repositoryId }],
              },
            }),
          )
          .mockResolvedValueOnce(
            Response.json(
              succeeds
                ? { data: { [action]: workItem } }
                : { errors: [{ message: "Rejected" }] },
            ),
          )
        for (const board of boards) {
          const repository = board.queryKey[1] === null ? null : repositoryData
          fetchSpy.mockResolvedValueOnce(
            Response.json({
              data: { kanbanStatus: { repository, lanes: [lane] } },
            }),
          )
        }
        try {
          const [repository] = await repositoriesQuery.queryFn()
          if (!repository) throw new Error("Missing test repository")
          // Leave All Sources during its first load, before live updates mount.
          // The repository board already has a fresh, settled snapshot.
          const pending = Promise.withResolvers<{
            repositoryId: null
            lanes: []
          }>()
          const earlierRequest = client
            .fetchQuery({
              ...kanbanStatusQuery(null),
              queryFn: () => pending.promise,
            })
            .catch((error: unknown) => {
              if (!isCancelledError(error)) throw error
            })
          const initial = new QueryObserver(client, {
            ...kanbanStatusQuery(repositoryId),
            initialData: { repositoryId, lanes: [] },
          })
          const leaveBoard = initial.subscribe(() => {})
          leaveBoard()
          const node = render(
            <QueryClientProvider client={client}>
              <RepositoryIssueRow
                repository={repository}
                issue={{
                  id: "issue-1",
                  repositoryId,
                  issueNumber: 1,
                  issueTracker: "github",
                  nativeId: "1",
                  displayId: "1",
                  title: "Test",
                  url: "",
                  state: "OPEN",
                  issueAuthor: null,
                  parent: null,
                  hasChildren: false,
                  blockedBy:
                    action === "queue"
                      ? [
                          {
                            issueNumber: 2,
                            issueUrl: "/2",
                            nativeId: "2",
                            displayId: "2",
                          },
                        ]
                      : [],
                }}
                workItems={[]}
                workItemsLoading={false}
                onOpenSession={() => undefined}
              />
            </QueryClientProvider>,
          )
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
          flushSync(() =>
            fire(node.querySelector("button[aria-haspopup='menu']"), "click"),
          )
          fire(node.querySelector("[role='menuitem']"), "click")
          expect(await settled).toBe(succeeds ? "success" : "error")
          expect(
            client.getQueryData(workItemsQuery(repositoryId).queryKey),
          ).toEqual(succeeds ? [workItem] : undefined)
          pending.resolve({ repositoryId: null, lanes: [] })
          await earlierRequest
          expect(fetchSpy).toHaveBeenCalledTimes(2)
          expect(fetchSpy.mock.calls[1]?.[1]?.body).toContain(action)
          for (const board of boards) {
            expect(client.getQueryState(board.queryKey)?.isInvalidated).toBe(
              succeeds,
            )
            const observer = new QueryObserver(client, board)
            const settledBoard = Promise.withResolvers<void>()
            const unsubscribe = observer.subscribe((result) => {
              if (!result.isFetching) settledBoard.resolve()
            })
            try {
              expect(observer.getCurrentResult().isFetching).toBe(succeeds)
              if (succeeds) {
                await settledBoard.promise
                expect(observer.getCurrentResult().data?.lanes).toMatchObject([
                  { id: "attention", workItems: [workItem] },
                ])
              }
            } finally {
              unsubscribe()
            }
          }
          expect(fetchSpy).toHaveBeenCalledTimes(succeeds ? 4 : 2)
        } finally {
          fetchSpy.mockRestore()
          client.clear()
        }
      })
    }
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
