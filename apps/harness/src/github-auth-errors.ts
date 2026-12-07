import { type QueryClient, useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { openPullRequestCountsQueryKey } from "./refresh-open-pull-request-count-live.js"

interface AuthenticationFailure {
  readonly message: string
  readonly ambient: boolean
}

export const githubAuthenticationFailureFromError = (
  error: unknown,
): AuthenticationFailure | undefined => {
  if (
    !(error instanceof Error) ||
    !("errors" in error) ||
    !Array.isArray(error.errors)
  ) {
    return undefined
  }
  const errors: readonly unknown[] = error.errors
  for (const entry of errors) {
    if (typeof entry !== "object" || entry === null) continue
    if (!("extensions" in entry) || !("message" in entry)) continue
    const { extensions, message } = entry
    if (
      typeof extensions === "object" &&
      extensions !== null &&
      "code" in extensions &&
      extensions.code === "GITHUB_AUTH_FAILED" &&
      typeof message === "string"
    ) {
      return {
        message,
        ambient:
          "authenticationSource" in extensions &&
          extensions.authenticationSource === "ambient",
      }
    }
  }
  return undefined
}

export const followGithubAuthErrors = (
  queryClient: QueryClient,
  onMessageChange: (message: string | null) => void,
): (() => void) => {
  const failedQueries = new Map<string, AuthenticationFailure>()
  const cache = queryClient.getQueryCache()
  for (const query of cache.getAll()) {
    const failure = githubAuthenticationFailureFromError(query.state.error)
    if (failure !== undefined) failedQueries.set(query.queryHash, failure)
  }
  const publish = () =>
    onMessageChange(failedQueries.values().next().value?.message ?? null)
  publish()

  return cache.subscribe((event) => {
    // Dropping an inactive query from the cache gives no evidence of recovery.
    if (event.type !== "updated") return
    const { query, action } = event
    if (action.type === "error") {
      const failure = githubAuthenticationFailureFromError(query.state.error)
      if (failure !== undefined) {
        failedQueries.set(query.queryHash, failure)
        publish()
      }
      return
    }
    if (
      action.type !== "success" ||
      action.manual ||
      failedQueries.size === 0
    ) {
      return
    }
    const githubCatalog = query.meta?.checksAmbientGitHubAuthentication === true
    if (
      githubCatalog &&
      (typeof action.data !== "object" ||
        action.data === null ||
        !("error" in action.data) ||
        action.data.error !== null)
    ) {
      // The catalog can return an unavailable result in a successful response.
      return
    }
    const previousSize = failedQueries.size
    failedQueries.delete(query.queryHash)
    if (
      query.queryKey.length === 1 &&
      query.queryKey[0] === openPullRequestCountsQueryKey[0]
    ) {
      // This projection reads every configured GitHub repository's PR count.
      failedQueries.clear()
    } else if (githubCatalog) {
      // A successful GitHub catalog proves the shared CLI credential, but
      // cannot establish recovery for other repositories' Keymaxxer secrets.
      for (const [hash, failure] of failedQueries) {
        if (failure.ambient) failedQueries.delete(hash)
      }
    }
    if (failedQueries.size !== previousSize) publish()
  })
}

export const useGithubAuthFailureMessage = (): string | null => {
  const queryClient = useQueryClient()
  const [message, setMessage] = useState<string | null>(null)
  useEffect(
    () => followGithubAuthErrors(queryClient, setMessage),
    [queryClient],
  )
  return message
}
