# Keep OpenCode sessions on the Harness host and run repository work in a dedicated MicroVM

Status: proposed for the proof of concept

Show **Implement remotely** after **Build only** in the actions
menu for an Actionable Issue only when all four conditions hold:

- The Harness was started with `--experimental`. Without it, Settings hides the
  remote execution section too.
- The Harness has a remote execution configuration.
- GitHub is the Issue Tracker.
- OpenCode is the Repository's Effective Agent Backend.

Otherwise omit the action entirely. Once these conditions hold, the action
can be selected immediately. The first start in a Repository checks its
bootstrap prerequisites and explains a failure. The Harness reuses a
successful check until it restarts, or the Repository or remote execution
configuration changes. A bootstrap task removed meanwhile still fails on the
MicroVM.

The Harness keeps the OpenCode session and its history on the operator's
machine for later analysis. Each remote Work Item gets its own AWS Lambda
MicroVM and a fresh clone. All work that requires the checkout runs there,
including installation, implementation, Git hooks, review fixes, conflict
resolution and repairs after a failed PR check.

The Work Item follows Implement Now's pull request and merge behaviour.
A **Remote** badge identifies it in the UI. The existing Implement Locally
inspection pause and all other launch actions stay unchanged. The proof of
concept has no remote terminal.

## Admission and concurrency

Remote execution takes no local machine capacity because the checkout and its
processes run on separate compute. Even when that limit is reached, the
Harness can start remote work. This also covers retries, resumes, scheduled
wakes and cleanup. Agent Turns still count towards model concurrency and are
ordered with all other work, see
[ADR 0087](0087-shared-model-and-local-machine-capacity-gate.md).

## Checkout and access

At startup the Harness sends the Repository's configured GitHub token
to its MicroVM once for HTTPS clone, fetch and push. Use a fine-grained
personal access token restricted to that Repository. If the Repository
has no configured token, stop with an authentication error. Never forward
the operator's ambient GitHub CLI credentials as a fallback.

Git over HTTPS needs **Contents: read and write** for this workflow,
plus **Workflows: read and write** for pushes that change GitHub Actions
workflows. The proof of concept reuses the existing token, so the VM
receives all permissions on it. The [Forge token scopes](../forge-token-scopes.md#full-lifecycle-mint-this)
list the additional grants the Harness needs for the full PR lifecycle.
The token retains its original expiry, which can outlast the VM. Report
authentication failures to the operator. Automatic renewal is deferred.
After the proof of concept, prefer a dedicated token limited to the Git
operations above, keeping broader PR and issue permissions on the host.

Warn the operator in Settings to use this approach only for trusted
repositories: code in the MicroVM can access the token and has outbound
internet access. Keep the token out of the reusable image, Git remote
URLs, logs and OpenCode transcripts. AWS and model-provider credentials
stay on the Harness host.

## Automated reviews

The agent in the MicroVM has no GitHub API access, so the Harness reads the
review on the host and passes its text on as untrusted data. The agent decides
whether feedback needs a change; the Harness pushes a repair and executes any
[review rerun](0027-bound-automated-review-reruns.md).

The Harness ties each review to a commit. When a reviewer ran on the current
commit, its output for that run is required: a successful job without output
goes to Needs Human. Local work keeps treating that as no feedback, because its
agent can inspect the run. Without a reviewer run on the current commit, the
agent gets the earlier review, marked as such. Before the Work Item advances,
the Harness reads the review and head again and reassesses when either changed.

## Repository requirements

The repository must declare its tools and a bootstrap task in a root
`mise.toml`, and any system packages the worker image lacks under
`[bootstrap.packages]`. From a fresh clone, `mise bootstrap` must prepare
the checkout for implementation and verification without operator input.
Keep the image generic: repository needs belong in `mise.toml`. A failed bootstrap stops remote implementation; the
Harness must never switch the work to the laptop automatically.

## Operations

An administrator provisions the reusable image and build resources once
through an explicit setup command. The Harness uses one configuration
across repositories. The operator selects an AWS profile in Settings
and can change the following defaults:

| Setting | Default |
| --- | --- |
| Region | Sydney (`ap-southeast-2`) |
| Architecture | ARM64 |
| Baseline capacity | 2 vCPU, 4 GB memory |
| Maximum lifetime | 8 hours |

This size can burst to 8 vCPU and 16 GB. Burst capacity is a property of
the selected size. The proof of concept uses a replaceable worker built
against the OpenCode Machine protocol.

The [OpenCode CLI contract](../../packages/opencode/CLI-CONTRACT.md#supported-baseline-and-drift)
and its `OPENCODE_V2_BASELINE` pin govern compatibility. Verify protocol 3
pairing and remote working directory behaviour on the pinned version.
The earlier trial used 2.6.6. Any new or changed production OpenCode
invocation must update the contract, add or adjust real CLI coverage
and pass `bunx nx run opencode:cli-contract`.

## Lifetime and recovery

The Harness suspends the MicroVM while waiting for CI and polls GitHub
from the Harness host. It resumes the machine when a repair or another
operation needs the checkout. Suspension preserves the checkout and stops
compute charges. Snapshot charges can still apply, and the eight-hour
lifetime continues to elapse.

Once any running command finishes, suspend the MicroVM for an operator
pause, a wait for human intervention or a prolonged model-provider outage.
The Harness can keep monitoring these conditions without waking the VM.
On failure, suspend the MicroVM so that Retry can continue with the same
checkout and unpushed changes while the machine still exists. Abandon
and Reset terminate it immediately and discard unpushed changes.

If the laptop disconnects, the Harness reconnects to the same MicroVM
when possible. The local OpenCode session cannot advance while the
Harness host is offline.

If the MicroVM expires, the Harness preserves the local OpenCode session
and logs. The failure message warns the operator that any unpushed changes
were lost. Before **Retry**, show what can be recovered: the last pushed
implementation branch, or the normal implementation base if the branch
was never pushed. In the latter case, explicitly warn that implementation
must start over. Only an explicit Retry provisions a replacement, clones
the repository, checks out the selected revision, runs bootstrap and
continues the existing local OpenCode session.

On successful completion the Harness terminates the MicroVM immediately
and keeps the local session history, logs and statistics.

## Cost monitoring

Cost monitoring is a goal of the proof of concept. Work Item details show
the provider, region, architecture, MicroVM state, running time, suspended
time, remaining lifetime and estimated baseline compute cost in USD.
Update the figures during execution and retain them after termination.
Show AWS estimates separately from model costs.

Use the existing Statistics date filters with two distinct measures:

- **Total estimated AWS cost:** Include usage incurred during the selected
  period across all remote Work Items, including failed, abandoned and
  unfinished work. Count only the portion of each interval inside the period.
  Report running and suspended time over the same intervals. Reset erases
  Work Item history but retains aggregate usage and cost for those dates.
- **Average estimated AWS cost per completed remote Work Item:** Select
  remote Work Items by completion date. Sum the lifetime costs of all
  attempts, including retries, and divide by the number of those Work Items.

[GetMicrovm](https://docs.aws.amazon.com/lambda/latest/microvm-api/API_GetMicrovm.html)
reports state and timestamps. The Harness must record running intervals
across suspensions. Use the image's baseline CPU and memory, architecture
and [regional rates](https://aws.amazon.com/lambda/pricing/#Lambda_MicroVMs_Pricing)
applicable to each attempt. Multiply the baseline rate by running time for
estimated compute cost and by suspended time for **gross compute savings**.

**Illustrative pricing only:** At December 2026 rates, the Sydney ARM64
default cost about US$0.255 per running hour. A 30-minute suspension
would have avoided about US$0.127 in baseline compute charges. Use the
applicable rates for each attempt in the Harness and retain those rates
for historical estimates.

Label both figures as estimates. The proof of concept excludes burst
usage, snapshot reads, writes and storage, and data transfer. Snapshot
charges can reduce the net benefit of suspension.

The proof of concept deliberately sets no spending limit or separate cap
on concurrent remote Work Items. The Agent Turn limit controls model
access. Multiple MicroVMs can accrue charges at the same time, including
while waiting for an Agent Turn. The eight-hour limit applies to each VM.
To stop further VM charges, use **Abandon** on each affected Work Item.
If a Step Run is active, pause the Work Item first and let the step finish
or use **Interrupt Work Item** before abandoning it. Check that each VM
has terminated. Abandon discards unpushed changes.

## Final acceptance test

During development, test the individual parts with controlled inputs.
The earlier synthetic Machine trial demonstrated connectivity and checkout
operations. The final test requires the complete workflow and a separately
prepared bootstrap task in the Process Focus repository.

Use **Implement remotely** on a real Process Focus GitHub issue that
requires a code change. Verify that the fresh clone bootstraps, the
implementation passes the usual checks and review, and the Harness opens
a PR. Confirm suspension during CI, the AWS cost estimate and the complete
local OpenCode history. This real-issue acceptance test is still pending.
After it passes, record the outcome and revisit this proposal's status.
