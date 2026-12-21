import { QueryClient } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { GitHubAuthBanner } from "../src/github-auth-banner.js"
import { followGithubAuthErrors } from "../src/github-auth-errors.js"
import {
  countQueryKey,
  countQueryOptions,
} from "../src/refresh-open-pull-request-count-live.js"
import { expect, test } from "bun:test"

const githubCountsKey = countQueryKey(true)

test("shows the GitHub remediation until the failed query succeeds", async () => {
  const queryClient = new QueryClient()
  const queryKey = ["open-pull-request-counts"]
  const message = "GitHub authentication failed — run gh auth login."
  const fetchQuery = (code: string) =>
    queryClient.fetchQuery({
      queryKey,
      queryFn: async () => {
        throw Object.assign(new Error(message), {
          errors: [{ message, extensions: { code } }],
        })
      },
    })
  let bannerMessage: string | null = null
  const render = () =>
    renderToStaticMarkup(<GitHubAuthBanner message={bannerMessage} />)
  const stop = followGithubAuthErrors(queryClient, (message) => {
    bannerMessage = message
  })
  try {
    expect(render()).toContain('role="status"')
    await expect(fetchQuery("GITHUB_THROTTLED")).rejects.toThrow()
    expect(render()).not.toContain(message)
    await expect(fetchQuery("GITHUB_AUTH_FAILED")).rejects.toThrow()
    expect(render()).toContain(message)
    await queryClient.fetchQuery({
      queryKey: ["issues", "repository-id"],
      queryFn: async () => [],
    })
    expect(render()).toContain(message)
    queryClient.removeQueries({ queryKey })
    expect(render()).toContain(message)
    await queryClient.fetchQuery({ queryKey, queryFn: async () => 1 })
    expect(render()).not.toContain(message)
    expect(render()).toContain('role="status"')
  } finally {
    stop()
    queryClient.clear()
  }
})

test.each(["ambient", "keymaxxer"])(
  "clears %s failures only when a successful query verifies their credentials",
  async (authenticationSource) => {
    const queryClient = new QueryClient()
    const message = "GitHub authentication failed"
    const banner: { message: string | null } = { message: null }
    const stop = followGithubAuthErrors(queryClient, (message) => {
      banner.message = message
    })
    const failedCatalog = {
      queryKey: ["ciGateCatalog", "affected-repository"],
      meta: { checksAmbientGitHubAuthentication: true },
      staleTime: 0,
    }
    try {
      await expect(
        queryClient.fetchQuery({
          ...failedCatalog,
          queryFn: async () => {
            throw Object.assign(new Error(message), {
              errors: [
                {
                  message,
                  extensions: {
                    code: "GITHUB_AUTH_FAILED",
                    authenticationSource,
                  },
                },
              ],
            })
          },
        }),
      ).rejects.toThrow()

      await queryClient.fetchQuery({
        ...failedCatalog,
        queryFn: async () => ({ error: "Catalog unavailable" }),
      })
      expect(banner.message).toBe(message)

      const catalog = {
        queryKey: ["ciGateCatalog", "github-repository"],
        meta: { checksAmbientGitHubAuthentication: true },
        staleTime: 0,
      }
      await queryClient.fetchQuery({
        ...catalog,
        queryFn: async () => ({ error: "Catalog unavailable" }),
      })
      expect(banner.message).toBe(message)
      await queryClient.fetchQuery({
        ...catalog,
        queryFn: async () => ({ error: null }),
      })
      expect(banner.message).toBe(
        authenticationSource === "ambient" ? null : message,
      )

      await queryClient.fetchQuery({
        ...failedCatalog,
        queryFn: async () => ({ error: null }),
      })
      expect(banner.message).toBeNull()
    } finally {
      stop()
      queryClient.clear()
    }
  },
)

test("a count-only authentication warning survives cached refreshes until recovery", async () => {
  const client = new QueryClient()
  const message = "GitHub authentication failed — run gh auth login."
  const snapshot = (authenticationError: string | null, refreshing: boolean) =>
    client.fetchQuery({
      queryKey: githubCountsKey,
      meta: { cachedPullRequestCounts: true },
      queryFn: async () => ({
        repo: { count: 4, authenticationError, refreshing },
      }),
    })
  const messages: (string | null)[] = []
  const stop = followGithubAuthErrors(client, (message) =>
    messages.push(message),
  )
  try {
    await snapshot(message, false)
    expect(messages.at(-1)).toBe(message)
    await snapshot(message, true)
    expect(messages.at(-1)).toBe(message)
    await snapshot(null, false)
    expect(messages.at(-1)).toBeNull()
  } finally {
    stop()
    client.clear()
  }
})

test.each(["ambient", "keymaxxer"])(
  "only a later successful count with the relevant %s credential clears a catalog warning",
  async (authenticationSource) => {
    const client = new QueryClient()
    const messages: (string | null)[] = []
    const stop = followGithubAuthErrors(client, (value) => messages.push(value))
    const message = "GitHub authentication failed"
    const snapshot = (id: string, successfulLookupStartedAtMs: number | null) =>
      client.fetchQuery({
        queryKey: githubCountsKey,
        meta: { cachedPullRequestCounts: true },
        queryFn: async () => ({
          [id]: {
            count: successfulLookupStartedAtMs === null ? null : 0,
            authenticationError: null,
            successfulLookupStartedAtMs,
          },
        }),
      })
    try {
      await expect(
        client.fetchQuery({
          queryKey: ["ciGateCatalog", "affected"],
          meta: { checksAmbientGitHubAuthentication: true },
          queryFn: async () => {
            throw Object.assign(new Error(message), {
              errors: [
                {
                  message,
                  extensions: {
                    code: "GITHUB_AUTH_FAILED",
                    authenticationSource,
                    failedAtMs: 100,
                  },
                },
              ],
            })
          },
        }),
      ).rejects.toThrow()
      await snapshot("affected", null)
      expect(messages.at(-1)).toBe(message)
      await snapshot("affected", 90)
      expect(messages.at(-1)).toBe(message)
      await snapshot("other", 110)
      expect(messages.at(-1)).toBe(
        authenticationSource === "ambient" ? null : message,
      )
      await snapshot("affected", 120)
      expect(messages.at(-1)).toBeNull()
    } finally {
      stop()
      client.clear()
    }
  },
)

test("removing the last GitHub repository clears its count warning even with polling disabled", async () => {
  const client = new QueryClient()
  const messages: (string | null)[] = []
  const stop = followGithubAuthErrors(client, (value) => messages.push(value))
  const repositories = [
    {
      id: "r",
      forge: "github",
      forgeHost: "github.com",
      projectPath: "acme/r",
      credential: {
        repositoryId: "r",
        configured: true,
        githubTokenSecretName: "token",
        githubTokenCreationUrl: "",
      },
    },
  ] as const
  try {
    client.setQueryData(["repositories"], repositories)
    await client.fetchQuery({
      ...countQueryOptions(repositories, true, async () => ({
        r: {
          count: null,
          refreshing: false,
          refreshAfterMs: null,
          authenticationError: "Rotate token",
          throttleRetryAtMs: null,
          successfulLookupStartedAtMs: null,
        },
      })),
    })
    expect(messages.at(-1)).toBe("Rotate token")
    client.setQueryData(["repositories"], [])
    expect(messages.at(-1)).toBeNull()
  } finally {
    stop()
    client.clear()
  }
})
