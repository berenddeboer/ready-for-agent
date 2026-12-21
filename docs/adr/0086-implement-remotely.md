# Keep OpenCode sessions on the Harness host and run repository work in a dedicated MicroVM

Status: proposed for the proof of concept

Show **Implement remotely** after **Implement locally** in the actions
menu for an Actionable Issue only when all three conditions hold:

- The Harness has a remote execution configuration.
- GitHub is the Issue Tracker.
- OpenCode is the Repository's Effective Agent Backend.

Otherwise omit the action entirely. Once these conditions hold, a
Repository that lacks the bootstrap prerequisites shows the disabled
action with an explanation.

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

Remote execution consumes no Worker Slot because the checkout and its
processes run on separate compute. Even when every Worker Slot is occupied,
the Harness can start remote work. This exception to [ADR 0022](0022-limit-concurrent-work-items.md)
also covers retries, resumes, scheduled wakes and cleanup. Agent Turns
still count towards the existing concurrency limit and participate in
[Repository fair sharing](0065-fair-share-agent-turn-admission.md).

## Checkout and access

For the proof of concept, the Harness sends a GitHub token for the
Repository to the MicroVM once at startup. The MicroVM uses it to clone,
fetch and push directly. The token retains its original expiry, which
can be later than the lifetime of the MicroVM. If GitHub rejects the token,
the Harness reports the authentication failure. Automatic renewal is deferred.

Warn the operator in Settings to use this approach only for trusted
repositories: code in the MicroVM can access the token and has outbound
internet access. Keep the token out of the reusable image, Git remote
URLs, logs and OpenCode transcripts. AWS and model-provider credentials
stay on the Harness host.

## Repository requirements

The repository must declare its tools and a bootstrap task in a root
`mise.toml`. From a fresh clone, `mise install` and `mise run bootstrap`
must prepare the checkout for implementation and verification without
operator input. A failed bootstrap stops remote implementation; the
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
against the OpenCode Machine protocol. Verify protocol 3 pairing and
remote working directory behaviour on the supported OpenCode 2.4.6
baseline. The earlier trial used 2.6.6.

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

If the MicroVM expires, the Harness reports the failure and preserves
the local OpenCode session and logs. Unpushed changes are lost. Only an
explicit **Retry** provisions a replacement. Retry takes a fresh clone,
checks out the implementation branch if it was pushed, runs the bootstrap
steps and continues with the existing local OpenCode session. Without a
pushed branch, Retry starts from the normal implementation base. The
proof of concept does not checkpoint unpushed changes.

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
For example, the Sydney ARM64 default at the December 2026 rates costs
about US$0.255 per running hour. A 30-minute suspension avoids about
US$0.127 in baseline compute charges.

Label both figures as estimates. The proof of concept excludes burst
usage, snapshot reads, writes and storage, and data transfer. Snapshot
charges can reduce the net benefit of suspension.

Spending limits are deferred. The eight-hour lifetime bounds one
MicroVM's duration. It does not cap total spending across Work Items.

## Final acceptance test

During development, test the individual parts with controlled inputs.
Preparing the Process Focus repository's bootstrap task is separate work
and a prerequisite for the final test. Once the complete workflow is built,
use **Implement remotely** on a real Process Focus GitHub issue that
requires a code change. Confirm that
the fresh clone bootstraps, implementation passes the usual verification
and review steps, and the Harness opens a PR. Verify suspension during CI,
the resulting AWS cost estimate and the complete local OpenCode history.
The earlier synthetic Machine trial demonstrated connectivity and checkout
operations only. The real-issue acceptance test is still pending.
