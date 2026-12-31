import { cx, ui } from "./ui.js"
import { prBadgeClassName } from "./work-item-progress-chrome.js"

function summarizeSpecValidation(summary: string): {
  readonly reportUrl: string | null
  readonly trackerLabel: string
  readonly counts: readonly string[]
} | null {
  const reportUrl =
    summary.match(/^Report:\s*(https:\/\/\S+)/m)?.[1] ??
    summary.match(/^Spec:\s*(https:\/\/\S+)/m)?.[1] ??
    null
  const met = (summary.match(/^### MET\b/gm) ?? []).length
  const unmet = (summary.match(/^### UNMET\b/gm) ?? []).length
  const unverified = (summary.match(/^### UNVERIFIED\b/gm) ?? []).length
  const waived = (summary.match(/^### WAIVED\b/gm) ?? []).length
  const followUps = (
    summary.match(/^- \[.+\]\(<?https?:\/\/[^)\s>]+>?\)$/gm) ?? []
  ).length
  const total = met + unmet + unverified + waived
  if (total === 0 && reportUrl === null) return null

  const counts = [
    met > 0 ? `${met} met` : null,
    unmet > 0 ? `${unmet} unmet` : null,
    unverified > 0 ? `${unverified} unverified` : null,
    waived > 0 ? `${waived} waived` : null,
    followUps > 0
      ? `${followUps} follow-up${followUps === 1 ? "" : "s"}`
      : null,
  ].filter((part): part is string => part !== null)

  let trackerLabel = "tracker"
  if (reportUrl !== null) {
    try {
      const host = new URL(reportUrl).hostname.toLowerCase()
      if (host === "linear.app" || host.endsWith(".linear.app")) {
        trackerLabel = "Linear"
      } else if (host === "github.com" || host.endsWith(".github.com")) {
        trackerLabel = "GitHub"
      }
    } catch {
      // Keep default label.
    }
  }

  return { reportUrl, trackerLabel, counts }
}

/**
 * Compact Spec Validation findings, shared by the Pipeline and Completed cards:
 * counts and a link to the full report. Without a link the stored findings stay
 * collapsed behind a disclosure, and scroll once open so they never stretch
 * neighboring cards.
 */
export function SpecValidationSummary({
  summary,
}: {
  readonly summary: string
}) {
  const rollup = summarizeSpecValidation(summary)
  const counts = rollup?.counts ?? []
  const reportUrl = rollup?.reportUrl ?? null

  return (
    <section
      className={cx("group w-full min-w-0", ui.completionSummary)}
      aria-label="Spec validation findings"
    >
      <div className="grid gap-1">
        {counts.length > 0 && (
          <p className="m-0 font-mono text-xs text-ink">{counts.join(" · ")}</p>
        )}
        {rollup === null && (
          <p
            className={cx(
              ui.completionSummaryP,
              "line-clamp-3 break-words group-has-[[open]]:hidden",
            )}
          >
            {summary}
          </p>
        )}
        {reportUrl !== null ? (
          <a
            className="font-mono text-xs font-semibold text-ink-2 underline decoration-signal underline-offset-4 hover:text-ink"
            href={reportUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            View full report on {rollup?.trackerLabel} ↗
          </a>
        ) : (
          <details className="min-w-0">
            <summary className="cursor-pointer font-mono text-xs font-semibold text-ink-2 hover:text-ink">
              Full findings
            </summary>
            <section
              className="mt-1 max-h-80 overflow-y-auto"
              aria-label="Full findings"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must be able to scroll this region
              tabIndex={0}
            >
              <p className={cx(ui.completionSummaryP, "break-words")}>
                {summary}
              </p>
            </section>
          </details>
        )}
      </div>
    </section>
  )
}

/**
 * Presentational outcome chrome for a Work Item: PR links for changed work, or
 * the distinct No-Change Outcome message, Issue link, and completion summary.
 *
 * `showPullRequestBadge` defaults true. Kanban tickets that promote the PR
 * control into the top status row pass false so the outcome row keeps only the
 * status badge (still linked to the PR when a URL exists).
 */
export function WorkItemOutcomePresentation({
  state,
  statusLabel,
  statusBadgeClassName,
  pullRequestNumber,
  pullRequestUrl,
  completionSummary,
  isSpecValidation = false,
  issueUrl,
  showPullRequestBadge = true,
}: {
  state: string
  statusLabel: string
  statusBadgeClassName: string
  pullRequestNumber: number | null
  pullRequestUrl: string | null
  completionSummary: string | null
  isSpecValidation?: boolean
  issueUrl: string | null
  showPullRequestBadge?: boolean
}) {
  const isNoChangeComplete =
    !isSpecValidation &&
    state === "COMPLETE" &&
    pullRequestNumber === null &&
    completionSummary !== null &&
    completionSummary.trim() !== ""
  const prNumber = pullRequestNumber
  const openPullRequestLabel =
    prNumber === null ? null : `Open pull request #${prNumber}`
  const summary = completionSummary?.trim() ?? ""

  return (
    <>
      <span className="flex flex-wrap items-center justify-end gap-1">
        {showPullRequestBadge &&
          !isNoChangeComplete &&
          pullRequestUrl !== null &&
          prNumber !== null && (
            <a
              className={prBadgeClassName}
              href={pullRequestUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={openPullRequestLabel ?? undefined}
            >
              PR #{prNumber} ↗
            </a>
          )}
        {!isNoChangeComplete &&
        pullRequestUrl !== null &&
        openPullRequestLabel !== null ? (
          <a
            className={`${statusBadgeClassName} no-underline hover:underline`}
            href={pullRequestUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${openPullRequestLabel}: ${statusLabel}`}
          >
            {statusLabel}
          </a>
        ) : (
          <span className={statusBadgeClassName}>{statusLabel}</span>
        )}
      </span>
      {isSpecValidation && summary !== "" && (
        <SpecValidationSummary summary={summary} />
      )}
      {isNoChangeComplete && (
        <div className="mt-1.5 w-full basis-full">
          {issueUrl !== null && issueUrl !== "" ? (
            <a
              className="m-0 font-mono text-xs font-semibold tracking-wide text-ink-2 uppercase underline decoration-signal underline-offset-4 hover:text-ink"
              href={issueUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Issue closed without repository changes
            </a>
          ) : (
            <p className="m-0 font-mono text-xs font-semibold tracking-wide text-ink-2 uppercase">
              Issue closed without repository changes
            </p>
          )}
          {summary !== "" && (
            <section
              className={ui.completionSummary}
              aria-label="Completion summary"
            >
              <p>{summary}</p>
            </section>
          )}
        </div>
      )}
    </>
  )
}
