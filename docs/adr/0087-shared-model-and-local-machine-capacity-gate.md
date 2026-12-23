# Schedule work through one gate for model and local machine capacity

Status: accepted (supersedes ADR 0022 and ADR 0065, which are only in Git history)

A Work Item used to occupy a Worker Slot throughout its lifecycle, even while
it waited for CI or made a short decision. Capacity is now taken only while
the matching work runs, and two independent limits protect two different
things:

- **Model concurrency** (`maxConcurrentAgentTurns`, default 2) protects model
  capacity across local and remote workers.
- **Local machine concurrency** (`maxConcurrentWorkItems`, default 5) protects
  the CPU, memory and disk of the Harness machine.

The stored setting and API names are unchanged, so saved values survive the
upgrade and existing API clients keep working.

| Activity | Model | Local |
| --- | --- | --- |
| Agent Turn that can edit code or run builds or tests: Implement, applying fixes, conflict and CI repair, Review reviewing passes, Spec Validation | 1 | 1 |
| Short agent decision or text: assessing changes, merge decision, publication copy | 1 | 0 |
| Agent-free install, build, test or Git hook, including hooks run while creating a worktree | 0 | 1 |
| Agent Turn whose checkout is on a remote worker | 1 | 0 |
| CI polling and tracker reads | 0 | 0 |

An Agent Turn counts as work unless its call site marks it as a decision.
Reviewers run tests and linters in practice, so a reviewing pass is work.
Work nested inside a turn that already holds capacity counts once.

## One waiting list, one pass

One in-memory gate per process holds one waiting list. A pass runs when a
request arrives, when capacity is released, and on a 200 ms check for changed
limits while anything waits. It orders the requests by:

1. CI Repair.
2. Stage, closest to merged first: pull request (Commit and every later
   step), review (Review and Spec Validation), then build. The stage comes
   from the current Lifecycle Step, not from the activity.
3. Repositories below their guaranteed minimum of Agent Turns, for requests
   that need the model.
4. The Repository least recently granted capacity.
5. The oldest Work Item.
6. Arrival.

It considers each request once and grants those whose resources are all
free, taking them together. Minimums and recency are updated between grants.
A request that does not fit is skipped, reserves nothing, and names a
resource it lacked. Running work is never preempted.

The pass is synchronous, so grants, releases and withdrawals cannot
interleave. Taking capacity and wiring up its release happen without an
interruption point in between; otherwise an interrupt there would leak the
capacity for the life of the process.

## First wait and later waits

A Step Run that must wait for its first capacity has not started. The runner
ends that attempt, puts the Step Run back to Queued and waits. Once granted,
it runs the step from the start with the capacity in hand, after checking
Pause and the Repository CI Gate again. Pause therefore cancels it, and after
a restart its job is offered again without Retry. Shutdown cancels waiting
Step Runs before running ones, so capacity freed by shutdown cannot start
them.

A later wait belongs to a running Step Run that has done work. It keeps the
ordinary interruption behaviour, so completed work is not replayed. Its wait
is recorded and does not count towards step time limits.

## Consequences

- There is no limit on open Work Items. Ordering by stage and age is how
  started work finishes before new work.
- The job worker claims every due lifecycle job. The gate decides what runs,
  so there is no separate fiber budget.
- Small or decision-only work may repeatedly overtake a request that needs
  both resources, and build work may wait while later stages use the
  capacity, even below a guaranteed minimum.
- Queue recency is in memory and does not survive a restart.
- At startup, Work Items an earlier version left waiting for a Worker Slot
  get their Step Run.

## Rejected alternatives

- Separate gates per resource: a request could hold one resource while it
  waits for the other.
- Reserving capacity for skipped requests or simulating future grants: idle
  capacity and complex rules for a small gain.
