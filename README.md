# Ready for Agent: Clanker Harness for 150+ PRs a week

Ready for Agent is a low-friction way to get more out of your existing
coding agent.

You create tickets in GitHub, GitLab, Azure DevOps, or Linear. Ready
for Agent takes it from there — implementing the changes, reviewing
the code, submitting a PR, watching CI checks, and even merging if you
allow it.

You design, you architect, you verify where needed — the harness removes
the babysitting between issue and merged PR.

To get started, label tickets with `ready-for-agent` (a Boards tag on
Azure DevOps). Add the repo to ready-for-agent. The tickets will then
show up, and you simply click implement to start the work. The Kanban
board gives you a great view of work in progress, what is stalled, and
what needs attention.

<img src="ready-for-agent.png" alt="Ready for Agent" width="90%" />

Watch [the introduction
video](https://www.youtube.com/watch?v=TK1OeQZswiQ) to see the tool in
action.

## Contents

- [Quick start](#quick-start)
- [Requirements](#requirements)
- [Upgrade notes](docs/upgrading.md)
- [Features](#features)
- [How it works](#how-it-works)
- [Configuration](#configuration)
  - [Supported ticket systems](#supported-ticket-systems)
    - [GitHub](#github)
    - [GitLab](#gitlab)
    - [Azure DevOps](#azure-devops)
    - [Linear](#linear)
  - [Supported forges](#supported-forges)
- [Viewing sessions](#viewing-sessions)
- [Command reference](#command-reference)
- [Troubleshooting](#troubleshooting)
- [Frequently Asked Questions](#frequently-asked-questions)
- [Glossary](#glossary)
- [Architecture](#architecture)
- [Contributing](#contributing)
- [License](#license)
- [Related work](#related-work)

## Quick start

1. Install the [prerequisites](#requirements) and have them on your PATH:
   [git](https://git-scm.com/), the [GitHub CLI
   (`gh`)](https://cli.github.com/), and at least one coding agent —
   [OpenCode 2](https://opencode.ai/v2/),
   [Codex](https://github.com/openai/codex), [Grok
   Build](https://docs.x.ai/), or [Claude
   Code](https://docs.anthropic.com/en/docs/claude-code) —
   authenticated per its own documentation.
2. Start the harness:

   ```bash
   npx ready-for-agent@latest
   ```

   Or install it once with `npm install -g ready-for-agent` and run
   `ready-for-agent`. The UI opens at
   [http://127.0.0.1:6056/](http://127.0.0.1:6056/). On first run it
   takes you to Settings to pick your coding agent and a default build
   model and effort (thinking). This is the same on macOS, Windows and
   Linux.

3. Add a local Git repo from the UI. After start, the blank slate
   prompts you to pick the first repository:

   - Use **Browse…** when shown (Windows, macOS, and typical Linux
     desktops), or paste a host path into the field.
   - Click **Inspect**, confirm the forge identity, then **Confirm and
     add**.

   <img src="docs/add-repository-blank-slate.png" alt="Blank slate: add a repository from the UI (Browse, path field, or CLI)" width="75%" />

   Advanced: once the harness is running, you can also add from a
   shell. The path must be a git repository with a GitHub, GitLab, or
   Azure DevOps remote:

   ```bash
   ready-for-agent add /path/to/local/repo
   ```

   To use Linear with a GitHub repository, change **Issue Tracker** to
   **Linear** in the repository settings after adding it. Setup prompts
   you for a separate Linear API key — see [Linear](#linear).

4. Mark a Ready Issue: label a GitHub, GitLab, or Linear issue
   `ready-for-agent`, or tag an Azure Boards work item
   `ready-for-agent`. On GitHub, move issues out of **Backlog** to
   **Todo** when you're ready; issues without a status can also appear.
   By default only
   issues you authored are listed — see
   [Troubleshooting](#troubleshooting). Azure specifics (PAT, empty
   repos, Merge Policy) are in [Azure DevOps](#azure-devops).

5. Go to the `/repos` page to see your issues:

<img src="docs/repos-page.png" alt="Ready for Agent repos" width="90%" />

6. Click the **implement** button to run it end to end — implement,
   review, PR

<img src="docs/repos-implement-button.png" alt="Ready for Agent implement issue button" width="90%" />

   Alternatively you can open the issue's kebab menu and pick **Build
   only** to stop before the PR and inspect the work yourself.

<img src="docs/repos-implement-locally.png" alt="Ready for Agent Build only menu option" width="90%" />

## Requirements

Ready for Agent runs from a normal terminal on macOS, Windows and Linux (x64
and arm64). Older Linux distributions, containers and WSL work too. No virtual
machine or special setup is needed.

How well leftover background processes are cleaned up depends on the host. The
harness picks the best method at startup and says so if it is the basic one. See
[local process ownership](docs/process-ownership.md) for the differences and
troubleshooting.

**Always required on PATH** (start fails fast if missing):

- [git](https://git-scm.com/)

**Forge-specific tools** (required only when at least one repository
uses that Forge):

- [GitHub CLI (`gh`)](https://cli.github.com/) for GitHub repositories
- [GitLab CLI (`glab`)](https://docs.gitlab.com/cli/) for GitLab repositories.
  Authenticate `glab` for each repository's Forge Host.
- Azure DevOps: no CLI. Set `AZURE_DEVOPS_EXT_PAT` to a personal
  access token. See [Azure DevOps](#azure-devops) and the
  [token scopes ticket](https://github.com/berenddeboer/ready-for-agent/issues/1213).

Forge tokens need specific scopes for poll, push, Create PR, Watch,
Merge PR, and close-out. Azure DevOps in particular: git push and
Create PR can succeed with a narrower PAT than Merge PR — that split
is how a “working” token still fails every ticket at merge. See
[Forge token scopes](docs/forge-token-scopes.md).

**Coding agents** are soft prerequisites: they are inspected after
the harness starts and never block the process or UI from starting. A
missing or broken selected backend (default is OpenCode) is shown as
**Agent Backend Unavailable**; open Settings to choose another
backend, reinstall the CLI, or use Recheck after fixing it:

- [OpenCode 2](https://opencode.ai/v2/) (`opencode` on PATH). OpenCode 1 is not supported. The contract baseline and how to run it are in [packages/opencode/CLI-CONTRACT.md](packages/opencode/CLI-CONTRACT.md).
- [Codex](https://github.com/openai/codex) (`codex` on PATH). Codex Build
  0.153.4 or later is the supported baseline so Settings can list GPT-6
  Astra and current reasoning options. After upgrading Codex, use Recheck
  Agent Backend. A custom `model_provider` is inspected from the CLI's
  bundled catalog only — not that provider's deployment IDs — and never
  runs the provider token helper during inspect.
- [Grok Build](https://docs.x.ai/) (`grok` on PATH)
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code)
  (`claude` on PATH)

We assume your coding agent is installed and authenticated — see its
own documentation. To run Claude Code through Amazon Bedrock instead
of a first-party login, see
[docs/claude-code-amazon-bedrock.md](docs/claude-code-amazon-bedrock.md).

You also need:

- A repo cloned locally, either "normally" or as a bare clone
  (recommended). Install the [git-bare-worktree
  skill](https://github.com/berenddeboer/git-bare-worktree) and let
  your agent create this setup for you: `npx skills@latest add
  berenddeboer/git-bare-worktree --global`
- Ideally, a CI pipeline with automated build/test and an AI code
  review.

The harness is designed to run on your local laptop. This avoids
cloud costs — you already paid for an extensive machine — and your
machine is already set up for your repo, so you avoid the setup
issues that come with running compute in the cloud.

## Features

- Four interchangeable coding agents — OpenCode, Codex, Grok Build,
  and Claude Code — switchable instance-wide.
- Per-repo agent and model overrides: expensive models for hard
  repos, cheaper ones for the rest.
- Per-repo Merge Policy: Off (human merge), Classify (risk-assessed
  merge), or Always (skip classify; no CI is green only for Always).
- "Build only" to inspect the work before any commit or PR
  exists.
- Select a parent issue and it implements all child issues.
- Optionally include `ready-for-agent` issues created by any author,
  not just issues you created yourself.
- Runs on your laptop against your existing local clone — no cloud
  spend, no environment drift.
- Works with your existing Claude (or other) subscription rather than
  metered API billing.
- GitHub, GitLab, and Azure DevOps support, plus Linear issues paired
  with GitHub repositories.
- Human in the loop where you want it: you design, you architect, you
  verify.
- [MCP](#mcp) lets your AI assistant start work, check progress, and retry
  failed tasks.
- [Grok Bot triggers](#grok-bot-triggers) run routines when new work arrives,
  an item needs your attention, or a PR merges.

## How it works

The harness is a loop around issues marked `ready-for-agent` (a GitHub,
GitLab, or Linear label, or an Azure Boards tag): it only shows those, you
pick the ones to work on, and it autonomously completes them using
your selected coding agent. For each issue it creates a fresh
worktree, installs packages, and asks the headless agent to implement
the issue, review the code, create a PR, and merge if allowed.

We assume you follow the process below. Steps 1 to 3 are you. Steps 4
and 5 are the harness.

<img src="docs/way-of-working.png" alt="Way of Working" width="40%" />

The goal of this clanker harness is to get you to that 150+ PRs a
week nirvana. It does that by removing the time spent babysitting an
agent and guiding it through the implementation, review, commit, and
PR status-check stages.

It works very well if you follow [the Matt Pocock
workflow](https://www.youtube.com/watch?v=M6mYodf0dJM): start a
grilling session, create a specification (`/to-spec`), then create
tickets (`/to-tickets`). These tickets will be labeled with
`ready-for-agent`, and show up immediately in the harness. Install his
[Skills for Real Engineers](https://github.com/mattpocock/skills) to
get started with this kind of workflow.

But as long as an issue has the `ready-for-agent` label (or Azure
Boards tag), this tool can work on it.

### Working on issues

Currently the harness does not automatically pick issues to work
on. Click on the kebab menu and implement an issue end to end via
"Implement now".

Each Repository has a Merge Policy. New Repositories start at Off —
a human must merge. Classify runs Decide PR Merge and only low-risk
PRs merge unattended. Always skips Classify and, after the Check-Start
Deadline, treats an absence of CI as green. Pending, failed, and
Expected checks still block.

Pick the "Build only" option to implement the issue in the new
worktree, but without creating a PR yet. This allows you to test and
verify before a commit or PR exists.

## Configuration

### Stop opening a browser window

Disable opening a browser window with:

```bash
ready-for-agent --no-open
# or
NO_BROWSER=1 ready-for-agent
```

### Show experimental features

Remote execution on AWS MicroVMs is experimental. Its settings and the
**Implement remotely** action are hidden unless you start with:

```bash
ready-for-agent --experimental
```

The flag applies to that run only. Saved settings are kept without it.

### Use a different port

Use a different port than 6056:

```bash
PORT=7000 ready-for-agent
```

### Listen on all interfaces (or a specific address)

By default the Harness binds loopback only (`127.0.0.1`). To reach the UI or
GraphQL from another machine, container, or remote desktop, opt in with
Vite-style `--host` / `HOST`:

```bash
# all interfaces (0.0.0.0)
ready-for-agent start --host
# or
HOST=0.0.0.0 ready-for-agent start

# a single address
ready-for-agent start --host 192.168.1.10
```

The flag wins when both `--host` and `HOST` are set.

**Warning:** Anyone who can reach the harness can change or delete work
without signing in.

When adding a repo via the CLI against a non-default port or host (Harness must
already be running):

```bash
READY_FOR_AGENT_GRAPHQL_URL=http://127.0.0.1:7000/graphql \
  ready-for-agent add /path/to/local/repo

# non-loopback Harness (use a host/port the CLI machine can reach):
READY_FOR_AGENT_GRAPHQL_URL=http://<reachable-host>:<port>/graphql \
  ready-for-agent add /path/to/local/repo
```

### MCP

Connect your AI assistant to `http://127.0.0.1:6056/mcp` to start work,
check progress, or retry failed tasks. See the [command reference](docs/command-reference.md)
and [remote access warning](#listen-on-all-interfaces-or-a-specific-address).

### Per-repo settings

Each repo can override the harness-wide coding agent and build/review
models, and set a Merge Policy (Off, Classify, or Always). This allows
you to configure more expensive models for more complex code, and
cheaper models for others. New Repositories default to Off. For a
no-CI Azure DevOps repo, Always is the unattended merge setting — see
[Azure DevOps](#azure-devops).

### Grok Bot triggers

Ready for Agent supports [Grok Bot triggers](docs/grok-bot-triggers.md).
Ask Grok Bot to help you set them up for new work, items that need your
attention, or merged pull requests.

To use a custom webhook configuration file, set `READY_FOR_AGENT_WEBHOOKS_FILE`
to its path and restart the harness.

### Supported ticket systems

Ready for Agent supports GitHub Issues, GitLab Issues, Azure Boards,
and Linear. Adding a repository automatically selects its code host's
issue tracker. To use Linear, add a GitHub repository first, then
change its issue tracker in the repository settings.

#### GitHub

GitHub Issues is the default tracker for GitHub repositories.
Authenticate with the GitHub CLI (`gh`) and label issues `ready-for-agent`.

Keep issues in **Backlog** until you're ready to implement them. Move
them to **Todo** when you're ready. The harness changes **Todo** to
**In progress** when the build starts. Issues without a status can
still appear.

#### GitLab

GitLab Issues is the default tracker for GitLab repositories.
Authenticate with the GitLab CLI (`glab`) for your GitLab host and
label issues `ready-for-agent`.

#### Azure DevOps

Azure DevOps is a first-class Forge. Ready discovery is a Boards tag
`ready-for-agent`, not a label. Auth is the ambient
`AZURE_DEVOPS_EXT_PAT` environment variable until credential UX
ships. A repo with no default branch is not usable until `main` (or
equivalent) exists. Default Merge Policy is Off; Always is required to
auto-merge a no-CI Azure repo. After a successful merge, if the Boards
item is still open the harness completes it.

Details: [docs/azure-devops.md](docs/azure-devops.md). Token scopes:
[issue #1213](https://github.com/berenddeboer/ready-for-agent/issues/1213).

#### Linear

Linear is supported as an issue tracker for GitHub repositories:
issues live in Linear, while code, pull requests, reviews, and CI
remain on GitHub.

After initial repository setup:

1. Open the repository settings and change **Issue Tracker** from
   **GitHub** to **Linear**.
2. Supply a **personal Linear API key**, separate from your GitHub
   credentials. If it is missing, the UI prompts you to create one
   and offers **Store in Keymaxxer** if you use the optional
   [Keymaxxer credential store](https://github.com/glommer/keymaxxer).
   Otherwise, set the `LINEAR_API_KEY` environment variable before
   starting the harness.
3. Select the **Linear project** to map to this repository, choose
   the **In Progress** and **Done** statuses for its teams, and save.

Only open issues in the mapped project with the `ready-for-agent`
label are candidates. By default, only issues you authored are
included; enable **Include all Issue Authors** in the repository
settings to include other authors. The harness moves issues to
In Progress when work starts and Done after a confirmed merge or a
successful outcome requiring no code changes.

### Supported forges

A forge hosts your Git repository, pull requests, code reviews, and CI.
Ready for Agent supports:

- **GitHub** — authenticate with the GitHub CLI (`gh`).
- **GitLab** — authenticate with the GitLab CLI (`glab`) for your GitLab host.
- **Azure DevOps** — authenticate with a personal access token via
  `AZURE_DEVOPS_EXT_PAT`.

The issue tracker can be separate from the forge: Linear issues are
currently supported with GitHub repositories.

## Viewing sessions

For OpenCode or Claude Code, click the session ID in Ready for Agent,
then choose **View session** to open it in your browser.

<img src="docs/view-session.png" alt="OpenCode session details with the View session button next to Close" />

For other coding agents, or if **View session** is unavailable, use
`ready-for-agent jump` followed by the session ID to continue in your
terminal or tmux. For example:

```bash
ready-for-agent jump 85312e9f-9c57-42ef-9757-b2512cee57cd
```

Outside tmux, Jump uses the environment of the terminal you typed it in.
Inside tmux, Jump starts your interactive shell in the worktree first, so
the shell startup you already use (for example direnv or mise) can activate
that project, and then replaces the shell with the agent from that shell's
PATH. Jump does not configure those tools. A tmux server can still pass
through variables from when it started. Shell startup that consumes typed
input or activates the environment asynchronously is not supported.

## Command reference

See the [full CLI reference](docs/command-reference.md) for all commands,
flags, environment variables, and shell-completion instructions.

## Troubleshooting

### Startup fails with "Required host tools are missing from PATH"

Install the listed tools. Only `git` and the Forge requirement for
your repositories (`gh` for GitHub, `glab` for GitLab,
`AZURE_DEVOPS_EXT_PAT` for Azure DevOps) block startup. A missing
coding agent never does — it shows as Unavailable instead (see
below).

### Startup fails with SIGILL / "Illegal instruction"

The published Linux x64 binary is compiled with Bun's
`bun-linux-x64-baseline` target so CPUs with SSE4.2 but without
AVX2/BMI2 (for example Ivy Bridge) can run it. Older x64 CPUs without
SSE4.2 remain unsupported. If an older install still dies with `SIGILL`
or `Illegal instruction`, reinstall:

```bash
npx ready-for-agent@latest
```

`npx` can swallow the crash and print nothing. Run the platform
binary directly, or look for a launcher message that names
`bun-linux-x64-baseline`. Source checkouts on the same machine are
unaffected (`bun run ready-for-agent`).

### A labelled issue does not show up

- GitHub, GitLab, and Linear: the issue must carry the `ready-for-agent` label.
  Azure DevOps: the Boards work item must carry the `ready-for-agent`
  tag — not a GitHub-style label. The harness only shows those.
- GitHub: if the issue is in **Backlog**, move it to **Todo**. It should
  appear on the next refresh without needing to reapply the label.
- Linear issues must also belong to the project mapped in the
  repository settings — see [Linear](#linear).
- By default only issues **you** authored are listed. If someone else's
  `ready-for-agent` issue is missing, enable **Include all Issue Authors**
  in the repo settings to include issues created by any author.

### The coding agent shows as Unavailable

Its executable is missing from PATH, it is not authenticated, or its version
is unsupported. OpenCode must be version 2; see [Requirements](#requirements).
Fix that and use Recheck in Settings, or pick another backend there.

### Startup fails with "Cannot establish a trusted TLS connection"

Corporate TLS-inspection proxies (Netskope, Zscaler, Palo Alto,
mitmproxy, and similar) present a private root CA. `git`, `gh`, and
`curl` usually trust it via the OS keychain, but Ready for Agent runs
on Bun, which does **not** read that store — every GitHub/GitLab API
call then fails with a certificate error such as
`SELF_SIGNED_CERT_IN_CHAIN`.

On startup the harness probes each configured forge API host. When
TLS trust fails it stops immediately and prints the remedy. Export
your corporate root CA and point Bun at it with
`NODE_EXTRA_CA_CERTS` (honoured by the compiled binary as well):

```bash
# macOS — Netskope example (adjust -c to your proxy CA common name):
security find-certificate -a -c certadmin -p \
  /Library/Keychains/System.keychain > ~/.config/corp-ca.pem
export NODE_EXTRA_CA_CERTS=~/.config/corp-ca.pem

# Linux — use the PEM your IT provides:
export NODE_EXTRA_CA_CERTS=/path/to/corp-root-ca.pem
```

Set the variable in your shell profile (or the service unit that
starts the harness) so it applies on every launch, then restart
`ready-for-agent`.

### Merge PR fails on Azure DevOps with 401/403

Git fetch/push and Create PR can succeed with a narrower PAT than
complete. See [Forge token scopes](docs/forge-token-scopes.md) for
the extra scopes Merge PR needs.

### What if an item fails with an error message?

Agents have strict budgets, so the most common one is that it run out
of tries. Simply click retry.

You can always inspect the session locally if the error message is unclear, for example:

```
opencode -s ses_015198f50ffe6aMS7EDvD1U6ob
```

## Frequently Asked Questions

1. What coding CLI agents are supported?

[OpenCode 2](https://opencode.ai/v2/) (OpenCode 1 is not supported),
[Codex](https://github.com/openai/codex), [Grok
Build](https://docs.x.ai/), and [Claude
Code](https://docs.anthropic.com/en/docs/claude-code). Settings
selects the instance-wide Agent Backend; the change hot-activates on
Save when no Work Items are unfinished. Model catalogs and effort
(thinking) options are backend-local, and build/review preferences
are remembered per backend. Models are always picked from the
backend's current catalog, never typed in. Codex Build discovers that
catalog during inspect and Recheck from the installed CLI.

2. Does the harness support a Forge other than GitHub?

Yes. GitLab and Azure DevOps are first-class Forges. Azure Boards
Ready discovery is a Boards tag `ready-for-agent` (not a label), auth
is `AZURE_DEVOPS_EXT_PAT`, and Merge Policy Always is the unattended
setting when the Azure repo has no CI. See
[Azure DevOps](#azure-devops).

You can also use [Linear](#linear) for issue tracking with a GitHub
repository; GitHub still hosts the code and pull requests.

3. Can I use my Claude subscription?

Yes, since we use Claude Code directly instead of the API, this is
permissible usage.

To follow a Claude Code session in your browser, sign in with a Claude.ai
account and enable [Remote Control at startup](https://code.claude.com/docs/en/remote-control)
in Claude Code (`"remoteControlAtStartup": true` in your user settings).
Open Claude Code in the checkout first to review any trust or permission
prompts. In Ready for Agent, open **Session usage** and choose **View
session** when the connection is ready. Messages you send there become
part of the same conversation. The session runs with the same unattended
tool permissions as automated turns.

Ready for Agent keeps an idle Claude session open with no time limit, so
you can still open it while a Work Item waits for your decision. It closes
when the worktree is cleaned up or the Work Item is reset, when a new
automated turn starts in the same session or checkout, when Claude exits or
ends the session, or when the harness shuts down. Each unfinished Work Item
can therefore keep one idle Claude process in memory.

Automated turns wait for Claude to finish all Stop hooks. A new turn
reconnects to the same session, so the link may disappear briefly. If a
browser prompt is active, finish it before retrying automation. If a browser
prompt never returns to idle, the harness disconnects after 30 minutes
without hook activity.

The harness uses temporary HTTP hooks on localhost and leaves your hook
configuration untouched. It checks Claude’s local session status to confirm
completion and show the current link. If a prompt cannot be confirmed, the
turn fails without resending it.

Interactive turns require Claude Code 2.1.335 or later on Linux with HTTP
hooks enabled. If an HTTP hook allowlist excludes the local callback, the
harness uses headless Claude Code. It also uses headless mode with Remote
Control off, older versions, API keys, Amazon Bedrock, or prompts over 64 KiB.
**Show tail** is available in either mode.

4. Can I run Claude Code through Amazon Bedrock?

Yes. See
[docs/claude-code-amazon-bedrock.md](docs/claude-code-amazon-bedrock.md).

5. Can I implement something locally, and then verify the work myself?

Yes — pick "Build only" from the kebab menu; see [Working on
issues](#working-on-issues).

6. Can I use a different model or coding agent per repo?

Yes — see [Per-repo settings](#per-repo-settings).

7. Does ready-for-agent help me to create GitHub issues?

No, this tool deliberately starts with existing issues. Creating these
issues is a very different scope. It falls into the category of a
software factory. [Victor Savkin](https://x.com/victorsavkin) has done
a very nice [write-up of what these tools
do](https://x.com/victorsavkin/status/2085381771516846093): they start
with finding work, they are not explorer work or creating work.

## Glossary

- **Clanker** — affectionate slang for a robot; here, the coding
  agent doing the work.
- **Harness** — this tool: the deterministic loop that steers
  clankers from issue to merged PR.
- **Forge** — the code-hosting platform for a repository: GitHub,
  GitLab, or Azure DevOps.
- **Agent Backend** — the coding-agent CLI the harness drives:
  OpenCode, Codex, Grok Build, or Claude Code.
- **Work Item** — one attempt to complete an issue through the work
  lifecycle, from implementation to merged PR.
- **Agent Turn** — one unattended invocation of the coding agent
  within a Work Item.
- **Needs Human** — a Work Item state where the harness cannot
  continue autonomously and hands back to you, recording why.
- **Recheck** — a Settings action that revalidates a coding agent and
  refreshes its model catalog.
- **Metaharness** — a harness that steers agent harnesses; see
  [metaharness.tools](https://metaharness.tools/).

The full domain language lives in [GLOSSARY.md](GLOSSARY.md), derived
from a versioned ontology under [`ontology/`](ontology/README.md).

## Architecture

Issues in the configured issue tracker remain the source of truth; the local SQLite
database is book-keeping. The backend serves a GraphQL API at
`http://127.0.0.1:6056/graphql`, and the Work Item lifecycle is
driven by a machine-readable ontology rather than ad-hoc enums.
Details in [GLOSSARY.md](GLOSSARY.md),
[ontology/README.md](ontology/README.md),
[AWS Lambda MicroVM setup](docs/aws-microvm.md) and its
[IAM permissions for deploying and running jobs](docs/aws-microvm.md#access),
[Forge token scopes](docs/forge-token-scopes.md), and
[docs/why-agentic-systems-need-ontologies.md](docs/why-agentic-systems-need-ontologies.md).

## Contributing

Contributions welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE).

## Related work

- Inspired by [this blog
  post](https://lovable.dev/blog/85000-in-tokens-later-scaling-agentic-coding-at-lovable)
  from Alexander at Lovable
- ready-for-agent is an example of a
  [metaharness](https://metaharness.tools/).
- Victor Savkin describes [the workflow very
  well](https://x.com/victorsavkin/status/2085381771516846093),
  although we disagree on whether the tooling is always personal, or
  can be generalised a bit. Obviously my take is that with regards to
  GitHub/GitLab/Azure DevOps systems, and a single programmer a tool
  like ready-for-agent can give a significant productivity boost.
