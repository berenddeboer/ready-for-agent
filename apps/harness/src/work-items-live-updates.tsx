import { useQueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import { followRepositoryWorkItemsLive } from "./refresh-work-items-live.js"

/** Completed follows Work Items on the window's shared live connection. */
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
