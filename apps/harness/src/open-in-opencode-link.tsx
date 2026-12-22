import { useState } from "react"
import { createHarnessGraphqlClient } from "./harness-graphql.js"
import {
  OPENCODE_SESSION_POPUP_BLOCKED,
  connectOpenCodeWindow,
} from "./open-opencode-session.js"
import { cx, ui } from "./ui.js"

const graphql = createHarnessGraphqlClient()

/** Render in a wrapping flex footer so the full-width link sits above Connect and Close. */
export function OpenCodeSessionActions({
  workItemId,
  sessionUrl,
  onUnavailable,
}: {
  readonly workItemId: string
  readonly sessionUrl: string
  readonly onUnavailable: (message: string) => void
}) {
  const [pending, setPending] = useState(false)
  return (
    <>
      <a
        href={sessionUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={cx(ui.platePrimary, "w-full")}
      >
        Open in OpenCode
      </a>
      <button
        type="button"
        className={ui.plateMini}
        disabled={pending}
        onClick={() => {
          if (pending) return
          setPending(true)
          onUnavailable("")
          void connectOpenCodeWindow({
            sessionUrl,
            openBlank: () => window.open("about:blank", "_blank"),
            request: async () => {
              const result = await graphql.mutation({
                openOpenCodeSession: {
                  __args: { workItemId },
                  connectUrl: true,
                  sessionUrl: true,
                  unavailableReason: true,
                },
              })
              const launch = result.openOpenCodeSession
              if (
                launch.connectUrl !== null &&
                launch.connectUrl !== undefined &&
                launch.sessionUrl !== null &&
                launch.sessionUrl !== undefined
              ) {
                return {
                  connectUrl: launch.connectUrl,
                  sessionUrl: launch.sessionUrl,
                }
              }
              return {
                unavailableReason:
                  launch.unavailableReason ??
                  "OpenCode is unavailable. Check the server and try Connect to OpenCode again.",
              }
            },
          })
            .then((outcome) => {
              if (outcome.kind === "popup-blocked") {
                onUnavailable(OPENCODE_SESSION_POPUP_BLOCKED)
                return
              }
              if (outcome.kind === "unavailable") {
                onUnavailable(outcome.message)
              }
            })
            .catch(() => {
              onUnavailable(
                "Could not connect this browser to the OpenCode server for this Session. Try again.",
              )
            })
            .finally(() => {
              setPending(false)
            })
        }}
      >
        {pending ? "Connecting…" : "Connect to OpenCode"}
      </button>
    </>
  )
}
