import { useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import { followRepositoryWorkItemsLive } from "./refresh-work-items-live.js"

/** Completed owns only the Work Item stream. */
export function WorkItemsLiveUpdates() {
  const queryClient = useQueryClient()
  useEffect(() => {
    const controller = new AbortController()
    void followRepositoryWorkItemsLive({
      queryClient,
      signal: controller.signal,
    })
    return () => controller.abort()
  }, [queryClient])

  return null
}
