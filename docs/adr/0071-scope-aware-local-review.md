# Scope-Aware Local Review

## Decision

Implement, Review, and review repairs share `.ready-for-agent/scope.md` in
the Work Item worktree. The harness creates an initial handoff. When Implement
continues the same Session on Retry or after an Issue decision, it directs the
agent to the current file. Fresh assignments include its contents.
Local Review reloads the file before each review, repair and low-severity
rerun assessment. The agent reconciles it with the Issue and explicit
operator decisions before acting or delegating, recording requirements,
amendments, accepted limitations, and deferred work with source references.
Operator amendments take precedence over conflicting original Issue text;
agent proposals and findings cannot grant themselves scope approval.

The file survives Retry, process restarts, and Session compaction while the
worktree exists. Existing harness-artifact exclusions keep it out of commits
and Review product-change fingerprints. Existing Work Items acquire the handoff
on their next Review. Operators may also edit it directly. Delegated reviewers
receive the reconciled handoff, not merely the original Issue link.

The first assignment for each Review role includes full instructions and
scope. OpenCode can shorten later turns only when the current Session retains
a successfully completed full prompt for that role, Work Item, worktree and
instruction set. Missing or ambiguous history, including compaction that
removed that prompt, restores full guidance. Other backends receive full
prompts. Continuations reference the durable file and include changed scope
when the latest retained handoff differs. OpenCode can compact between the
history check and inference. Each continuation therefore directs the agent
to a turn-scoped copy of the full role guidance if it is missing or uncertain.
If the copy cannot be prepared, the harness sends the full prompt.
Each review still assesses the entire current product diff, including repairs
and new regressions.

Review Findings must establish a regression introduced by the change or an
unmet agreed requirement, supported by a failing example or a concrete code
path and applicable preconditions. Pre-existing out-of-scope limitations and
speculative hardening are non-blocking follow-up observations and do not
contribute to the result severity. Production incidents are not required as
evidence. A genuine dependency on broader work calls for a scope decision.

The builder may clear findings of any reported severity with a recorded,
evidence-backed rationale: disproven, pre-existing and outside the agreed
scope, or covered by an explicit operator-accepted limitation. Mere
disagreement, uncertainty, or repair cost is not clearance. Valid unresolved
high findings still stop for human attention, and high deferrals are still
rejected. A claimed clearance accompanied by product changes is verified and
reviewed again rather than bypassing checks.

When a repair also defers a finding, the next assessment receives the
severity and reason. The agent investigates new or changed evidence normally.
If only the same finding remains, the evidence is materially unchanged and
resolution needs operator input, the reviewer asks the concrete scope
question through Decision needed, even after the sixth repair. The agent's
deferral grants no acceptance. Explicit operator decisions apply on Resume.
Ordinary low and medium deferrals and blocking high findings retain their
existing treatment.

When repairs keep leading to new medium or high findings, the design check in
ADR 0029 may question the approach or an over-strict requirement. It uses the
same handoff and Decision needed flow. The operator may adopt the proposed
alternative, accept the findings as limitations or continue repairing. The
check's proposal grants no scope approval. A recorded choice to continue is
respected in later Step Runs unless the evidence materially changes.

The harness owns full-review scheduling. Build and repair prompts request
focused verification and prohibit nested full-worktree reviews. Existing
Pre-Commit checks, severity-based reruns, and fix-round limits remain in force.

## Trade-offs

This is a local handoff and prompt policy, not a database workflow. The design
check adds one bounded Agent Turn within Review. Recording decisions and
evaluating evidence still depend on agent judgment. The harness cannot reconstruct operator decisions already lost from
a legacy Session; the operator must restate them or edit the handoff. Reset
removes the handoff with the worktree. It is not a replacement for updating the
Issue when a scope amendment should apply to future Work Items.
