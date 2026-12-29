import { useQueryClient } from "@tanstack/react-query"
import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useState,
} from "react"
import { Banner } from "./banner.js"
import { githubConnectionQuery } from "./github-connection-query.js"
import { followRepositoryIssuesLive } from "./refresh-issues-live.js"
import { followPipelineLive } from "./refresh-pipeline-live.js"
import {
  followRepositoryMembershipLive,
  liveUpdatesWarningPresentation,
} from "./refresh-repositories-live.js"
import { followRepositoryWorkItemsLive } from "./refresh-work-items-live.js"
import { repositoriesQuery } from "./repositories-query.js"

// Match the actual page, including case-insensitive URLs and dialog masks.
export function usesSharedLiveUpdates(matches: readonly { routeId: string }[]) {
  return !matches.some(
    ({ routeId }) => routeId === "/completed" || routeId === "/statistics",
  )
}

const IssueChanges = createContext<Readonly<Record<string, number>>>({})
export const useIssueChanges = () => useContext(IssueChanges)

// Keep the transport lifetime independent of the outlet, loading states,
// repository membership and the selected board filter.
export function RepositoryLiveUpdates({
  enabled,
  children,
}: {
  enabled: boolean
  children: ReactNode
}) {
  const queryClient = useQueryClient()
  const [unavailable, setUnavailable] = useState(false)
  const [counts, setCounts] = useState<Readonly<Record<string, number>>>({})
  useEffect(() => {
    const controller = new AbortController()
    const options = { queryClient, signal: controller.signal }
    if (!enabled) {
      setUnavailable(false)
      // The GitHub warnings appear on every page. Completed and Statistics
      // catch up on those alone, not on the full Repository list.
      void followRepositoryMembershipLive({
        ...options,
        repositoriesQuery: githubConnectionQuery,
      })
      return () => controller.abort()
    }
    void followRepositoryMembershipLive({
      ...options,
      repositoriesQuery,
      onLiveUpdatesUnavailable: setUnavailable,
    })
    void followRepositoryIssuesLive({
      ...options,
      onRepositoryChanged: (id) => {
        setCounts((previous) => ({
          ...previous,
          [id]: (previous[id] ?? 0) + 1,
        }))
      },
    })
    void followRepositoryWorkItemsLive(options)
    void followPipelineLive(options)
    return () => controller.abort()
  }, [enabled, queryClient])

  const warning = liveUpdatesWarningPresentation(enabled && unavailable)
  return (
    <IssueChanges.Provider value={counts}>
      {warning && (
        <Banner className="mb-4" tone="alarm" tag="Live">
          {warning.message}
        </Banner>
      )}
      {children}
    </IssueChanges.Provider>
  )
}
