# Schedule work through one gate for model and local machine capacity

Status: accepted (supersedes ADR 0022 and ADR 0065, which are only in Git history)

A Work Item used to occupy a Worker Slot throughout its lifecycle, even while
it waited for CI or made a short decision. Capacity is now taken only while
the matching work runs, and two independent limits protect two different
things:

- **Model concurrency** (`maxConcurrentAgentTurns`, default 2) protects model
  capacity across local and remote workers.
- **Local machine concurrency** (`maxConcurrentWorkItems`, default 5) protects
  the CPU, memory and disk of the Harness machine from agents that code, build
  or test and from pre-commit checks.

The stored setting and API names are unchanged, so saved values survive the
upgrade and existing API clients keep working.

| Activity | Model | Local |
| --- | --- | --- |
| Agent Turn that can edit code or run builds or tests: Implement, applying fixes, install, commit, conflict and CI repair, Spec Validation | 1 | 1 |
| Read-only Agent Turn, decision or text: Review reviewing passes, verdicts, rerun assessment, assessing changes, merge decision, publication copy | 1 | 0 |
| Pre-commit check run by the harness: in Pre-Commit, inside Review, or by `git commit` | 0 | 1 |
| Agent Turn whose checkout is on a remote worker | 1 | 0 |
| Other harness operations: worktree creation, direct install, push, tracker and forge calls, CI polling | 0 | 0 |

An Agent Turn counts as work unless its call site marks it as a decision.
Work nested inside a turn that already holds capacity counts once.

Worktrees and direct installs used to take local capacity, so a new Work Item
could wait minutes for a checkout. They now run at once, so an agent finds them
ready when it gets its turn. An install can still run scripts and use the
machine; that is an accepted trade-off.

Pre-commit is the one harness operation that counts, because it can run lint,
type checks and the affected tests. It takes nothing when the repository has no
pre-commit hook. `git commit` runs all its hooks in one command, so when there
is a pre-commit hook the capacity is held until the commit ends. Post-checkout
and pre-push hooks take none.

Reviewers used to run tests and linters, so a reviewing pass counted as work.
Its prompt now makes it inspection-only, for its delegates too: no product
edits, builds, tests, type checks or lint. Pre-Commit runs those checks. This
is an instruction, not a sandbox: agent backends run with full access (ADR 0041,
ADR 0047), as they do for every other decision. A reviewer that ignores it uses
the machine without being counted.

## One waiting list, one pass

One in-memory gate per process holds one waiting list. A pass runs when a
request arrives, when capacity is released, and on a 200 ms check for changed
limits while anything waits.

A CI Repair request is granted at once, even when that exceeds a limit, but it
is counted like any other. Ordinary work is granted only while the count is
below the limit, so the excess drains as running work finishes. Repairs used to
be first on the waiting list only, which left red CI unattended until a running
turn ended. At most one repair per Repository is unfinished, which bounds the
excess.

The pass orders the other requests by:

1. Stage, closest to merged first: pull request (Commit and every later
   step), review (Review and Spec Validation), then build. The stage comes
   from the current Lifecycle Step, not from the activity.
2. Repositories below their guaranteed minimum of Agent Turns, for requests
   that need the model.
3. The Repository least recently granted capacity.
4. The oldest Work Item.
5. Arrival.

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
Pause again. Pause therefore cancels it, and after
a restart its job is offered again without Retry. Shutdown cancels waiting
Step Runs before running ones, so capacity freed by shutdown cannot start
them.

A harness operation that takes no capacity also starts the Step Run. If a
failed install, push or commit then needs an agent, that wait is a later wait,
so the operation does not run again.

A later wait belongs to a running Step Run that has done work. It keeps the
ordinary interruption behaviour, so completed work is not replayed. Its wait
is recorded and does not count towards step time limits.

A waiting Review also shows what it is waiting to do, such as "Waiting to apply
findings". That activity is kept on the Step Run because the wait replaces its
reason.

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
