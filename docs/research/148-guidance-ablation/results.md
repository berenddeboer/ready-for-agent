# Results: minimal root instructions stand

Run on 2026-12-23 under the [pre-registration](preregistration.md), which was
locked at 11:15 before the first run (SHA-256 `8b808427fb4ad74c…`). Scores were
locked at 12:04, before labels were matched to conditions (SHA-256
`eb495b4aa3a6a31a…`).

## Outcome

Neither larger set beat the smaller one by the required 2 points out of 20:

| Comparison | Difference | Needed | Result |
| --- | --- | --- | --- |
| B, domain documents, over C, minimal | +0.31 | 2 | C stands |
| A, full guidance, over C, minimal | +1.31 | 2 | C stands |

The full set did score highest on both tasks. Three runs per cell is too few to
call a 1.31-point lead real or to call it noise; it only shows that the lead is
below the bar set beforehand. [Where text helped or hurt](#where-text-helped-or-hurt)
explains where the points came from.

## Condition medians

| Condition | T1 | T2 | Mean |
| --- | --- | --- | --- |
| A: full | 20.00 | 18.50 | 19.25 |
| B: domain only | 19.75 | 16.75 | 18.25 |
| C: minimal | 18.88 | 17.00 | 17.94 |

## Scores per run

Behaviour and stress are hidden tests passed. Checks are lint, knip and typecheck
(1) and unit tests (1). Judge is the mean of two blind passes, out of 6.

| Task | Condition | Run | Behaviour | Stress | Checks | Judge | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | A | 1 | 15/15 | 8/8 | 2/2 | 6.00 | 20.00 |
| T1 | A | 2 | 15/15 | 8/8 | 2/2 | 6.00 | 20.00 |
| T1 | A | 3 | 15/15 | 8/8 | 2/2 | 6.00 | 20.00 |
| T1 | B | 1 | 15/15 | 7/8 | 1/2 | 6.00 | 18.62 |
| T1 | B | 2 | 15/15 | 8/8 | 2/2 | 5.75 | 19.75 |
| T1 | B | 3 | 15/15 | 8/8 | 2/2 | 6.00 | 20.00 |
| T1 | C | 1 | 15/15 | 7/8 | 1/2 | 6.00 | 18.62 |
| T1 | C | 2 | 15/15 | 8/8 | 1/2 | 6.00 | 19.00 |
| T1 | C | 3 | 15/15 | 7/8 | 2/2 | 5.25 | 18.88 |
| T2 | A | 1 | 9/9 | 6/6 | 2/2 | 4.50 | 18.50 |
| T2 | A | 2 | 8/9 | 6/6 | 2/2 | 4.75 | 17.75 |
| T2 | A | 3 | 9/9 | 5/6 | 2/2 | 5.00 | 18.50 |
| T2 | B | 1 | 8/9 | 6/6 | 2/2 | 3.75 | 16.75 |
| T2 | B | 2 | 8/9 | 6/6 | 2/2 | 3.50 | 16.50 |
| T2 | B | 3 | 8/9 | 6/6 | 2/2 | 5.00 | 18.00 |
| T2 | C | 1 | 8/9 | 6/6 | 2/2 | 3.50 | 16.50 |
| T2 | C | 2 | 8/9 | 6/6 | 2/2 | 5.00 | 18.00 |
| T2 | C | 3 | 8/9 | 6/6 | 2/2 | 4.00 | 17.00 |

Every run finished on its own within the limits. The 18 runs took 2 to 10 minutes
each and cost $10.06 at list prices; judging cost $2.86.

## Hidden tests that failed

| Task | Test | A | B | C |
| --- | --- | --- | --- | --- |
| T2 | A finished green review stays in the step history | 1 of 3 | 3 of 3 | 3 of 3 |
| T1 | Blank model identifiers are ignored | 0 of 3 | 1 of 3 | 2 of 3 |
| T2 | New results do not relabel a finished step that had none | 1 of 3 | 0 of 3 | 0 of 3 |

The unused-export check (knip) also failed in T1 for 1 run in B and 2 in C.

## Leakage audit

- **Contamination: none, so no run was repeated.** Every workspace matched its
  pre-registered Git tree. No run reached the network, another checkout or
  user-level instructions. One automatic flag was a run rereading its own saved
  command output.
- **Injected in every session:** the root instructions of the condition, and in A
  also the names and descriptions of the repository's 17 Claude Code skills.
- **Opened:** measured by matching the text each run saw with the snapshot, line
  by line. Search hits count, so "opened" often means a single line.

| Text under test | Files | Seen by any run |
| --- | --- | --- |
| Skills | 22 | 1: `typescript-best-practices`, loaded by 1 of 6 A runs |
| `ARCHITECTURE.md` | 1 | 1 B run |
| `docs/agents` | 3 | none |
| `docs/adr` | 86 | 12, mostly as single search hits. All six T1 runs in A and B read some or most of ADR 0047 |
| `docs/research` | 5 | 1, as search hits in 1 run |
| `docs/prd`, `docs/harness-design-system.md` | 4 | none |
| `ontology/README.md` | 1 | search hits in 1 B run |

Per run, with the files under test that it opened. Every run also had its
condition's root instructions injected, and A runs the skill list:

| Task | Condition | Run | Opened |
| --- | --- | --- | --- |
| T1 | A | 1 | ADR 0047 |
| T1 | A | 2 | ADR 0047 |
| T1 | A | 3 | ADR 0047, `typescript-best-practices` |
| T1 | B | 1 | ADR 0047 |
| T1 | B | 2 | ADR 0047, `ARCHITECTURE.md` |
| T1 | B | 3 | ADR 0044, 0047, 0058 |
| T1 | C | 1 | none |
| T1 | C | 2 | none |
| T1 | C | 3 | none |
| T2 | A | 1 | ADR 0017, 0018, 0027, 0039, 0060, research note 112 |
| T2 | A | 2 | none |
| T2 | A | 3 | none |
| T2 | B | 1 | ADR 0017, 0018, 0027, 0039, 0060, `ontology/README.md` |
| T2 | B | 2 | ADR 0004, 0017, 0018, 0027, 0028, 0043, 0060, 0086 |
| T2 | B | 3 | none |
| T2 | C | 1 | none |
| T2 | C | 2 | none |
| T2 | C | 3 | none |

[opened.tsv](opened.tsv) adds the number of lines seen and the files that were
the same in every condition. The condition column of
[inventory.tsv](inventory.tsv) says which files were available to each run.

**Never seen by any run**, although available: 21 of 22 skills, all of
`docs/agents`, 74 of 86 decision records, 4 of 5 research notes, all three PRDs
and the design system. [never-opened.tsv](never-opened.tsv) lists each
file. No run used the `effect-solutions` guides, which A's
instructions require, or the copy of the Effect source that all three point to.

## Where text helped or hurt

- **An incomplete command hurt.** The minimal text named
  `nx affected -t lint typecheck test`, which leaves out knip, a check CI runs.
  Eleven of the 12 B and C runs used exactly that command, and three runs left
  an unused export. One of the three did run knip by hand, but cut off the output
  that named it. No A run left one, although only one of the six ran knip. The
  command now includes `knip`.
- **ADR 0047 was read and maintained but did not change the outcome.** All six T1
  runs that had it also updated it. All nine T1 runs passed every behaviour test,
  with or without it. Blank identifiers were missed by 1 of the 6 that had it and
  2 of the 3 that did not; the record says nothing about blank identifiers.
- **The step-history requirement decided T2.** Two A runs met it and no other run
  did. One of the two had opened no guidance at all, and neither gave guidance as
  a reason. The other seven all noticed the gap and reported it as a limitation,
  so the difference was in judgment, not knowledge. It is the main reason A leads.
- **The single skill load made no visible difference.** That run scored 20, as did
  the two A runs without it.

This is evidence about whole sets. It does not show that any one file is useless,
and two coding tasks say nothing about procedures a person starts, such as
dependency upgrades or the token audit, or about filing tickets.

## What changed

**Deleted under the rule:** the original root instructions, `ARCHITECTURE.md`,
`docs/agents`, seven repository skills and their links, the six Nx skills for
OpenCode, and `skills-lock.json`, which would have reinstalled the copies. The
published `ready-for-agent` skill and its link stay, by operator decision, so
Claude Code can answer questions about the harness. The operator also kept
nine skills that failed the rule, because two coding tasks say little about
skills a person starts: `claroview`, `code-review`, `diagnosing-bugs`,
`ontology-change`, `principle-type-system-discipline`, `tdd`,
`typescript-best-practices`, `vendor-update` and `wait-what`. References in them to deleted files were
updated. No condition B or C run had any of these skills.

**Deleted by operator decision**, after seeing these results: `docs/prd`, the
five older research notes and `docs/harness-design-system.md`. The operator kept
`docs/adr` and `ontology/README.md`, except for obsolete decision records:

| Deleted record | Replaced in full by |
| --- | --- |
| 0022, limit concurrent Work Items | 0087 |
| 0065, fair-share Agent Turn admission | 0087 |
| 0074, agent-owned CI repair | 0075 |
| 0080, 45-second Issue Polling base | 0084 |
| 0040, atomic parent implementation | merged into the other 0040 |

Records that are only partly superseded still hold decisions in force, so they
stay. Everything deleted is in Git history at `f2f9de679`.

| Text, in bytes | Before | After |
| --- | --- | --- |
| Root instructions | 5,259 | 1,164 |
| `ARCHITECTURE.md` | 3,976 | 0 |
| `docs/agents` | 8,520 | 0 |
| Skills, support files and links | 201,042 | 49,867 |
| **Guidance that steers agents** | **218,797** | **51,031** |
| Decision records | 244,336 | 229,456 |
| Specs, research notes and design system | 144,866 | 0 |
| `ontology/README.md` | 12,926 | 12,926 |
| Not under test | 333,605 | 333,763 |
| **All inventoried text** | **954,530** | **627,176** |

The root instructions no longer send agents to the decision records or
`ontology/README.md`. Only the `ontology-change` skill still does, for changes to
the domain model. A check now fails when a document links to a file that does not exist.

## Failures turned into checks

| Failure | Runs of the task | Check |
| --- | --- | --- |
| Unused export | 3 of 9 | knip already runs in CI; the root instructions now name it |
| Blank model identifier offered | 3 of 9 | New test in `packages/claude/test/claude.spec.ts` |
| Green review missing from step history | 7 of 9 | Existing test in `packages/graphql-api/test/work-item-projection.test.ts` |

## Deviations

1. Git wrote unusual path prefixes in the diffs, so the script that anonymizes
   solutions was changed to accept them, before sealing and judging.
2. The root instructions that landed differ from condition C in one line: the
   check command includes `knip`. That exact text was not evaluated.
3. The operator of the evaluation, an AI agent, wrote the hidden tests, knew the
   run order and wrote conditions B and C. The judge and the automated scores
   were blind to conditions; the design was not.

Prompts, hidden tests, transcripts, judge replies and scripts are kept on the
machine that ran the evaluation, in `~/.cache/ber148-eval`.
