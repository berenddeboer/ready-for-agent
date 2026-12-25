# OpenCode CLI contract

Real-CLI coverage for every production OpenCode subprocess the harness
launches. The suite is `bunx nx run opencode:cli-contract`. It runs the
installed OpenCode V2 binary through production launch paths. It also checks
owned-server identity and command submission over HTTP against that server.
It does not copy argv templates.

Argv unit tests in `test/build-args.spec.ts` stay useful. They are not
acceptance coverage: they missed the owned-server `--server` placement bug.

## Update rule

Any added or changed production OpenCode subprocess invocation must, in the
same change:

1. Update the inventory below, including each materially distinct
   argument or environment variant.
2. Add or adjust a case in `test/v2-cli-contract.spec.ts` that launches
   through the production entry point and the real binary.

A test that only compares argument arrays, or that rebuilds the command in
the test, does not satisfy this rule.

## What a passing case proves

Each case states its boundary in the spec. Operations that can finish
without inference assert exit status and JSON or server side effects.
Ordinary inference-triggering cases stop at a validation boundary (`Model
unavailable` JSON, or command acceptance plus the stored user message).
The prompt-scoped reply case completes real tracked Implement turns and a PR
Status Check Handoff with a scripted loopback provider and a background shell
job. The queued Resume case uses the same provider to test delivery behind
an active operator, cancellation before and after delivery, and approval of
a tool requested by the harness turn. It also checks Retry's read-only
reconciliation of the saved prompt against the original server: a queued or
running prompt stays blocked, a finished reply is recovered by prompt ID even
when another user turn follows without an idle entry, an interrupted turn is
safe to resume, and a missing prompt without evidence
stays blocked. The Implement
interruption case holds a real turn open with a streaming
loopback provider, checks that the server reports it active before interrupt,
then checks that only the target becomes inactive and its history remains.
The subagent case cancels turns whose scripted model launched two real
subagents. It covers an idle and a running parent, checks that a parent woken
by a cancelled subagent is stopped too, and that an unrelated session in the
same worktree keeps running.
A replacement case stops the server during an in-flight plain prompt, checks
that Retry leaves an active replacement session alone, then continues the
saved session on the replacement using the same session history.
No case calls a cloud model.

`--help`, an unreachable server, a generic nonzero exit, malformed
output, or argv equality alone is not a pass. Mutations that remain
invalid require the exact diagnostic and fail on any other error.

## How to run

```sh
bunx nx run opencode:cli-contract
```

That is the same target required CI runs. It needs the supported baseline
on `PATH` and no provider credentials. Normal `nx test opencode` does not
run this file, so unit tests stay fast.

The target prints the resolved binary, parsed version, and baseline pin
before any case. It then prints each case's redacted argv. Failures include
exit status and truncated stdout/stderr, and CI uploads that log. Per-case
timeout is 60 seconds. The spec also prints measured runtime. The run fails
if the passing case count is not the expected count, including an empty or
all-skipped suite.

Install the baseline the way CI does, then put it first on `PATH`:

```sh
bash scripts/install-opencode-v2.sh baseline
export PATH="$HOME/.opencode/bin:$PATH"
bunx nx run opencode:cli-contract
```

## Supported baseline and drift

The supported baseline is OpenCode **2.6.6**, recorded as
`OPENCODE_V2_BASELINE` in `mise.toml`. It is an env pin, not a mise tool
pin, so entering the repo does not switch the operator binary.

Required PR and main jobs install the exact pinned version
and fail if the resolved binary is missing, the probe fails, the major is
not 2, or the version is not the pin. The installed version and the tested
version are the same binary.

Scheduled workflow `OpenCode CLI contract drift` installs `@opencode/cli`
latest and runs this same target with `OPENCODE_CONTRACT_MODE=latest`. It
prints the baseline pin and the resolved latest version. A failure there
means upstream changed a command, flag, or contract. It is not a required
pull-request check, and it is not a license to point required jobs at
latest.

The Nx target is uncached, and CI passes `--skip-nx-cache`. The external
binary version is not an Nx input, so a cached pass from another CLI must
not hide drift. The scheduled job executes the probes.

To move the pin, only after this suite passes on the candidate version:

1. Change `OPENCODE_V2_BASELINE` in `mise.toml`.
2. Run `bash scripts/install-opencode-v2.sh baseline` and the Nx target.
3. Confirm the log shows that version as both the pin and the resolved
   binary.

## `--server` placement

Production places `--server` after `run`, `api`, or `session export`.
Both baseline and drift coverage also exercise the three earlier placements
against the resolved binary. The original rejection on 2.0.32 is recorded
in Git history.

An accepted placement proves the explicit isolated server URL was used, the
session is on that server in the worktree, and the turn reached the same
boundary as the supported path: exact `Model unavailable` for `run`, or a
stored command plus a valid export for `api` and `export`. The command
export on that no-inference boundary has no assistant text, so the harness
returns `AgentBackendMalformedOutputError`. That error is the same oracle
as the supported command turn. It is not itself success, and it is not an
export-shape defect: the export JSON parses, contains the session id and
worktree, and `parseCommandTranscript` finds no command result. A result
the parser misses fails the case instead of being treated as compatibility.

## Inventory

| Invocation | Production entry | Variants | Contract case | Boundary |
| --- | --- | --- | --- | --- |
| `opencode --version` | `Opencode.inspect` (`assertOpenCodeV2`) | isolated env | version discovery | V2 stdout from the production spawn; inspect continues |
| model catalog, Keymaxxer off | `Opencode.inspect` | temporary private `serve`; `api --server <url> --header x-opencode-directory:<cwd> get /api/plugin` until `opencode.config.provider` is active, then the same invocation for `/api/model` | default catalog | authenticated HTTP `GET /api/config` checks server startup; plugin and model reads use the same private server and worktree; disabled model excluded |
| model catalog, owned server | `Opencode.inspect` with `dedicatedServer` | check owned availability, then use a fresh private `serve` with the forced Keymaxxer override and the same startup, `/api/plugin` and `/api/model` sequence as above | explicit catalog | CLI JSON location equals the worktree; both reads target the temporary URL and exclude disabled models |
| `run` start | `AgentBackend.startTurn` | `--auto`, `--format json`, `model#thinking`, positional prompt tokens without a `--` separator; default discovery and `--server` | start turn | exact `Model unavailable` JSON error; session stores the exact prompt once; no argument diagnostic |
| `run` Implement start/resume | tracked `AgentBackend.startTurn` / `continueTurn` | `--session` with a fresh, invocation-owned ID or the existing ID; `--server` pins the configured or discovered server | plain prompt interrupt | the CLI creates and uses the fresh ID even before emitting a JSON session ID; resume reuses the same ID and history |
| `run` Implement with service disabled | tracked plain prompts without a shared service | `run --standalone` in the CLI invocation boundary | plain prompt interrupt | persist the exact boundary before inference; only confirm once cleanup is verified and the private provider request is cancelled; no shared service is contacted |
| `run` resume | `AgentBackend.continueTurn` | `--session`, null thinking omits `#variant`; both connection modes | resume turn | same session; variant absent; exact model diagnostic |
| prompt stdin | `AgentBackend.startTurn` when the prompt has a newline or exceeds the argv limit | stdin, not argv tokens | stdin prompt | stored message equals the prompt, including newlines |
| Review, applying findings, verdict repairs, rerun assessment and design check | `AgentBackend.continueTurn` with `replyToPromptOnly: "verbatim"` | optional same-mode `session export` before substantive turns to check retained guidance and scope, unique prompt on stdin, then same-mode `session export` | prompt-scoped reply | the continued Review turn selects its own final answer in all three connection modes; text parts are concatenated without adding line breaks |
| Pre-commit hook repair | `AgentBackend.continueTurn` with `replyToPromptOnly` and `collectBackgroundReplies` | unique prompt on stdin, then same-mode `session export` | prompt-scoped reply | the explicit-server repair runs a delayed background shell; the first export after `run` contains both the progress reply and the later decision, excluding earlier turns |
| PR Status Check Handoff | `AgentBackend.continueTurn` with `replyToPromptOnly` | optional `session export` to check retained instructions, `run` on stdin with a unique prompt reference, then `session export` in the same connection mode (default discovery, explicit `--server` after `export`, or service disabled) | prompt-scoped reply | the retained prompt selects the continuation; the submitted prompt identifies the terminal answer and earlier assistant steps, including an output-limit continuation; unrelated background replies cannot supply the outcome |
| Ordinary and CI Repair Implement start/continue | tracked `AgentBackend.startTurn` / `continueTurn` with `replyToPromptOnly` | `run` on stdin with a unique prompt reference, then `session export` pinned to the Implement server (`--server` after `export`), or local export when the service is disabled | prompt-scoped reply | tracked fresh and continued turns return the submitted reply, even with identical prompt bodies; both stop obligations clear. Decision handoff parsing uses only the final assistant step |
| Implement decision Resume | tracked `AgentBackend.continueTurn` with `replyToPromptOnly` and `queueOpenCodePrompt` | on the attached server, the V2 client pins the model, posts the prompt with `delivery: "queue"` and a known message ID, waits and exports via HTTP; service-disabled runs use the existing private prompt-scoped CLI path | queued Implement Resume; prompt-scoped reply | cancelling before delivery removes only the harness inbox item, leaving the operator active; after delivery the API export identifies the reply by the queued message ID, even without an idle entry between the turns |
| oversized non-owned Agent Command | `AgentBackend.startTurn` with `command` | refusal before spawn | command argv refusal | config error, OpenCode was not started |
| create session | `startTurn` command path, no session yet | `POST /api/session` JSON body, directory header, both modes | command turn | session location equals the worktree |
| switch model | `continueTurn` command path | `POST /api/session/{id}/model` JSON body, both modes | command continuation | session model id, provider, and variant match the pin |
| configured command, non-owned | `startTurn` / `continueTurn` with `command` | `POST .../command` `--data`, quoting-sensitive text, shared discovery or explicit non-owned server | command turn; api/export placement | stored user text is the template plus arguments |
| configured command, owned | `startTurn` / `continueTurn` with `command` | authenticated HTTP `POST /api/session/{id}/command`, encoded worktree header, JSON body, no command subprocess | command turn; oversized owned HTTP command; lost acknowledgement | ordinary and >128 KiB quote/newline-sensitive arguments expand in OpenCode and are stored once per turn in the intended session; a dropped acknowledgement after acceptance surfaces uncertainty, without replay |
| wait | command result collection and queued Implement Resume | `POST /api/experimental/session/{id}/wait`, both modes | command turn; queued Implement Resume | command wait exits 0. It returns when the session itself is idle, even if its subagents still run, so it does not confirm a stop |
| session export | command result collection | `session export --server` after `export`, both modes | command turn | export JSON contains the session id |
| interrupt | abort or timeout of an untracked command turn | the same reads and interrupts as a tracked turn, without a saved stop record; same CLI path after the switch to HTTP submission on owned servers | owned HTTP command interrupt | CLI JSON `interrupted: true` after cancellation and timeout; only the intended session stops while another remains active |
| prompt admission | tracked `AgentBackend.startTurn` / `continueTurn` | `GET /api/session/{id}/message?limit=20&order=desc&type=user`, both modes | plain prompt interrupt; subagent stop | filter to user messages before pagination so later assistant output cannot hide the submitted prompt; previous user messages do not count during resume. A command stores its expanded template, so any new user message counts for it |
| tracked turn interrupt | abort, timeout or failure of an admitted turn in any Lifecycle Step | `GET /api/session/active`, `GET /api/session/{id}` for each running session's `parentID`, and `POST /api/session/{id}/interrupt` for the session and its running descendants, both modes; the V2 client sends the same requests for queued Implement Resume | plain prompt interrupt; subagent stop | the target and its subagents are idle on the server with history intact, including a parent woken by a cancelled subagent. Another session in the same worktree stays active and is never interrupted. Prompt admission is proven first |
| Implement server identity, non-owned | tracked Implement start/resume and `verifyImplementStopped` | `api get /api/info` for shared discovery/startup; `api get /api/info` with `--server` for shared or non-owned explicit identity | plain prompt interrupt | discovery still launches the CLI; persist the pinned target before running and verify the same process before accepting an idle read |
| Verify pending stop, any Lifecycle Step | `AgentBackend.verifyImplementStopped` | `GET /api/session/active`, then `GET /api/session/{id}` to attribute other running sessions, pinned to the original server in both modes, or for Retry to the current server after the recorded local process exits | plain prompt interrupt; plain prompt server replacement; subagent stop | refuses an active target or an idle target with running subagents; accepts an idle tree; recovery does not send an interrupt |
| Reconcile queued Implement stop | `AgentBackend.reconcileQueuedImplementStop` | authenticated HTTP reads of server identity, inbox, session export, running sessions, and cancellation log if the prompt never appears in history | queued Implement Resume | a verified cancellation before delivery keeps the decision inputs pending for Retry; an interrupted delivered turn keeps its inputs in the session; absence without a cancellation record is unverifiable; sends no prompt or interrupt |
| Recover plain Implement turn | `AgentBackend.recoverImplementTurn` | authenticated HTTP server identity, active sessions and export; for a confirmed stopped standalone invocation, `session export <session-id>` with service disabled | Implement Retry | match the SHA-256 digest of the unique submitted prompt in the original session even after later replies; no `run` or model call |
| `serve` | `startOwnedOpenCodeServer`, `startTemporaryOpenCodeServer` | `--hostname 127.0.0.1`, ephemeral `--port`, generated `OPENCODE_SERVER_PASSWORD`, inherited `OPENCODE_PASSWORD` removed, no `--service` | owned server and private catalog | both authenticate despite inherited client credentials; owned config contains the Keymaxxer URL; missing auth is 401; process cmdline matches; operator service URL unchanged |
| `service status` | `readOpenCodeServiceStatus` | isolated stopped service; isolated registration of the ephemeral server | service discovery | exact `stopped` text, then the ephemeral URL; does not print the operator URL |
| jump model pin | `interactiveResumeCommand` + `startInteractiveResume` | `POST .../model` `--data`, directory header, quoting-sensitive path | `apps/ready-for-agent/src/interactive-resume-v2-contract.test.ts` jump pin | pin exits 0; session model matches. Same Nx target as this package |
| jump TUI | same launcher, and `writeJumpLauncherScript` for the tmux script | `opencode <dir> --session <id> --auto`, quoting-sensitive path | same app contract file, jump TUI | both the direct launcher and the tmux script are still running after startup, with no launcher-failure text; a quick nonzero exit fails the case; pinned model remains after the script |
| `--server` before `run` | production `startTurn`, spawner moves the flag | explicit server | run placement | exact `Model unavailable`; session on the isolated server in the worktree; prompt stored once |
| `--server` before `api` | production command turn, spawner moves only `api` | explicit server | api placement | session on the isolated server in the worktree; command stored once; production export order; valid export with no command result |
| `--server` before `export` | production command turn, spawner moves only `export` | explicit server | export placement | session on the isolated server in the worktree; command stored once; production `api` order; valid export with no command result |
| removed `--dir`, `--variant`, `--command` | production `startTurn`, spawner inserts the flag | explicit server | obsolete flag mutations | exact unrecognized-flag diagnostic. Independent of placement, so one changed flag does not hide the others |
| former `models --verbose` | production `inspect`, spawner replaces the catalog argv | explicit server | verbose mutation | exact `Unrecognized flag: --verbose in command opencode models` |

Validate Spec uses the existing plain prompt stdin start contract in its own
checkout, and the prompt-scoped continuation contract on retry. It does not
change the CLI argv or reuse an implementation session.

The harness records the session and server before the prompt is submitted, in
every Lifecycle Step that runs a turn. If the first stop cannot be confirmed,
the record survives a harness restart and blocks another harness turn for that
Work Item until the session and its subagents are idle.

A stop interrupts the session and its running descendants, and repeats until
all of them have stayed idle for one second. On 2.6.6 a cancelled subagent
starts a new turn in its parent about 35 ms later, so one idle read is not
enough. The stop has 10 seconds in total, including prompt admission. OpenCode
omits an idle parent from the active sessions while its subagents run, so the
harness finds descendants by walking up `parentID` from each running session.
For an owned server (BER-58), tracked start/resume and stop verification use
the official V2 client to send authenticated `GET /api/info` only to the
existing endpoint. The CLI is not launched for this read. The PID must match
the owned process, and the persisted URL/PID identity is unchanged. The same
required baseline and scheduled drift target checks the real endpoint,
including rejection of invalid auth, an unreachable endpoint, and a saved
identity for another process at the same address.

A later Reset checks the original attached server without sending another
interrupt. If the session is still active, the operator can stop it in
OpenCode and retry Reset. For a standalone turn, Reset stops and verifies
only the recorded process boundary before removing the worktree.
If the harness exits before saving the stop checkpoint, Retry verifies that
the standalone launch boundary has disappeared without stopping it. The exact
final assistant message's `time.completed` (epoch milliseconds) is retained
on recovery for checking worktree changes after completion.
Implement Retry also checks an attached plain prompt without sending an
interrupt. It can continue when the original server reports the session idle
or when the recorded local server process is gone and the replacement
reports the session idle. A different server identity alone does not prove
that the original process exited.
For other Lifecycle Steps on a configured non-owned server, the record
identifies the server by address only. The harness cannot check that server's
process, so Retry and Reset accept an idle session at the same address after a
restart. A different address is still refused.
If the session is still active, the operator can wait for it to finish before
retrying Implement. OpenCode v2 interrupts by session, so operators should let
Reset finish before starting new work in that session.

For a stopped plain prompt, a valid export of the original idle session with
no matching prompt permits same-session delivery of the unsent instructions.
Malformed or mismatched exports block Retry. A standalone export confirms
session loss only on exit 1 with empty stdout and exactly
`Session not found: <session-id>` on stderr for the requested session.

`session export` preserves projection order. The harness finds the exact
stored CLI prompt (stdout does not expose its user message ID) or the known
queued message ID. OpenCode can deliver operator steering between a tool step
and its continuation. The harness keeps that tool step's text separate from
the final answer and accepts subsequent user messages while the tool work is
continuing. If another user message appears without evidence of continuity,
the harness reports ambiguous attribution without quoting the conversation.

For a pending tool permission, the live message list includes the blocked
assistant step. Trailing user messages do not change who requested permission.
Only requests naming that step in the queued execution are approved.

A completed stop with no local tools closes reply attribution. A new user
exchange or a synthetic background notice can start another reply before
`idle`, and a later reply cannot replace the completed answer. An idle entry
before a completed stop ends the search. A failed idle or an idle carrying an
error invalidates a completed stop if no later user message or assistant step
intervenes. Retry uses the same boundaries when checking a queued prompt and
requires idle or a later exchange before recovering a completed answer.
Export is read-only.

Status Check investigations can opt into a narrower continuation across
successful idle: the immediately following synthetic completion must match
a still-running shell launched by the submitted turn. A settled continuation
can report its outcome directly or resume tools under the same steering
rules. A standalone report without a result or a failed or cancelled
continuation leaves the original reply intact, including its eligibility
for one classification turn if it omitted the outcome.
Earlier progress remains visible for duplicate outcome detection. There is
no wait for future completions.
The optional pre-turn export uses the same session and server. Unavailable
history or compaction that loses the prior instructions means a full prompt.

## Machine worker (protocol 3)

The Machine case uses the existing owned `serve` and explicit-server turn
commands with `OPENCODE_FLAGS=machines` in the isolated fixture. The
Harness-owned server also enables `machines` for private MicroVM startup;
its `serve` argv and loopback binding are unchanged. For a MicroVM,
the Harness connects the authenticated AWS WebSocket to the local Machine link.
The invitation advertises the worker-side loopback relay; only the worker
exchanges protocol 3 frames with OpenCode over that bridge. The GitHub token
is delivered to the VM checkout service separately and does not enter the
OpenCode API or Machine link.

### Remote checkouts

The Harness-owned server also loads a plugin the Harness writes to a temporary
directory and names in `plugins` of `OPENCODE_CONFIG_CONTENT`. A turn whose
directory is `machine:~/path` uses the HTTP API before `run --session`:

- `POST /api/session` creates the Session in a neutral host directory, with the
  checkout in its metadata. A continued Session first gets its checkout through
  `PATCH /api/session/{id}`, so that it can move to a new Machine when its
  MicroVM was replaced.
- `POST /api/rpc/{pluginID}/enter` makes the plugin call
  the built-in `cd` tool, which is the only way to set a Machine directory. The
  turn starts only when that succeeds.
- `GET /api/experimental/machine` is polled during the turn. A lost Machine
  ends the turn.

The plugin's `execute.before` hook refuses tools that act on the host, and
paths naming another environment, for that Session and its subagents.

Harness commands use `POST /api/shell` with `cwd` set to the checkout, then
`GET /api/shell/{id}`, `GET /api/shell/{id}/output` and
`DELETE /api/shell/{id}`.

The Harness disconnects the worker before it suspends a MicroVM. To reconnect,
also after a Harness restart, the checkout service starts the paired worker
with no invitation. OpenCode keeps the pairing in its data directory, so the
Machine and its Sessions stay the same.

`apps/harness/test/remote-lifecycle-contract.test.ts` covers this with the real
Lifecycle Steps, a Machine worker and a scripted model.

The local fixture pairs through authenticated `POST /api/experimental/machine` with a name
and a URL reach pointing to the same loopback server's
`ws://127.0.0.1:<port>/api/experimental/machine/link`. Only the one-use
`data.join` goes to the worker. No Harness listener or system service is
needed. The worker uses the pinned `@opencode/core` link and file APIs.

Run the Bun entry point `@ready-for-agent/opencode/machine-worker` in
a private, disposable POSIX home containing a checkout named `repo`.
For example, after `bunx nx run opencode:build`, from the repository root:

```sh
worker="$PWD/packages/opencode/dist/lib/machine-worker.js"
(cd "$worker_home" && env -i HOME="$PWD" PATH="$PATH" bun "$worker") < "$invite_file"
# After disconnect, reconnect with the same home and no invitation:
(cd "$worker_home" && env -i HOME="$PWD" PATH="$PATH" bun "$worker") </dev/null
```

Keep the invitation private and discard it after pairing. The worker
stores its identity and server address/key outside the checkout in
`.machine-key` and `.machine-link`. A paired home rejects a new invitation
before connecting. Use a fresh home to pair again. An interactive terminal
or EOF with no invitation selects reconnect. When piping input, close the
writer to signal EOF; an open pipe leaves the worker waiting for input.
For unattended reconnects, redirect stdin from `/dev/null` as above.
Stopping the worker ends active commands. Restarting restores access to
the surviving checkout.

Use trusted code for the local trial. The directory check is not a security
boundary: it checks path text only. Symlinks can point outside the worker
home, and shell commands run with the worker user's permissions. Protocol 3
allows the server to override the worker's `HOME` and `PATH` per command.

The scripted provider changes cwd once with `tools.cd({path:"trial:~/repo"})`.
It exercises relative read, write, patch and shell calls across turns,
including a failing test (exit 7), a Git commit with a passing pre-commit
hook, offline failures that leave both checkouts unchanged, reconnect and process group
cancellation. OpenCode exposes write and patch to different models, so the
fixture changes scripted models within the same session. The local server
must still return the hook output after the worker home is deleted.

## Not a harness invocation

- `opencode service start`, `service stop`, and `serve --service` are not
  production. ADR 0078 forbids `--service` because it registers the
  operator's background service. The contract must not run them.

## Isolation

Cases set `HOME` and `XDG_*` to a temp directory and pass an allowlisted
environment. They do not inherit provider credentials. Default-mode clients
discover an isolated service registration that points at the ephemeral
`serve` process. Explicit-server cases omit that registration, so a missing
or misplaced `--server` cannot fall through to a service. The operator
service URL is read once before the suite and once after; it must be
unchanged. Servers and temp directories are removed on failure.
