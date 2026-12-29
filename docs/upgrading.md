# Upgrading Ready for Agent

## Upgrading to the release without Keymaxxer

**Breaking change:** the harness no longer uses
[Keymaxxer](https://github.com/glommer/keymaxxer). Repositories, settings and
work history carry over, but tokens in a vault are not read any more.

1. GitHub: sign in with `gh auth login` on the harness host. That account needs
   access to every GitHub Repository you configured, with the permissions in
   [Forge token scopes](forge-token-scopes.md). Without `workflow`, pushes that
   change `.github/workflows` fail: run `gh auth refresh --scopes workflow`.
   `GH_TOKEN` and `GITHUB_TOKEN` take precedence over the login; start the
   OpenCode service with the same variable.
2. GitLab: use `glab auth login --hostname <host>` or `GITLAB_TOKEN`. Azure
   DevOps: set `AZURE_DEVOPS_EXT_PAT`. Linear: set `LINEAR_API_KEY`. Restart the
   harness after setting a variable.
3. Remote execution: redeploy the worker image with
   `ready-for-agent sandbox deploy`, and enable
   [Machine support in OpenCode](aws-microvm.md#opencode). The MicroVMs of
   remote Work Items that started before the upgrade cannot receive your new
   login. After deploying, use Retry to
   [replace them](aws-microvm.md#recover-after-a-worker-upgrade); files and
   commits that were not pushed are lost. **A MicroVM now gets your GitHub CLI token, with all
   of its permissions.**
4. Remove `KEYMAXXER_*` variables and, if nothing else uses it, Keymaxxer
   itself. Delete tokens you created only for it on the Forge.

GraphQL removes `keymaxxerWaitingPrompt` and the mutations that stored tokens.
`RepositoryCredential` and `LinearCredential` have `setupInstructions` instead
of secret names.

## Upgrading to 2.0

**Breaking change:** GraphQL no longer exposes the Work Item status
`WAITING_FOR_WORKER_SLOT`. Remove it from queries and filters, and regenerate
any client types from the new schema. The harness automatically schedules
previously waiting Work Items at startup.

Your saved concurrency settings carry over. Review `maxConcurrentWorkItems`
if you used it to cap the number of open Work Items. It now limits how many
resource-intensive tasks can run on this machine at once. For example, with
a limit of two, two builds can run while other Work Items wait for CI.
`maxConcurrentAgentTurns` separately limits simultaneous model turns.

## Upgrading to 1.0

**Breaking change: Ready for Agent 1.0 requires OpenCode 2 when using the
OpenCode backend. OpenCode 1 no longer works.** Other coding agents remain
supported; OpenCode is not required when you select another backend.

Before upgrading from Ready for Agent 0.x:

1. Follow the [OpenCode 2 installation and migration
   instructions](https://opencode.ai/v2/) and authenticate it. Confirm that
   `opencode --version` reports `2.x` in the environment that runs the harness
   (including its systemd user service or scope, if used).
2. If you configure `READY_FOR_AGENT_OPENCODE_SERVER`, upgrade that server to
   OpenCode 2 as well. The harness uses the V2 HTTP API for session telemetry
   and has no OpenCode 1 fallback.
3. Upgrade Ready for Agent (`npm install -g ready-for-agent@latest`, or run
   `npx ready-for-agent@latest`) and restart it. In Settings, use **Recheck
   Agent Backend** and confirm your OpenCode model selection.

An unsupported OpenCode version shows as **Agent Backend Unavailable**; it
does not prevent the UI from starting. Upgrade OpenCode and recheck, or
select another supported backend in Settings.
