import { Banner } from "./banner.js"

export function GitHubAuthBanner({
  message,
}: {
  readonly message: string | null
}) {
  return (
    <div role="status" aria-atomic="true">
      {message !== null && (
        <Banner tone="alarm" tag="GitHub" role="none">
          {message}
        </Banner>
      )}
    </div>
  )
}
