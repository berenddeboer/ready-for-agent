# Repository CI gate is a best-effort failure circuit breaker

[ADR 0075](0075-ci-repair-work-item.md) adds the CI Repair Work Item, which
the gate starts on the earliest observed failure (on GitHub, the first failed
job of a run, which also closes the gate), and renames the per-Work-Item
authorization below to CI Gate Bypass. Gate observation, CI Failure Incidents,
and the hold on ordinary merges remain in force.

Each Repository may watch operator-selected, Forge-native CI Gate Definitions on its default branch. Observation is periodic and optimistic until a failure is seen. On GitHub the first failed job of a still-running run is that failure and closes the gate; GitLab and Azure DevOps keep using a terminal run. That failure latches the Repository CI Gate Closed until a newer success is observed or the definition is removed, while unavailable definitions make the gate Degraded without blocking work.

Newer is the Forge's authoritative run/source order, not wall-clock completion. A successful rerun of the failed run also clears that failure. Pending or running runs do not prevent recovery and must not hide a qualifying success that is already newer than the latched failure. A still-newer observed failure keeps the gate Closed, including when an older run later finishes green.

A Closed gate holds only the merge of ordinary work. New work still starts and started work still advances, including conflict resolution, until Merge PR, where it keeps its merge decision and waits without capacity. When the gate is no longer Closed, Merge PR rechecks checks and mergeability; a conflict found then goes through the usual resolution step. While held, a pull request is not polled. The gate used to hold new work before its first Step Run as well, which froze the Repository while CI was red. Each closure is a durable CI Failure Incident: additional failures join it, and an explicit CI Repair authorization crosses the gate only for that incident, receives no reserved capacity, and bypasses none of the Work Item PR's checks, Merge Policy, conflict handling, or Forge rules.

The circuit breaker governs Harness-initiated merges using the last observed state. It deliberately does not synchronously re-query CI before merge, wait for green after each merge, cancel an in-flight merge, or control human and Forge-native auto-merges; these limits keep observation inexpensive and accept a small best-effort race.

All three Forges ship behind one Forge-neutral interface using the existing Repository credential and official APIs: active GitHub workflows, one synthesized GitLab Project pipeline, and Azure DevOps build pipelines. Observation shares the Repository polling cadence but fails independently from Issue reconciliation; missing permissions or unavailable saved definitions are visible as Degraded and do not erase an existing failure latch.

Incident summaries and repair authorizations are durable audit history without CI logs or operator identity, because the Harness has no authenticated user concept. The Repository and CLI expose Open, Closed, and Degraded status plus current diagnostics; new repair actions are available only during a Closed incident, while existing Repositories remain unchanged with no selected definitions until an operator opts in.
