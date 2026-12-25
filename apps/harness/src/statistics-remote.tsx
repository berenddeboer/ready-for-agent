import type { UseQueryResult } from "@tanstack/react-query"
import { formatDuration } from "./live-duration.js"
import {
  REMOTE_ESTIMATE_LIMITS,
  formatUsd,
  knownTotal,
} from "./remote-usage-dialog.js"
import {
  StatisticsHeading as Heading,
  StatisticsMetric as Metric,
  statisticsPanel as panel,
} from "./statistics-charts.js"
import type { remoteStatisticsQuery } from "./statistics-query.js"

type RemoteStatistics = Awaited<
  ReturnType<ReturnType<typeof remoteStatisticsQuery>["queryFn"]>
>

const count = (value: number, one: string, many: string) =>
  `${value.toLocaleString()} ${value === 1 ? one : many}`

const usageNote = (total: number, unknown: number) =>
  unknown === 0
    ? `${count(total, "MicroVM", "MicroVMs")} in these dates`
    : `${unknown.toLocaleString()} of ${count(total, "MicroVM", "MicroVMs")} unknown`

function RemoteMetrics({ data }: { readonly data: RemoteStatistics }) {
  const timeNote = usageNote(data.microvmCount, data.unknownTimeCount)
  const costNote = usageNote(data.microvmCount, data.unknownCostCount)
  const unknownTime = data.unknownTimeCount > 0
  const unknownCost = data.unknownCostCount > 0
  return (
    <div className="mt-5 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
      <Metric
        label="Estimated AWS spend"
        value={knownTotal(data.estimatedCostUsd, unknownCost, formatUsd)}
        note={costNote}
      />
      <Metric
        label="Average per completed Work Item"
        value={
          data.completedCount === 0
            ? "—"
            : knownTotal(
                data.averageCostUsd,
                data.completedUnknownCostCount > 0,
                formatUsd,
              )
        }
        note={
          data.completedCount === 0
            ? "No remote Work Item completed in these dates"
            : `${count(data.completedCount, "remote Work Item", "remote Work Items")} completed${
                data.completedUnknownCostCount === 0
                  ? ""
                  : `, ${data.completedUnknownCostCount.toLocaleString()} with unknown cost`
              }`
        }
      />
      <Metric
        label="Estimated gross suspension savings"
        value={knownTotal(data.grossSavingsUsd, unknownCost, formatUsd)}
        note={costNote}
      />
      <Metric
        label="Running time"
        value={knownTotal(data.runningMs, unknownTime, formatDuration)}
        note={timeNote}
      />
      <Metric
        label="Suspended time"
        value={knownTotal(data.suspendedMs, unknownTime, formatDuration)}
        note={timeNote}
      />
    </div>
  )
}

/** Estimated AWS cost of remote work within the selected dates. */
export function RemoteStatisticsPanel({
  query,
}: {
  readonly query: Pick<
    UseQueryResult<RemoteStatistics>,
    "data" | "error" | "isError"
  >
}) {
  const { data } = query
  return (
    <section className={`${panel} mt-7`} aria-label="Remote execution">
      <Heading
        title="Remote execution"
        subtitle="All repositories · only the date filter applies here"
      />
      {query.isError && (
        <p role="alert" className="mt-4 text-sm">
          Could not {data ? "refresh" : "load"} remote execution costs.{" "}
          {query.error?.message}
        </p>
      )}
      {data === undefined ? (
        query.isError ? null : (
          <p className="mt-4 text-sm text-ink-dim">
            Loading remote execution costs…
          </p>
        )
      ) : data.microvmCount === 0 && data.completedCount === 0 ? (
        <p className="mt-4 text-sm text-ink-dim">
          No remote execution in these dates.
        </p>
      ) : (
        <>
          <RemoteMetrics data={data} />
          <p className="mt-5 text-xs text-ink-dim">
            Spend, time and savings count MicroVM usage within these dates,
            including failed, unfinished, abandoned and Reset work. The average
            takes remote Work Items completed in these dates and includes their
            whole lifetime cost, with retries. {REMOTE_ESTIMATE_LIMITS}
          </p>
        </>
      )}
    </section>
  )
}
