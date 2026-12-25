import { describe, expect, it } from "vitest"
import {
  githubThrottleFromResponse,
  githubThrottleFromSuccessfulResponse,
} from "../src/lib/github-throttle.js"

describe("GitHub throttle normalization", () => {
  it("uses injected time for explicit and fallback deadlines", () => {
    const now = 10_000

    expect(
      githubThrottleFromResponse({
        statusCode: 403,
        headers: new Headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "120",
        }),
        message: "API rate limit exceeded",
        now,
      }),
    ).toMatchObject({ retryAt: 120_000, usedFallback: false })
    expect(
      githubThrottleFromResponse({
        statusCode: 429,
        headers: new Headers(),
        message: "Too many requests",
        now,
      }),
    ).toMatchObject({ retryAt: 70_000, usedFallback: true })
    expect(
      githubThrottleFromSuccessfulResponse({
        headers: new Headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "120",
        }),
        now,
      }),
    ).toMatchObject({ retryAt: 120_000, usedFallback: false })
  })

  it.each([
    { name: "before", now: 119_999, throttled: true },
    { name: "at", now: 120_000, throttled: false },
    { name: "after", now: 120_001, throttled: false },
  ])("a spent quota $name its reset", ({ now, throttled }) => {
    const headers = new Headers({
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "120",
    })
    const expected = throttled
      ? { retryAt: 120_000, usedFallback: false }
      : undefined

    const success = githubThrottleFromSuccessfulResponse({ headers, now })
    const failure = githubThrottleFromResponse({
      statusCode: 403,
      headers,
      message: "Forbidden",
      now,
    })
    for (const throttle of [success, failure]) {
      if (expected === undefined) expect(throttle).toBeUndefined()
      else expect(throttle).toMatchObject(expected)
    }
  })

  it("falls back to one minute when a primary limit has already reset", () => {
    expect(
      githubThrottleFromResponse({
        statusCode: 403,
        headers: new Headers({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "120",
        }),
        message: "API rate limit exceeded",
        now: 120_000,
      }),
    ).toMatchObject({ retryAt: 180_000, usedFallback: false })
  })

  it("counts Retry-After seconds from the supplied time", () => {
    expect(
      githubThrottleFromResponse({
        statusCode: 429,
        headers: new Headers({ "retry-after": "120" }),
        message: "secondary rate limit",
        now: 10_000,
      }),
    ).toMatchObject({ retryAt: 130_000, usedFallback: false })
  })
})
