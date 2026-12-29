# Use the operator's GitHub CLI login for local and remote work

Status: accepted (supersedes ADR 0004 and ADR 0078, and the token and
OpenCode server decisions in ADR 0086)

The Harness has one GitHub identity: the active `gh` account for github.com on
the Harness host. It gets the token with `gh auth token --hostname github.com`
and uses it for GitHub API calls, for its own Git fetches and pushes, and for
remote work. As in `gh`, `GH_TOKEN` and then `GITHUB_TOKEN` take precedence
over the stored login. There is no other source and no fallback.

For its own Git commands the Harness passes the token in an environment
variable, never as an argument or in Git configuration. Local Git hooks, such as
pre-push, inherit it. We accept that because hooks run as the operator, who can
already run `gh auth token`.

Keymaxxer is removed. It needed its own sidecar process, approval prompts,
helper processes and, for OpenCode, a private long-lived server. When that
server exited, Settings showed no models and could not recover while the
Harness kept running. The Harness also depended on a second credential for each
Repository that the operator had to create and keep up to date.

GitLab, Azure DevOps and Linear use their own credentials: `GITLAB_TOKEN` or
`glab`, `AZURE_DEVOPS_EXT_PAT`, and `LINEAR_API_KEY`. The Harness says which one
is missing and how to supply it. Mentions of Keymaxxer in earlier ADRs are
historical.

## Remote work gets the same token

The Harness sends the token to the checkout service of the Work Item's MicroVM,
in the body of a request over the existing authenticated HTTPS channel. It does
so at launch and each time it reconnects, so a new `gh` login reaches a MicroVM
that is resumed. The MicroVM keeps it in one file that only its user can read;
Git and `gh` read it there. It is never in the image, a URL, a command argument,
the environment of other commands, a log or the Harness database. Failed
preparation deletes the file, and terminating the MicroVM discards it.

**This gives the MicroVM everything the operator's token can do, in every
repository it can reach, for as long as the token is valid.** Code in the
repository can read it and has internet access, so the token can outlive the
MicroVM in other hands. We accept that so remote work needs no second
credential, and Settings says so where remote execution is enabled. An operator
who wants less access starts the Harness with `GH_TOKEN` set to a narrower
token, which then applies to the Harness's own local work too.

## Ongoing work uses the operator's OpenCode server

The Harness starts no long-lived OpenCode server. Every operation uses the
shared OpenCode service, or the server in `READY_FOR_AGENT_OPENCODE_SERVER`.
Remote work resolves that server again for each use, so it survives a restart
of the service. Each model catalog inspection still starts a private server and
stops it afterwards, so it works when the shared service is down.

Remote work needs OpenCode's experimental Machine support, which the operator
enables with `"experimental": { "machines": true }`. The Harness checks for it
and explains the setting, but does not edit the operator's configuration.

Local Agent Turns run their commands with the environment of that OpenCode
server, not of the Harness. With a stored `gh` login both use the same account.
An operator who overrides it with `GH_TOKEN` or `GITHUB_TOKEN` must start the
OpenCode service with the same variable, or agents fetch and push as the
service's login. The other Agent Backends inherit the Harness's environment.

## Consequences

- Repository settings and work history carry over. Secret names saved by
  earlier versions are ignored, and vaults are left alone.
- A Repository that depended on a stored token now needs the `gh` account to
  have that access.
- GitHub does not let the author of a pull request approve it. When branch
  protection requires a review, the Harness reports that another person must
  give it.
- A MicroVM launched from an image older than this decision cannot receive a
  newer token. The Harness asks for a new image and a Reset.
