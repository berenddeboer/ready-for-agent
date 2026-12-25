import { useQuery } from "@tanstack/react-query"
import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import { Banner } from "./banner.js"
import { createHarnessGraphqlClient } from "./harness-graphql.js"
import { formatDuration } from "./live-duration.js"
import { cx, ui } from "./ui.js"

const graphql = createHarnessGraphqlClient()

const usageFields = {
  runningMs: true,
  suspendedMs: true,
  estimatedCostUsd: true,
  grossSavingsUsd: true,
} as const

const remoteUsageQuery = (workItemId: string) => ({
  queryKey: ["remoteUsage", workItemId] as const,
  queryFn: async () => {
    const result = await graphql.query({
      remoteUsage: {
        __args: { workItemId },
        ...usageFields,
        attempts: {
          id: true,
          region: true,
          architecture: true,
          vcpus: true,
          memoryMiB: true,
          state: true,
          remainingLifetimeMs: true,
          hourlyRateUsd: true,
          ...usageFields,
        },
      },
    })
    return result.remoteUsage
  },
})

export const REMOTE_ESTIMATE_LIMITS =
  "Estimates in US dollars from observed MicroVM time and the baseline rates recorded at launch, not an AWS invoice. Burst usage, snapshot reads, writes and storage, and data transfer are excluded. Snapshot charges reduce the savings. Model costs are separate."

type RemoteUsage = Awaited<
  ReturnType<ReturnType<typeof remoteUsageQuery>["queryFn"]>
>
type Attempt = RemoteUsage["attempts"][number]
type UsageField = keyof typeof usageFields
type Row = readonly [label: string, value: string]

export const formatUsd = (value: number) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "code",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  }).format(value)

/** Missing data must never read as zero. */
const known = (
  value: number | null | undefined,
  format: (value: number) => string,
) => (value === null || value === undefined ? "Unknown" : format(value))

const usageRows = (
  value: (field: UsageField, format: (value: number) => string) => string,
) =>
  [
    ["Running time", value("runningMs", formatDuration)],
    ["Suspended time", value("suspendedMs", formatDuration)],
    ["Estimated baseline compute", value("estimatedCostUsd", formatUsd)],
    ["Estimated gross suspension savings", value("grossSavingsUsd", formatUsd)],
  ] as const

const attemptRows = (attempt: Attempt): readonly Row[] => [
  ["Provider", "AWS Lambda MicroVMs"],
  ["Region", attempt.region],
  ["Architecture", attempt.architecture === "ARM_64" ? "ARM64" : "x86_64"],
  [
    "Baseline capacity",
    `${attempt.vcpus} vCPU / ${attempt.memoryMiB / 1024} GB`,
  ],
  ["MicroVM state", attempt.state ?? "Not confirmed by AWS"],
  ["Remaining lifetime", known(attempt.remainingLifetimeMs, formatDuration)],
  [
    "Baseline rate",
    known(attempt.hourlyRateUsd, (rate) => `${formatUsd(rate)} per hour`),
  ],
  ...usageRows((field, format) => known(attempt[field], format)),
]

/** A sum that leaves out unknown attempts is only a lower bound. */
export const knownTotal = (
  value: number | null | undefined,
  partial: boolean,
  format: (value: number) => string,
) => known(value, (sum) => `${partial ? "At least " : ""}${format(sum)}`)

const totalRows = (usage: RemoteUsage) =>
  usageRows((field, format) =>
    knownTotal(
      usage[field],
      usage.attempts.some(
        (attempt) => attempt[field] === null || attempt[field] === undefined,
      ),
      format,
    ),
  )

function UsageTable({
  caption,
  rows,
}: {
  readonly caption: string
  readonly rows: readonly Row[]
}) {
  return (
    <table className={ui.dialogTable}>
      <caption className={cx(ui.dialogSectionTitle, "text-left")}>
        {caption}
      </caption>
      <tbody>
        {rows.map(([label, value]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** MicroVM details and estimated AWS cost of one remote Work Item. */
function RemoteUsageDialog({
  workItemId,
  onClose,
}: {
  readonly workItemId: string
  readonly onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const { data, isError } = useQuery({
    ...remoteUsageQuery(workItemId),
    staleTime: 0,
    // Reads recorded observations only, so this does not contact AWS.
    refetchInterval: 5000,
  })

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (!dialog.open) dialog.showModal()
    // Browser Back or Forward leaves the page it was opened on.
    const close = () => dialog.close()
    window.addEventListener("popstate", close)
    return () => window.removeEventListener("popstate", close)
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className={cx(ui.dialogPanel, ui.dialogPanelNarrow)}
      aria-labelledby={titleId}
      onClose={onClose}
    >
      <div className={cx(ui.dialogHeader, ui.dialogHeaderCompact)}>
        <p className={ui.dialogKicker}>Remote execution</p>
        <h2 id={titleId} className={cx(ui.dialogTitle, ui.dialogTitleSm)}>
          Estimated AWS cost
        </h2>
      </div>
      <div className={cx(ui.dialogBody, ui.dialogBodyCompact)}>
        {isError ? (
          <Banner
            className={ui.bannerCompact}
            tone="alarm"
            tag="Error"
            role="alert"
          >
            Could not load the latest MicroVM usage.
          </Banner>
        ) : null}
        {data === undefined ? (
          isError ? null : (
            <p className={ui.dialogLoading}>Loading MicroVM usage…</p>
          )
        ) : data.attempts.length === 0 ? (
          <p className={ui.dialogFieldHint}>
            No MicroVM has been launched yet.
          </p>
        ) : (
          <>
            {data.attempts.length > 1 ? (
              <UsageTable
                caption={`All ${data.attempts.length} MicroVMs`}
                rows={totalRows(data)}
              />
            ) : null}
            {data.attempts
              .map((attempt, index) => (
                <UsageTable
                  key={attempt.id}
                  caption={`MicroVM ${index + 1}`}
                  rows={attemptRows(attempt)}
                />
              ))
              .reverse()}
          </>
        )}
        <p className={ui.dialogFieldHint}>{REMOTE_ESTIMATE_LIMITS}</p>
      </div>
      <div className={cx(ui.dialogFooter, ui.dialogFooterCompact)}>
        <button
          type="button"
          className={ui.plateMini}
          onClick={() => dialogRef.current?.close()}
        >
          Close
        </button>
      </div>
    </dialog>
  )
}

const OpenRemoteUsage = createContext<(workItemId: string) => void>(() => {})

/** Opens the AWS usage of a remote Work Item. */
export const useOpenRemoteUsage = () => useContext(OpenRemoteUsage)

/**
 * Owns the usage dialog above the pages: a Work Item's card is rebuilt when it
 * changes lanes, and that must not close the dialog.
 */
export function RemoteUsageProvider({
  children,
}: {
  readonly children: ReactNode
}) {
  const [workItemId, setWorkItemId] = useState<string | null>(null)
  return (
    <OpenRemoteUsage value={setWorkItemId}>
      {children}
      {workItemId === null ? null : (
        <RemoteUsageDialog
          workItemId={workItemId}
          onClose={() => setWorkItemId(null)}
        />
      )}
    </OpenRemoteUsage>
  )
}
