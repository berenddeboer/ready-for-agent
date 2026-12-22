import { useEffect, useState } from "react"
import { Banner } from "./banner.js"

/** Hides itself once the deadline passes, without asking the server again. */
export function GitHubThrottleBanner({
  retryAtMs,
}: {
  readonly retryAtMs: number | null
}) {
  const [elapsed, setElapsed] = useState<number | null>(null)
  useEffect(() => {
    if (retryAtMs === null) return
    const timer = setTimeout(
      () => setElapsed(retryAtMs),
      retryAtMs - Date.now(),
    )
    return () => clearTimeout(timer)
  }, [retryAtMs])

  if (retryAtMs === null || retryAtMs === elapsed) {
    return null
  }

  return (
    <Banner tone="alarm" tag="GitHub" role="alert">
      {`GitHub is throttling Harness requests until ${new Date(
        retryAtMs,
      ).toLocaleTimeString()}`}
    </Banner>
  )
}
