import {
  ISSUE_PROJECTION_STALE_AFTER_MS,
  formatLastRefreshedAgo,
  isIssueProjectionStale,
} from "../src/issue-projection-freshness.js"
import { describe, expect, test } from "bun:test"

describe("isIssueProjectionStale", () => {
  const nowMs = Date.parse("2026-08-11T10:00:00.000Z")

  test("null is not stale (never refreshed is a different UI state)", () => {
    expect(isIssueProjectionStale(null, nowMs)).toBe(false)
  })

  test("a fresh timestamp is not stale", () => {
    const recent = new Date(nowMs - 60_000).toISOString()
    expect(isIssueProjectionStale(recent, nowMs)).toBe(false)
  })

  test("a timestamp at the 3 min 45 sec threshold is not stale", () => {
    expect(ISSUE_PROJECTION_STALE_AFTER_MS).toBe(225_000)
    const atThreshold = new Date(
      nowMs - ISSUE_PROJECTION_STALE_AFTER_MS,
    ).toISOString()
    expect(isIssueProjectionStale(atThreshold, nowMs)).toBe(false)
  })

  test("a timestamp older than the threshold is stale", () => {
    const old = new Date(
      nowMs - ISSUE_PROJECTION_STALE_AFTER_MS - 1,
    ).toISOString()
    expect(isIssueProjectionStale(old, nowMs)).toBe(true)
  })

  test("one refreshed projection turns stale as the supplied time advances", () => {
    const refreshedAt = "2026-08-11T10:00:00.000Z"
    const staleAt = (iso: string) =>
      isIssueProjectionStale(refreshedAt, Date.parse(iso))
    expect(staleAt("2026-08-11T10:00:00.000Z")).toBe(false)
    expect(staleAt("2026-08-11T10:03:45.000Z")).toBe(false)
    expect(staleAt("2026-08-11T10:03:45.001Z")).toBe(true)
  })

  test("an intentional battery delay extends the threshold by that delay", () => {
    const refreshedAt = "2026-08-11T10:00:00.000Z"
    const staleAt = (iso: string) =>
      isIssueProjectionStale(refreshedAt, Date.parse(iso), 600)
    expect(staleAt("2026-08-11T10:13:45.000Z")).toBe(false)
    expect(staleAt("2026-08-11T10:13:45.001Z")).toBe(true)
  })

  test("thirteen-hour-old projection from the #951 incident is stale", () => {
    const thirteenHoursAgo = new Date(nowMs - 13 * 60 * 60 * 1000).toISOString()
    expect(isIssueProjectionStale(thirteenHoursAgo, nowMs)).toBe(true)
  })

  test("unparseable timestamps are not treated as stale", () => {
    expect(isIssueProjectionStale("not-a-date", nowMs)).toBe(false)
  })
})

describe("formatLastRefreshedAgo", () => {
  const nowMs = Date.parse("2026-08-11T10:00:00.000Z")

  test("formats minutes, hours, and days for the stale caption", () => {
    expect(
      formatLastRefreshedAgo(new Date(nowMs - 45_000).toISOString(), nowMs),
    ).toBe("Last refreshed just now")
    expect(
      formatLastRefreshedAgo(
        new Date(nowMs - 15 * 60_000).toISOString(),
        nowMs,
      ),
    ).toBe("Last refreshed 15 min ago")
    expect(
      formatLastRefreshedAgo(
        new Date(nowMs - 60 * 60_000).toISOString(),
        nowMs,
      ),
    ).toBe("Last refreshed 1 hour ago")
    expect(
      formatLastRefreshedAgo(
        new Date(nowMs - 13 * 60 * 60_000).toISOString(),
        nowMs,
      ),
    ).toBe("Last refreshed 13 hours ago")
    expect(
      formatLastRefreshedAgo(
        new Date(nowMs - 26 * 60 * 60_000).toISOString(),
        nowMs,
      ),
    ).toBe("Last refreshed 1 day ago")
    expect(
      formatLastRefreshedAgo(
        new Date(nowMs - 3 * 24 * 60 * 60_000).toISOString(),
        nowMs,
      ),
    ).toBe("Last refreshed 3 days ago")
  })
})
