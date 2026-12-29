# Use GitHub pull request events to check less often

Status: accepted (extends [ADR 0050](0050-harness-github-operation-coordinator.md); identity follows [ADR 0089](0089-use-the-operators-github-cli-login.md))

Watch PR Status Checks used to read a waiting pull request every 30 seconds, mostly to find nothing new. GitHub now sends pull request events to accounts in its event subscription preview, and `gh event listen` receives them.

**An event only decides when the Harness reads the pull request again.** It never says what the state is. Every read still goes through the GitHub Operation Coordinator, and every review, CI, draft, head and merge decision uses that read. A completed check suite therefore cannot advance or merge anything by itself.

## Listening

The Harness runs one `gh event listen --follow` process for each github.com pull request that a Work Item is waiting for, at most ten. More pull requests than that are polled. The process uses the Harness's own `gh` login. It is replaced every hour, so another login takes effect, and a process orphaned by a crash ends within the hour.

Listening holds no coordinator permit. The one request in which `gh` creates its subscription is made outside the coordinator, but no listener starts while GitHub is throttling the Harness.

A listener stops when its Work Item no longer waits in Watch PR Status Checks, within 30 seconds, and when the Harness shuts down. The subscription itself stays with GitHub until it expires after 24 hours. The Harness does not delete it, because other listeners of the same account may share it.

## When a pull request is read

| Situation | Next read |
| --- | --- |
| Listening, nothing happened | 2 minutes, or the Check-Start Deadline if that is sooner |
| An event arrived | About 2 seconds, with related events combined; at most one read per 15 seconds |
| After the read for an event | 30 seconds, because GitHub can still return the old state |
| The stream attached, first or again | About 2 seconds, because earlier changes are not delivered; at most one per 30 seconds |
| The computer was asleep | At once, with a new listener |
| Not listening, or mergeability or draft status unknown | 30 seconds, as before |

An event brings the queued check forward and never adds one, so repeated events cannot start duplicate work. A check postponed by GitHub throttling stays postponed.

A quiet pull request needs about 15 reads in 30 minutes instead of 60.

## Accepted delay

Some changes send no event: a commit status from an external CI system, or one failed job in a workflow that is still running. The Harness finds these within 2 minutes, where it used to take 30 seconds. A longer interval would save little more and delay CI repair further.

## When events are unavailable

Polling continues every 30 seconds. The Harness tries again:

- after 6 hours when `gh` is missing or too old, or the account is not in the preview;
- after 15 minutes when the account has too many subscriptions or `gh` is not signed in;
- after 1 minute for anything else, doubling up to 1 hour.

`gh` itself reconnects broken streams and renews expired subscriptions. Other Forges and GitHub Enterprise hosts are polled as before. Issue discovery and the CI Gate do not use these events.
