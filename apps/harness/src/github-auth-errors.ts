import {
  type Query,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { currentGithubCounts } from "./refresh-open-pull-request-count-live.js"

interface AuthenticationFailure {
  readonly message: string
  readonly ambient: boolean
  readonly failedAtMs: number | undefined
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
        failedAtMs:
          "failedAtMs" in extensions &&
          typeof extensions.failedAtMs === "number"
            ? extensions.failedAtMs
            : undefined,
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
  const failedQueries = new Map<
    string,
    AuthenticationFailure & { readonly repositoryId?: string }
  >()
  const rememberFailure = (query: Query) => {
    const failure = githubAuthenticationFailureFromError(query.state.error)
    if (failure === undefined) return false
    const repositoryId = query.queryKey[1]
    if (
      !failure.ambient &&
      query.meta?.checksAmbientGitHubAuthentication === true &&
      typeof repositoryId === "string"
    ) {
      failedQueries.set(query.queryHash, { ...failure, repositoryId })
    } else {
      failedQueries.set(query.queryHash, failure)
    }
    return true
  }
  const cache = queryClient.getQueryCache()
  for (const query of cache.getAll()) {
    rememberFailure(query)
  }
  const publish = () => {
    const counts = currentGithubCounts(queryClient)
    // Both timestamps come from the server. Replaying an older success or
    // completing a lookup already in flight at failure time proves nothing.
    for (const [hash, failure] of failedQueries) {
      const failedAt = failure.failedAtMs
      if (failedAt === undefined) continue
      const recovered = Object.entries(counts ?? {}).some(
        ([id, count]) =>
          (failure.ambient || id === failure.repositoryId) &&
          count.authenticationError === null &&
          count.successfulLookupStartedAtMs != null &&
          count.successfulLookupStartedAtMs > failedAt,
      )
      if (recovered) failedQueries.delete(hash)
    }
    const warning = Object.values(counts ?? {}).find(
      (count) => count.authenticationError,
    )?.authenticationError
    onMessageChange(
      failedQueries.values().next().value?.message ?? warning ?? null,
    )
  }
  publish()

  return cache.subscribe((event) => {
    // Count warnings come from the snapshot itself. Eviction drops that
    // source but leaves independently failed queries in failedQueries.
    if (
      event.type === "removed" &&
      event.query.meta?.cachedPullRequestCounts === true
    )
      publish()
    // Dropping an inactive query from the cache gives no evidence of recovery.
    if (event.type !== "updated") return
    const { query, action } = event
    if (action.type === "error") {
      if (rememberFailure(query)) publish()
      return
    }
    // Repository changes can select a different count snapshot.
    if (
      query.meta?.cachedPullRequestCounts ||
      query.queryKey[0] === "repositories"
    ) {
      if (action.type === "success" || action.type === "setState") publish()
      return
    }
    if (action.type !== "success" || action.manual) {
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
    if (githubCatalog) {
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
