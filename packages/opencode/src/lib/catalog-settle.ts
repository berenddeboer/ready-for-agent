import { Clock, Duration, Effect } from "effect"
import {
  AgentBackendConfigError,
  type AgentBackendError,
  AgentBackendTimeoutError,
} from "@ready-for-agent/agent-backend"
import {
  OPENCODE_CATALOG_EMPTY_MESSAGE,
  parseOpencodeModelCatalog,
  providerConfigActive,
} from "./parse-model-catalog.js"

const CATALOG_SETTLE_POLL_MS = 150

/**
 * Poll a fresh OpenCode server until its provider configuration is active and
 * the model catalog is not empty, for at most `settleWindowMs`.
 */
export const settleModelCatalog = Effect.fn("Opencode.settleModelCatalog")(
  function* (input: {
    readonly settleWindowMs: number
    readonly read: (
      path: "/api/plugin" | "/api/model",
      timeout: Duration.Duration,
    ) => Effect.Effect<{ readonly stdout: string }, AgentBackendError>
  }) {
    const deadline = (yield* Clock.currentTimeMillis) + input.settleWindowMs
    let empty = false
    const read = (path: "/api/plugin" | "/api/model") =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          input.read(path, Duration.millis(Math.max(1, deadline - now))),
        ),
        // Expiry in a final retry must preserve an observed empty catalog.
        Effect.mapError((error) =>
          empty && error instanceof AgentBackendTimeoutError
            ? new AgentBackendConfigError({
                message: OPENCODE_CATALOG_EMPTY_MESSAGE,
              })
            : error,
        ),
      )

    // OpenCode publishes the plugin inventory after registration.
    // Even identical nonempty model snapshots can precede this.
    while ((yield* Clock.currentTimeMillis) < deadline) {
      const active = providerConfigActive((yield* read("/api/plugin")).stdout)
      if (active) {
        const models = yield* read("/api/model")
        const catalog = parseOpencodeModelCatalog(models.stdout)
        if (catalog.kind !== "empty") return catalog
        empty = true
      }
      yield* Effect.sleep(Duration.millis(CATALOG_SETTLE_POLL_MS))
    }
    return yield* new AgentBackendConfigError({
      message: empty
        ? OPENCODE_CATALOG_EMPTY_MESSAGE
        : "OpenCode provider configuration did not become ready. Recheck Agent Backend.",
    })
  },
)
