import { createHash } from "node:crypto"
import type { CiGateObservedRun } from "@ready-for-agent/forge-contract"

type WorkflowRunPage = {
  readonly etag: string
  readonly runs: readonly CiGateObservedRun[]
}

/**
 * Newest CI Gate workflow run pages, kept only to answer HTTP 304. GitHub
 * confirms every reuse, so entries need no expiry. Callers that build a
 * service per operation must share one cache between those services.
 */
export type WorkflowRunPageCache = {
  readonly get: (key: string) => WorkflowRunPage | undefined
  readonly set: (key: string, page: WorkflowRunPage) => void
  readonly delete: (key: string) => void
}

const MAX_WORKFLOW_RUN_PAGES = 64

export const makeWorkflowRunPageCache = (
  capacity = MAX_WORKFLOW_RUN_PAGES,
): WorkflowRunPageCache => {
  // Map iteration order doubles as least-recently-used order.
  const pages = new Map<string, WorkflowRunPage>()
  return {
    get: (key) => {
      const page = pages.get(key)
      if (page !== undefined) {
        pages.delete(key)
        pages.set(key, page)
      }
      return page
    },
    set: (key, page) => {
      pages.delete(key)
      pages.set(key, page)
      for (const oldest of pages.keys()) {
        if (pages.size <= capacity) break
        pages.delete(oldest)
      }
    },
    delete: (key) => {
      pages.delete(key)
    },
  }
}

/**
 * The URL carries repository, workflow, branch and paging; the headers carry
 * the representation and the credential. Hashing keeps the token out of memory
 * that outlives the request.
 */
export const workflowRunPageCacheKey = (
  url: URL,
  headers: Readonly<Record<string, string>>,
): string =>
  createHash("sha256")
    .update(JSON.stringify([url.href, headers]))
    .digest("hex")
