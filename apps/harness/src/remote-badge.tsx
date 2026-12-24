import { cx, ui } from "./ui.js"

/** Marks a Work Item started with Implement remotely. */
export function RemoteBadge({
  workItem,
}: {
  readonly workItem: { readonly remote: boolean }
}) {
  if (!workItem.remote) return null
  return (
    <span
      className={cx(ui.statusTag, ui.statusTagPlain, "justify-self-start")}
      title="Runs on an AWS MicroVM"
    >
      Remote
    </span>
  )
}
