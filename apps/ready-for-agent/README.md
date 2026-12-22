# ready-for-agent (monorepo)

Unified operator binary for Ready for Agent: start the Harness and run operator
commands against its GraphQL endpoint.

**npm package README:** the published `ready-for-agent` package ships the
repository root [README.md](../../README.md) (install and usage). Release
staging (`apply-publish-versions --for-publish`) copies that file over this one
for the npm tarball. Keep monorepo / package-shape notes here for contributors.

Monorepo development: [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Public package shape

The publishable launcher is this package (`ready-for-agent`) with a Node-compatible
bin that selects the host platform binary from optional dependencies:

- `ready-for-agent-linux-x64`
- `ready-for-agent-linux-arm64`
- `ready-for-agent-darwin-x64`
- `ready-for-agent-darwin-arm64`
- `ready-for-agent-win32-x64`
- `ready-for-agent-win32-arm64`

Compile a host binary into the matching platform package (depends on
`harness:build` and embeds UI assets, GraphQL schema, and migrations):

```bash
bunx nx run ready-for-agent:compile
# or a specific platform key:
bunx nx run ready-for-agent:compile --args=--platform=linux-x64
```

Host and release builds use Bun's [ESM bytecode](https://bun.com/docs/compiler/bytecode#esm-bytecode)
to speed up startup. The CLI uses top-level `await`, so `--bytecode` needs
`--format=esm`. Bun's experimental [`--trim`](https://bun.com/docs/compiler/size)
removes unused runtime APIs to shrink the binary. Trimming disables automatic
loading of `bunfig.toml` by default, so we explicitly enable it with
`--compile-autoload-bunfig`.

To restore the previous build, remove `--bytecode`, `--format=esm`, `--trim` and
`--compile-autoload-bunfig` from `scripts/platform-compile-args.ts` and the
expected arguments in `src/select-platform.test.ts`. Rerun the compile command
above for each affected platform.

The compiled binary boots the production Harness in-process (no monorepo, Nx,
Vite, or external Bun). With Keymaxxer unavailable or `KEYMAXXER_ENABLED=false`,
it uses ambient Forge authentication.

Then the launcher runs that binary without Bun on `PATH`:

```bash
node apps/ready-for-agent/bin/ready-for-agent.js --help
```

Unsupported platforms exit with a clear error from the platform-selection seam
(`bin/select-platform.js`).

Internal `@ready-for-agent/*` workspace packages stay private and are not published.

## Usage (monorepo)

From the repository root:

```bash
bun run ready-for-agent
# or
bun run ready-for-agent start
```

This boots the full Harness (UI + backend) on the existing monorepo dev path
(`harness:dev`), including the Keymaxxer sidecar when available.

Before start, the binary checks that required host tools are on `PATH`: `git`,
plus `gh` when a GitHub Repository exists and
[`glab`](https://docs.gitlab.com/cli/) when a GitLab Repository exists.
Install and authenticate `glab` for the Repository's Forge Host. Azure DevOps
needs no CLI; set `AZURE_DEVOPS_EXT_PAT` when an Azure DevOps Repository exists.
See [Azure DevOps](../../docs/azure-devops.md). Selected Agent
Backend executables are inspected after start; a missing or broken CLI marks
that backend Unavailable and opens Settings, but never blocks the process or UI
from starting. The AWS CLI is **not** required for Claude Code Bedrock profile
discovery (bundled AWS SDK). Missing required base or Forge tools fail
immediately with install hints. Keymaxxer is optional
(`KEYMAXXER_ENTRYPOINT` or `keymaxxer` on PATH); ambient Forge auth still works
without it.

On successful start the default browser opens to the local UI
(`http://127.0.0.1:6056/` by default). Disable with:

```bash
bun run ready-for-agent --no-open
# or
NO_BROWSER=1 bun run ready-for-agent
```

Bind host defaults to loopback. Opt into all interfaces or a specific address
with Vite-style `--host` / `HOST` (Sidecar stays on `127.0.0.1`):

```bash
bun run ready-for-agent start --host
HOST=0.0.0.0 bun run ready-for-agent start
bun run ready-for-agent start --host 192.168.1.10
```

### Application data

By default, product state is stored under the platform data directory:

- Linux: `$XDG_DATA_HOME/ready-for-agent/` or `~/.local/share/ready-for-agent/`
- macOS: `~/Library/Application Support/ready-for-agent/`
- Windows: `%LOCALAPPDATA%\ready-for-agent\` (or `%USERPROFILE%\AppData\Local\ready-for-agent\`)

The SQLite database file is `ready-for-agent.db` in that directory. Set
`SQLITE_DATABASE_PATH` to use another SQLite/Turso database (this still overrides
the product default). Monorepo `nx run harness:dev` may still default to
`tmp/ready-for-agent.db` when started without the operator binary and without
`SQLITE_DATABASE_PATH`.

Stop the harness completely before opening that database with external write
tooling (CLI, GUI, or a second process). The harness uses single-process default
WAL; concurrent writers are not supported.

### Forge token scopes

Minimum GitHub, GitLab, and Azure DevOps token scopes per lifecycle
step (poll, push, Create PR, Mark PR Ready for Review, Watch, Merge
PR, close-out):
[docs/forge-token-scopes.md](../../docs/forge-token-scopes.md). Azure
complete/merge needs more than git + Create PR.

### Add a repository

For interactive first-run setup, prefer the blank-slate UI after `start`
(Browse… / path field). CLI `add` is for scripting and power-user use.

With the Harness already running:

```bash
bun run ready-for-agent add /path/to/local/repo
```

The command inspects the local git repository, calls the harness GraphQL
endpoint at `http://127.0.0.1:6056/graphql`, and prints the persisted Repository
id, local path, and bare flag. The path must be a git repository with a GitHub,
GitLab, or Azure DevOps remote. An Azure Repos clone with no default branch is
not usable until `main` (or equivalent) exists. `add` does not start the Harness.

Override the endpoint when the harness is available elsewhere (non-default port
or non-loopback bind):

```bash
READY_FOR_AGENT_GRAPHQL_URL=http://127.0.0.1:7000/graphql \
  bun run ready-for-agent add /path/to/local/repo

READY_FOR_AGENT_GRAPHQL_URL=http://<reachable-host>:<port>/graphql \
  bun run ready-for-agent add /path/to/local/repo
```

If the GraphQL endpoint is unreachable, the command fails with a short
harness-not-running message and a single start hint (no network-connectivity
wording or stack trace).

### Remove a GitHub token

Token deletion is a Keymaxxer CLI operation, not an operator binary command:

```bash
keymaxxer rm <SECRET_NAME>
```

After deletion, reload the Harness so it detects the missing credential and
offers the existing Create GitHub token / Store in Keymaxxer flow.

### Upgrade an existing GitHub token

New repository token links preselect the GitHub column of
[docs/forge-token-scopes.md](../../docs/forge-token-scopes.md)
(**Actions** and **Workflows** Read and write, plus Issues, Contents,
Pull requests write, and Commit statuses read). Already-created tokens
are **not** upgraded automatically when the harness changes its
requested permissions. Edit the fine-grained token on GitHub (or
recreate it), then replace the secret in Keymaxxer — or remove the
secret and use Create GitHub token again.

### Help

```bash
bun run ready-for-agent --help
bun run ready-for-agent start --help
bun run ready-for-agent add --help
```
