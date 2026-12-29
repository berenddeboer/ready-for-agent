/**
 * Observes and orders the page's own GraphQL traffic (BER-135).
 *
 * The probe wraps `fetch` before any page script runs. Requests still use the
 * browser's HTTP/1.1 connections and reach the real Harness; the probe can
 * only delay one, delay its response, or drop live notifications. Tests wait
 * on these explicit holds instead of sleeping.
 */

import type { Page } from "@playwright/test"

export type ProbeRequest = {
  readonly operations: readonly string[]
  readonly sentAt: number
  /** Null while pending, and for good if the request failed. */
  receivedAt: number | null
  /** Response body size after decoding, in characters. */
  size: number | null
  /** Work Items in the body that belong to finished history. */
  historyRows: number | null
  /** When the page was given the response or the failure. */
  settledAt: number | null
}

type HoldPhase = "request" | "response"

export type BrowserProbe = {
  readonly requests: ProbeRequest[]
  /** Live connections, with the changes of each kind they delivered. */
  readonly streams: { open: boolean; events: Record<LiveChangeKind, number> }[]
  dropEvents: boolean
  /** Hold the next request for `operation`, or its response. */
  hold: (operation: string, phase: HoldPhase) => void
  isHeld: (operation: string) => boolean
  release: (operation: string) => void
  /** When the operator last clicked anything. */
  lastClickAt: number
  /** When a card with this title was first rendered on the board. */
  cardSeenAt: (title: string) => number | null
}

declare global {
  interface Window {
    e2eProbe: BrowserProbe
  }
}

export type LiveChangeKind =
  "REPOSITORIES" | "ISSUES" | "WORK_ITEMS" | "PIPELINE"

/** Runs in the page, so it must not use anything from this module. */
const installProbe = (historyTitle: string) => {
  // Freeze the clock TanStack Query reads. Cached data then stays inside its
  // 30-second freshness window however slowly the machine runs the scenario.
  const loadedAt = Date.now()
  Date.now = () => loadedAt
  performance.setResourceTimingBufferSize(5_000)

  const realFetch = window.fetch.bind(window)
  const holds = new Map<
    string,
    {
      phase: HoldPhase
      reached: boolean
      open: () => void
      wait: Promise<void>
    }
  >()
  const seen = new Map<string, number>()

  const probe: BrowserProbe = {
    requests: [],
    streams: [],
    dropEvents: false,
    lastClickAt: 0,
    hold: (operation, phase) => {
      let open = () => {}
      const wait = new Promise<void>((resolve) => {
        open = resolve
      })
      holds.set(operation, { phase, reached: false, open, wait })
    },
    isHeld: (operation) => holds.get(operation)?.reached === true,
    release: (operation) => {
      holds.get(operation)?.open()
      holds.delete(operation)
    },
    cardSeenAt: (title) => seen.get(title) ?? null,
  }
  window.e2eProbe = probe

  /** Root fields of one GraphQL document. */
  const rootFields = (query: string): string[] => {
    const fields: string[] = []
    let braces = 0
    let parens = 0
    for (const [token] of query.matchAll(/"[^"]*"|[{}()]|[A-Za-z_]\w*/g)) {
      if (token === "{") braces += 1
      else if (token === "}") braces -= 1
      else if (token === "(") parens += 1
      else if (token === ")") parens -= 1
      else if (braces === 1 && parens === 0) fields.push(token)
    }
    return fields
  }

  const waitForHold = async (
    operations: readonly string[],
    phase: HoldPhase,
  ) => {
    for (const operation of operations) {
      const hold = holds.get(operation)
      // Only the first matching request is held; later ones pass.
      if (hold === undefined || hold.phase !== phase || hold.reached) continue
      hold.reached = true
      await hold.wait
    }
  }

  const observeStream = (response: Response): Response => {
    if (response.body === null) return response
    const stream = {
      open: true,
      events: { REPOSITORIES: 0, ISSUES: 0, WORK_ITEMS: 0, PIPELINE: 0 },
    }
    probe.streams.push(stream)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read()
          if (done) {
            stream.open = false
            controller.close()
            return
          }
          const text = decoder.decode(value, { stream: true })
          for (const [, kind] of text.matchAll(
            /"kind":"(REPOSITORIES|ISSUES|WORK_ITEMS|PIPELINE)"/g,
          )) {
            stream.events[kind as LiveChangeKind] += 1
          }
          // An empty chunk keeps the reader pulling after a dropped event.
          controller.enqueue(
            text.includes("event: next") && probe.dropEvents
              ? new Uint8Array()
              : value,
          )
        } catch (error) {
          stream.open = false
          controller.error(error)
        }
      },
      cancel: (reason) => {
        stream.open = false
        return reader.cancel(reason)
      },
    })
    return new Response(body, response)
  }

  const observedFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input)
    const text = init?.body
    if (!url.endsWith("/graphql") || typeof text !== "string") {
      return realFetch(input, init)
    }
    if (text.includes("liveChanges")) {
      return observeStream(await realFetch(input, init))
    }

    const parsed: { query: string } | { query: string }[] = JSON.parse(text)
    const operations = [parsed].flat().flatMap(({ query }) => rootFields(query))
    await waitForHold(operations, "request")
    const request: ProbeRequest = {
      operations,
      sentAt: performance.now(),
      receivedAt: null,
      size: null,
      historyRows: null,
      settledAt: null,
    }
    probe.requests.push(request)
    try {
      const response = await realFetch(input, init)
      const body = await response.text()
      request.receivedAt = performance.now()
      request.size = body.length
      request.historyRows = body.split(historyTitle).length - 1
      await waitForHold(operations, "response")
      return new Response(body, response)
    } finally {
      request.settledAt = performance.now()
    }
  }
  window.fetch = Object.assign(observedFetch, {
    preconnect: window.fetch.preconnect,
  })

  window.addEventListener(
    "click",
    () => {
      probe.lastClickAt = performance.now()
    },
    { capture: true },
  )

  const recordCards = () => {
    for (const link of document.querySelectorAll("li[data-lane] a")) {
      const title = link.textContent?.replace(/^#?\S+\s+/, "").trim()
      if (title && !seen.has(title)) seen.set(title, performance.now())
    }
  }
  new MutationObserver(recordCards).observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
  })
}

export const installBrowserProbe = (
  page: Page,
  historyTitle: string,
): Promise<unknown> => page.addInitScript(installProbe, historyTitle)

/**
 * One row per request, splitting the time a request spent waiting inside the
 * browser from the time the Harness took to answer.
 */
export const readTraffic = (page: Page) =>
  page.evaluate(() => {
    const entries = performance
      .getEntriesByType("resource")
      .filter((entry) => entry instanceof PerformanceResourceTiming)
      .filter(({ name }) => name.endsWith("/graphql"))
    const round = (value: number) => Math.round(value * 10) / 10
    return window.e2eProbe.requests.map((request) => {
      // Both lists are in sending order, so the first unused entry inside this
      // request's lifetime is its own. Unanswered requests have no timing.
      const { sentAt, receivedAt } = request
      const index =
        receivedAt === null
          ? -1
          : entries.findIndex(
              ({ startTime, responseEnd }) =>
                startTime >= sentAt - 0.2 && responseEnd <= receivedAt + 0.2,
            )
      const timing = index < 0 ? undefined : entries.splice(index, 1)[0]
      return {
        operations: request.operations,
        historyRows: request.historyRows,
        sentAt: round(sentAt),
        browserQueueMs: timing && round(timing.requestStart - timing.startTime),
        serverMs: timing && round(timing.responseStart - timing.requestStart),
        transferredBytes: timing?.transferSize,
        protocol: timing?.nextHopProtocol,
      }
    })
  })
