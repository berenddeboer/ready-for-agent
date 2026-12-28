# Shared Keymaxxer Sidecar broker

Status: superseded by [ADR 0089](0089-use-the-operators-github-cli-login.md)

Ready for Agent uses a shared backend Keymaxxer Service that never exposes raw secret values. A long-lived **Keymaxxer Sidecar** owns one stdio `keymaxxer serve` keyholder and exposes the four Keymaxxer MCP tools over **Streamable HTTP** on loopback so Harness and every OpenCode process share one vault session and one Allow-session set.

## Topology

- Development and production use the same sidecar process model (not in-process Keymaxxer in the Harness).
- Development uses the `run-with-keymaxxer-sidecar` wrapper so the sidecar survives Vite reloads. Production uses one lifecycle owner (`apps/harness/src/server/production-lifecycle.ts`) that starts the sidecar as a lifecycle-owned child by re-executing the same program in an internal non-product mode (`--ready-for-agent-internal-keymaxxer-sidecar`), captures the stdout bootstrap line `KEYMAXXER_SIDECAR_URL=http://127.0.0.1:<port>/<capability>/mcp` through a private pipe, and keeps that URL in memory only. Compiled binaries need no external Bun runtime and no workspace TypeScript Sidecar entrypoint.
- There is no unauthenticated `/health` route. Readiness is TCP listen; auth is the unguessable path capability (#113).

## Serialization boundaries

The Sidecar's human-dialog lane prevents competing vault unlock and approval
dialogs; it is not a GitHub request queue. An operation holds the lane only
while it may still prompt, so commands run at the same time once they have
started, across all Repositories.

Keymaxxer does not report whether it will prompt, or whether the operator chose
"Allow once" or "Allow session". It does start a command only after every prompt
for it is answered. The Sidecar therefore puts a short **start notice** line in
front of each `keymaxxer_run` command, which creates a private temporary file,
and releases the lane when that file appears or the call settles. The
consequences are:

- The line is visible in the approval dialog and in Keymaxxer's audit log.
- "Allow once", denial and a vault that locks again need no special handling,
  because the Sidecar never guesses whether a secret is still approved.
- A new command, even an approved one, waits while another operation's prompt is
  open. `keymaxxer_add` holds the lane until it finishes.
- If sending the token for a remote launch times out while waiting, the error
  says that Keymaxxer was busy and suggests Retry.

The Harness-owned, process-local **GitHub Operation Coordinator** admits a complete Keymaxxer-backed GitHub
operation before secret lookup and helper dispatch, and keeps its permit until
the helper settles. The Sidecar remains responsible only for vault interaction
and named-secret injection, so it neither owns coordinator state nor derives
GitHub throttling from helper stderr.

## Telling the operator about an open prompt

Silence is the only sign of an open prompt. The Sidecar treats Keymaxxer as
waiting for the operator when, for 5 seconds, a sent command has not given its
start notice, or a secret list (slow only while the vault is locked) or
`keymaxxer_add` has not returned. It then sends one desktop notification
(`notify-send` or `osascript`, best effort) and reports the message at
`GET /<capability>/waiting-prompt` until the prompt is answered or the call
ends. The Harness reads that path while a page is open and shows the message as
a banner. The message names a Repository only from a secret's provider and
account metadata, never a secret name, command or output. If Keymaxxer locks
again on idle, an unlock prompt opened by a command is reported as an approval.

## Security

- Bind `127.0.0.1` only. MCP lives only at `/<capability>/mcp`.
- Requests with an `Origin` header receive **403**. Wrong or missing capability path receives **404**.
- Capability is 32-byte CSPRNG base64url, generated once per sidecar listen. Logs may show host:port only after bootstrap.
- OpenCode receives the capability URL only via forced `OPENCODE_CONFIG_CONTENT` remote MCP config — no Bearer header, no capability files, no ambient `GH_TOKEN` / `GITHUB_TOKEN` in the OpenCode child. On OpenCode 2 that override is applied when the server process starts, not when a CLI client connects to an already-running shared service. While Keymaxxer is enabled, the harness runtime therefore owns one private `opencode serve` process (no `--service`) and routes every OpenCode operation to it. See [ADR 0078](0078-harness-owned-opencode-server.md).

## Credentials

Keymaxxer remains responsible for injecting named secrets into **non-OpenCode** child commands (`keymaxxer_run`). OpenCode is always parented by the Harness and uses Keymaxxer tools through the remote MCP broker for secret-bearing work. Create PR / investigate PR status checks / decide PR merge pre-flight the repository secret **name** and put that name in the prompt; they never inject token values into OpenCode's environment.

The GraphQL credential query and mutation use Keymaxxer metadata only; they never receive a raw secret value. New secrets use a `GITHUB_TOKEN_<OWNER>_<REPOSITORY>` suggestion. If that name is already occupied but its metadata does not match the Repository, setup fails instead of guessing.

## Keyholder

The MCP launcher resolves Keymaxxer as `KEYMAXXER_ENTRYPOINT` when set to an existing path, otherwise the installed `keymaxxer` command on PATH. An existing executable entrypoint is executed directly with `serve`; a source entrypoint (for example `.ts`) is run via Bun for development only. There is no hardcoded developer contrib path. The Keymaxxer child inherits the backend environment except repository-scoped `GITHUB_TOKEN_<OWNER>_<REPO>` values.

## Startup

Keymaxxer Sidecar TCP readiness gates application-server startup. An unreachable or failed configured sidecar stops the application server and never falls back to an in-process client. Initial connection refusal retries for at most five seconds to tolerate process-start ordering; protocol failures after the sidecar responds fail immediately.
