# Ready for Agent: operating

Served by ready-for-agent {{CLI_VERSION}}. Command syntax: `ready-for-agent --help` / `--usage`. If the running Harness `version` differs from this CLI, introspect GraphQL before mutating.

These operations write Harness state. `intake` and `implementNow` spend real agent tokens. Reset is documented in `recovery`, not here.

## Repository selectors

`github.com/owner/repo`, `github.com://owner/repo`, `owner/repo`, or a unique final segment such as `repo`. Case-insensitive. Azure DevOps: `dev.azure.com/org/project/repo` or its unique final segment.

## Inspect before launching work

```bash
ready-for-agent candidates <repo>
```

Read-only. Prints current Intake Candidates as versioned JSON. **Always run this before `intake`**, and say how many items `intake` would launch.

```bash
ready-for-agent intake <repo>
```

Starts **every** current candidate. That can be dozens of concurrent agent runs. Prefer `implementNow` for a single issue.

Empty intake exits 0. Partial intake prints the result document on stdout and exits 1.

## Targeted retry, then autonomous retry

Retry creates a new Step Run, keeping the worktree, branch, PR, and Session. Use it when `canRetry` is true.

```bash
ready-for-agent retry <repo> --issue 412
ready-for-agent retry <repo> --work-item wi-...
ready-for-agent retry <repo> --all-retryable
```

`--all-retryable` is *Autonomous Retry*, capped by the Autonomous Retry Budget (default 3 attempts per Work Item at its current step). Explicit `--issue` and `--work-item` retries are not capped. Prefer the targeted form when you already know which item you mean.

Retry is rejected while the Work Item is paused, except an otherwise-retryable idle Needs Human handoff: explicit `--issue` / `--work-item` / UI Retry then clears Pause and continues. `--all-retryable` still skips paused Work Items. Other paused Work Items need Start first.

## Resume a Needs Human handoff (MCP or GraphQL)

Use `status` to find the Work Item and read its `decisionRequest`. When `canResume` is true, call MCP `resume` with `workItemId` and optionally `answer`, or send:

```json
{"query":"mutation($id:ID!,$answer:String){ resumeWorkItem(workItemId:$id,answer:$answer){ id state status } }","variables":{"id":"wi-...","answer":"Keep the current defaults."}}
```

Supply the operator's answer to include it in the resume prompt in the existing session. Omit `answer` if the session already has the context it needs. To confirm selected Spec waivers, use the `specWaiver` argument or the Harness UI.

## Pause and Start (GraphQL)

No CLI verbs. They hold and release a Work Item without destroying anything. Pause does not interrupt a step that is already running.

```json
{"query":"mutation($id:ID!){ pauseWorkItem(workItemId:$id){ id paused status } }","variables":{"id":"wi-..."}}
{"query":"mutation($id:ID!){ startWorkItem(workItemId:$id){ id paused status } }","variables":{"id":"wi-..."}}
```

`interruptWorkItem` stops a *running* step on an already-paused item and keeps the worktree and Session.

## Start one issue (GraphQL)

```json
{"query":"mutation($r:ID!,$n:String!){ implementNow(repositoryId:$r, nativeId:$n){ id state status } }","variables":{"r":"repo-...","n":"412"}}
```

`implementLocally` stops before commit/PR so a human can inspect. `implementWith` pins backend/model/merge policy for that Work Item.

`implementRemotely` (or MCP `intake` with one `issue` and `remote: true`) runs the checkout on an AWS MicroVM without using local machine capacity. It implements, commits and pushes there, and the MicroVM ends when the Work Item completes. It also repairs failed checks and merge conflicts there. Automated reviews are assessed as for local work: the Harness reads them from GitHub, the agent repairs worthwhile feedback, and the Merge Policy then applies. Needs Human names the reason when a review is missing, unreadable or unresolved, including when a reviewer ran without posting anything; Retry checks assesses the latest review. The MicroVM is suspended during waits and resumed when the checkout is needed, but its maximum lifetime keeps running; when that ends, unpushed work is lost and the step fails with `remote_checkout_lost`. The next explicit Retry then starts a new, billed MicroVM from the pushed branch, or starts over without one; ask the operator before doing that. The same reason is used when the MicroVM's worker image is too old to receive the current GitHub login. Do not Reset then: the operator deploys the current image with `sandbox deploy`, and Retry replaces the MicroVM while keeping the pull request, history and Session. Unpushed work on it is lost, so ask first; without a newer image Retry changes nothing. After any other failure, Retry uses the original MicroVM. Abandon and Reset end the MicroVM and discard unpushed changes; repeat them if termination could not be confirmed. Use it only when the operator asks for it.

It needs a MicroVM image in AWS. `ready-for-agent sandbox status` checks it without changing anything. Run `sandbox deploy` or `sandbox destroy` only when the operator asks: they change billed AWS resources.

Change a pinned build or review model on an existing Work Item with `ready-for-agent set-model`. It applies from the next Step Run start and does not unpause. Complete, failed, and abandoned Work Items are rejected.

```bash
ready-for-agent set-model <repo> --work-item wi-... --review-model provider/model
```

`queue` is not a generic “start later.” It is only for a Relevant open leaf Issue that has listed blockers and no unfinished Work Item. It creates a Work Item in Waiting for blockers (no Step Run). Actionable Issues use `implementNow` or `intake`, not `queue`.

```json
{"query":"mutation($r:ID!,$n:String!){ queue(repositoryId:$r, nativeId:$n){ id state status } }","variables":{"r":"repo-...","n":"412"}}
```

## Add a repository

```bash
ready-for-agent add /path/to/local/repo
```

Inspects a local clone and adds it to the running Harness. Correct inferred identity with `--forge-host` / `--project-path` when needed.

## Jump into a Session

```bash
ready-for-agent jump <session-id>
```

Interactive Session Continuation. Takes over the current terminal, or opens a tmux window split between the agent and a shell. Usage classifies `jump` as destructive: it replaces that terminal's foreground. Session IDs come from Work Item `sessionId`.

Outside tmux, the agent runs in this terminal with this terminal's environment. The executable is the one on this terminal's PATH.

Inside tmux, Jump starts your interactive shell in the Work Item worktree, lets that shell's normal startup finish, then replaces the shell with the agent. The executable is the one that shell's PATH finds after startup. That is how the worktree's own environment is applied. Enable direnv, mise, or any other such tool in your shell startup if you use them. Jump does not set them up. The shell still inherits the tmux server's existing environment, including PATH the tmux client may have supplied; Jump does not wipe that baseline. Shell startup that reads the keys Jump types, replaces the shell, or applies the environment in the background is unsupported, and Jump does not wait for it. Login bash reads `.bash_profile`, not `.bashrc`, unless your profile sources it. If the agent cannot be started, the pane stays open with the error instead of pretending the agent is running.

## Cost and reversibility

| Action | Tokens | Reversible | Notes |
| --- | --- | --- | --- |
| `candidates` | no | n/a | Always first |
| `intake` | **yes, many** | no | Fan-out; confirm count |
| `implementNow` | yes | no | One issue |
| `retry --issue` / `--work-item` | maybe | yes | Keeps worktree |
| `retry --all-retryable` | maybe, many | yes | Budget-capped fan-out |
| `resume` / `resumeWorkItem` | maybe | no | Continues the existing session |
| Pause / Start | no | yes | GraphQL |
| `jump` | no | n/a | Usage: destructive — takes over the terminal |
| Reset | no | **no** | See `recovery` |
