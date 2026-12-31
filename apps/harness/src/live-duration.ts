import { useEffect, useState } from "react"
import { formatClockDuration } from "./format-clock-duration.js"

/** Statuses that show a wall-clock-advancing duration in the UI. */
export function isLiveDurationStatus(status: string): boolean {
  return status === "RUNNING"
}

/**
 * Duration to display for a lifecycle label.
 * While running, advances from the last authoritative snapshot using local wall clock.
 */
export function liveDurationMs(
  durationMs: number | null,
  isRunning: boolean,
  snapshotAtMs: number,
  nowMs: number,
): number | null {
  if (durationMs === null) return null
  if (!isRunning || snapshotAtMs <= 0) return durationMs
  return durationMs + Math.max(0, nowMs - snapshotAtMs)
}

/** Formats a duration for step labels, e.g. "3s" or "4m 15s". */
export function formatDuration(ms: number): string {
  return formatClockDuration({ ms, style: "spaced" })
}

/**
 * Total wall-clock elapsed time for a Work Item from creation to last state
 * transition (for terminal items: end of the run).
 */
export function totalElapsedMs(
  createdAt: string,
  stateReadyAt: string,
): number {
  return Math.max(
    0,
    new Date(stateReadyAt).getTime() - new Date(createdAt).getTime(),
  )
}

/** Formats job start time as a relative phrase, e.g. "Started 15 min ago". */
export function formatStartedAgo(iso: string, nowMs: number): string {
  return formatRelativeAgo(iso, nowMs, "Started")
}

/**
 * Relative age phrase for terminal archive rows, e.g. "Merged 38 min ago",
 * "Withdrawn 2 d ago", "Finished yesterday".
 */
export function formatTerminalAgo(
  iso: string,
  verb: "Merged" | "Withdrawn" | "Finished",
  nowMs: number,
): string {
  return formatRelativeAgo(iso, nowMs, verb)
}

function formatRelativeAgo(iso: string, nowMs: number, verb: string): string {
  const elapsedMs = Math.max(0, nowMs - new Date(iso).getTime())
  const seconds = Math.floor(elapsedMs / 1000)
  if (seconds < 60) return `${verb} just now`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${verb} ${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    if (verb === "Started") {
      return hours === 1 ? `${verb} 1 hour ago` : `${verb} ${hours} hours ago`
    }
    // Archive prototype prefers compact "2 h ago".
    return hours === 1 ? `${verb} 1 h ago` : `${verb} ${hours} h ago`
  }
  const days = Math.floor(hours / 24)
  if (verb !== "Started") {
    return days === 1 ? `${verb} yesterday` : `${verb} ${days} d ago`
  }
  return days === 1 ? `${verb} 1 day ago` : `${verb} ${days} days ago`
}

/** Short session id for archive meta, e.g. "9a2c…55e8". */
export function formatSessionShort(sessionId: string): string {
  if (sessionId.length <= 10) return sessionId
  return `${sessionId.slice(0, 4)}…${sessionId.slice(-4)}`
}

/** Worktree leaf name for archive meta, e.g. "worktree3". */
export function worktreeLeafName(worktreePath: string): string {
  const normalized = worktreePath.replace(/[/\\]+$/, "")
  const parts = normalized.split(/[/\\]/)
  const leaf = parts[parts.length - 1]
  return leaf !== undefined && leaf !== "" ? leaf : worktreePath
}

/** Match the minute, hour and day boundaries in formatRelativeAgo. */
function untilAgeChanges(then: number, now: number): number {
  const age = now - then
  const unit =
    age < 3_600_000 ? 60_000 : age < 86_400_000 ? 3_600_000 : 86_400_000
  return unit - (Math.max(0, age) % unit)
}

/** Tick live durations regularly, but wake idle cards only when their label changes. */
export function useNowMs(
  tick: number | { relativeTo: string } | false,
): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  const schedule = typeof tick === "object" ? tick.relativeTo : tick
  useEffect(() => {
    if (schedule === false) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      clearTimeout(timer)
      if (document.visibilityState === "hidden") return
      const now = Date.now()
      setNowMs(now)
      const delay =
        typeof schedule === "number"
          ? schedule
          : untilAgeChanges(Date.parse(schedule), now)
      if (Number.isFinite(delay)) timer = setTimeout(refresh, delay)
    }
    refresh()
    document.addEventListener("visibilitychange", refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [schedule])
  return nowMs
}
