# Forge token scopes

Minimum token scopes the harness needs on each Forge, per lifecycle
step. Mint one token that covers the **full lifecycle** row for that
Forge; a narrower token will look “working” until it hits the first
step it cannot perform.

For GitHub the harness uses your GitHub CLI login, or the `GH_TOKEN` or
`GITHUB_TOKEN` it was started with. `gh auth login` grants `repo`; add
permission to push workflow files with `gh auth refresh --scopes workflow`. If
an organization requires single sign-on, authorize the GitHub CLI for it.

Local OpenCode agents run in the OpenCode service, with the environment that
service was started with. If you use `GH_TOKEN` or `GITHUB_TOKEN`, start the
service with the same value, and run `opencode service restart` with the new
value when you change it. Otherwise agents use the service's own `gh` login.

For GitLab, sign in with `glab auth login --hostname <host>` or set
`GITLAB_TOKEN`. For Azure DevOps set `AZURE_DEVOPS_EXT_PAT`. The **Create
token** link on a Repository card without a credential opens the Forge's token
page.

The harness pushes to GitHub over HTTPS with that same login, even when the
clone's remote uses SSH.

## Full lifecycle (mint this)

| Forge | Token | Minimum scopes |
| --- | --- | --- |
| **GitHub** | Fine-grained PAT, **Only select repositories**, this Repository | **Contents**, **Issues**, **Pull requests**, **Actions**, **Workflows**: Read and write. **Commit statuses**: Read-only. **Metadata**: Read-only (automatic). |
| **GitLab** | Personal access token on the Forge Host | `api` and `write_repository` |
| **Azure DevOps** | Organization PAT (`AZURE_DEVOPS_EXT_PAT`) | **Code: Read & write**. **Work Items: Read & write**. **Build: Read**. **Policy: Read** (under **Show all scopes**). |

GitLab’s link prefills `api,write_repository`. Azure’s token page
does not prefill scopes — select the Azure row by hand.

A GitHub CLI login or classic PAT with `repo` and `workflow` also works. Fine-grained
tokens cannot call the Checks API; the harness falls back to Actions
jobs and that 403 is expected.

Spec observation uses **Issues: Read**. If a GitHub Spec has native sub-issues
in other repositories, its credential must be able to read Issues in those
repositories too. An unreadable or incomplete hierarchy does not count as
ready for validation.

Publishing native Spec follow-ups and findings uses **Issues: Read and write**
on GitHub. On Linear, the credential must be able to create and update issues
and post comments in the Spec's project and team. Configure `ready-for-agent`
and `ready-for-human` labels on the original tracker.

## Per step

Each cell is the **minimum for that step alone**. Union the cells for
the steps you actually run; the table above is that union for the
full loop.

| Step | GitHub (fine-grained) | GitLab | Azure DevOps |
| --- | --- | --- | --- |
| poll Ready Issues | **Issues:** Read-only | `read_api` | **Work Items:** Read |
| Build start (native issue status) | **Issues:** Read and write (best effort) | — | — |
| Spec Validation decision comment | **Issues:** Read and write on the parent Spec repository | Not offered | Not offered |
| push | **Contents:** Read and write. **Workflows:** Read and write if the branch includes `.github/workflows/**` | `write_repository` | **Code:** Read & write |
| Create PR | **Pull requests:** Read and write | `api` | **Code:** Read & write. **Work Items:** Read & write (Boards ArtifactLink) |
| Mark PR Ready for Review | **Pull requests:** Read and write | `api` | **Code:** Read & write |
| Watch / status checks | **Actions:** Read and write (job logs and workflow reruns). **Commit statuses:** Read-only | `read_api` | **Code:** Read. **Build:** Read (logs). **Policy:** Read (branch policy evaluations) |
| CI Repair failed-job retry | **Actions:** Read and write (observe and retry failed jobs) | Not offered | Not offered |
| Merge PR | **Pull requests:** Read and write | `api` | **Code:** Read & write (same REST floor as Create PR). **Work Items:** Read & write (`transitionWorkItems` on complete, plus harness close-out if the Boards item is still open) |
| close-out | **Issues:** Read and write | `api` | **Work Items:** Read & write (comment + Completed-category state) |

### Azure DevOps: Merge PR needs more than git + Create PR

Git fetch/push and Create PR succeed with **Code (Read & write)**
alone. Completing the pull request does not: MERGE_PR PATCHes the PR
to `completed` with `transitionWorkItems: true`, then close-out writes
a Boards comment and Completed-category state if the item is still
open. Those need **Work Items (Read & write)** as well.

Azure REST documents both create and complete as **Code (Read & write)**.
Do not mint **Code (Read, write, & manage)** for Merge PR — that
scope is repository administration, not the complete floor.

A PAT that can clone, push, and open a PR will still fail at Merge PR
or close-out until Work Items write is present. Recreate the token;
existing PATs are not upgraded in place.

If complete still 403s after Code write + Work Items write, it is
Azure Repos **Contribute** / complete-PR permission (or a branch
policy), not a missing Code-manage PAT scope.

Create the token at
`https://dev.azure.com/<organization>/_usersSettings/tokens` (New
Token → custom scopes). The Repository-card Create action will use
that same org-scoped page.

## Repository permissions are not PAT scopes

The PAT is necessary but not sufficient. The identity behind the
token still needs Forge-side permission to complete a PR on a
protected branch (GitHub branch protection; GitLab Maintainer/merge
rights; Azure Repos **Contribute** / complete pull requests). Those
are Repository or project permissions, not token scopes.
