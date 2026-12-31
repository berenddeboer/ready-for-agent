import type { Duration, Effect } from "effect"
import type { AgentBackendConfigError } from "@ready-for-agent/agent-backend"
import type { OpencodeExplicitServer } from "./opencode-v2-client.js"
import type { RemoteCheckoutServer } from "./remote-checkout.js"
import type { OpencodeStartupProbe } from "./startup-activity.js"

export interface OpencodeLayerOptions {
  readonly binary?: string
  readonly defaultTimeout?: Duration.Input
  readonly environment?: Readonly<Record<string, string | undefined>>
  /**
   * Explicit OpenCode server. When set, agent turns and telemetry reads use
   * this URL. When omitted, both use local service discovery. Reads never
   * start the service.
   */
  readonly server?: OpencodeExplicitServer
  /**
   * The same server, as remote checkouts reach it. Resolved for every turn,
   * because the shared service can restart on another address.
   */
  readonly remoteCheckoutServer?: Effect.Effect<
    RemoteCheckoutServer,
    AgentBackendConfigError
  >
  /** Host directory of remote sessions; see `prepareRemoteSessionDirectory`. */
  readonly remoteSessionDirectory?: string
  /**
   * Optional OpenCode SQLite path used only by session-model reassertion.
   * Startup-activity detection does not read this path.
   */
  readonly startupActivityDbPath?: string
  /**
   * Test seam for startup-activity detection. Production probes the V2 API.
   */
  readonly startupActivityProbe?: OpencodeStartupProbe
  /**
   * Startup inactivity window forwarded to the shared CLI runner (default 90s).
   * Tests may shorten it.
   */
  readonly startupTimeout?: Duration.Input
  /**
   * Bound on the export that checks which instructions a session retains
   * (default 30s). Past it, the full prompt is sent. Tests may shorten it.
   */
  readonly historyTimeout?: Duration.Input
}
