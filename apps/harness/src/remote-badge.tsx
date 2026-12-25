import { useOpenRemoteUsage } from "./remote-usage-dialog.js"
import { cx, ui } from "./ui.js"

/** Marks a Work Item started with Implement remotely and opens its AWS usage. */
export function RemoteBadge({
  workItem,
}: {
  readonly workItem: { readonly id: string; readonly remote: boolean }
}) {
  const openUsage = useOpenRemoteUsage()
  if (!workItem.remote) return null
  return (
    <button
      type="button"
      className={cx(
        ui.statusTag,
        ui.statusTagPlain,
        "cursor-pointer justify-self-start hover:text-ink",
      )}
      title="Runs on an AWS MicroVM. Show its usage and estimated cost."
      aria-haspopup="dialog"
      onClick={() => openUsage(workItem.id)}
    >
      Remote
    </button>
  )
}
