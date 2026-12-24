import { type ReactNode, useEffect, useState } from "react"
import { formatIssueDisplayId } from "@ready-for-agent/lifecycle-model"
import { ImplementRemotelyMenuItem } from "./implement-remotely-menu-item.js"
import { cx, ui } from "./ui.js"

export type IssueActionsMenuProps = {
  readonly displayId: string
  readonly issueId: string
  readonly repositoryId: string
  readonly canImplement: boolean
  readonly canQueue: boolean
  readonly implementPending: boolean
  readonly canImplementCiRepair: boolean
  readonly onImplementNow: () => void
  readonly onImplementCiRepair: () => void
  readonly onImplementWith: () => void
  readonly onImplementLocally: () => void
  /** Null omits Implement remotely. */
  readonly onImplementRemotely: (() => void) | null
  readonly onQueue: () => void
}

/**
 * Actionable Issue kebab: Implement now, Implement CI Gate Bypass (Closed
 * only), Implement with..., Build only, Implement remotely (when offered).
 * Blocked Issues show Queue only. Presentational so menu order and eligibility
 * can be tested without the Repos list.
 */
export function IssueActionsMenu({
  displayId,
  issueId,
  repositoryId,
  canImplement,
  canQueue,
  implementPending,
  canImplementCiRepair,
  onImplementNow,
  onImplementCiRepair,
  onImplementWith,
  onImplementLocally,
  onImplementRemotely,
  onQueue,
}: IssueActionsMenuProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(`[data-issue-menu="${issueId}"]`)) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false)
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [issueId, menuOpen])

  if (!canImplement && !canQueue) {
    return null
  }

  const runMenuAction = (action: () => void) => {
    setMenuOpen(false)
    action()
  }

  return (
    <span className="relative" data-issue-menu={issueId}>
      <button
        type="button"
        className={ui.iconBtn}
        aria-label={`Actions for issue ${formatIssueDisplayId(displayId)}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="1.75" />
          <circle cx="12" cy="12" r="1.75" />
          <circle cx="12" cy="19" r="1.75" />
        </svg>
      </button>
      {menuOpen && (
        <div role="menu" className={cx(ui.menuPanel, "min-w-44")}>
          {canImplement && (
            <>
              <button
                type="button"
                role="menuitem"
                className={ui.menuItem}
                disabled={implementPending}
                onClick={() => runMenuAction(onImplementNow)}
              >
                Implement now
              </button>
              {canImplementCiRepair && (
                <button
                  type="button"
                  role="menuitem"
                  className={ui.menuItem}
                  disabled={implementPending}
                  onClick={() => runMenuAction(onImplementCiRepair)}
                >
                  Implement CI Gate Bypass
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className={ui.menuItem}
                disabled={implementPending}
                onClick={() => runMenuAction(onImplementWith)}
              >
                Implement with...
              </button>
              <button
                type="button"
                role="menuitem"
                className={ui.menuItem}
                disabled={implementPending}
                onClick={() => runMenuAction(onImplementLocally)}
              >
                Build only
              </button>
              {onImplementRemotely !== null && (
                <ImplementRemotelyMenuItem
                  repositoryId={repositoryId}
                  pending={implementPending}
                  onSelect={() => runMenuAction(onImplementRemotely)}
                />
              )}
            </>
          )}
          {canQueue && (
            <button
              type="button"
              role="menuitem"
              className={ui.menuItem}
              disabled={implementPending}
              onClick={() => runMenuAction(onQueue)}
            >
              Queue
            </button>
          )}
        </div>
      )}
    </span>
  )
}
