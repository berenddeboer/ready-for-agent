import { QueryClient } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { GitHubAuthBanner } from "../src/github-auth-banner.js"
import { followGithubAuthErrors } from "../src/github-auth-errors.js"
import { expect, test } from "bun:test"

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
        queryKey: ["open-pull-request-counts"],
        queryFn: async () => ({ "github-repository": 1 }),
      })
      expect(banner.message).toBe(
        authenticationSource === "ambient" ? null : message,
      )

      await queryClient.fetchQuery({
        queryKey: ["open-pull-request-counts"],
        queryFn: async () => ({
          "github-repository": 1,
          "affected-repository": 0,
        }),
      })
      expect(banner.message).toBeNull()
    } finally {
      stop()
      queryClient.clear()
    }
  },
)
