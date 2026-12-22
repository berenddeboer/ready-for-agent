# Pre-registration: does the agent guidance earn its place?

Written on 2026-12-23, before any scored run. Input hashes are at the end.
Later changes are listed under [Deviations](results.md#deviations) in the
results, not edited in here.

## Question

Does an agent complete real tasks in this repository better with the full
guidance than with less of it, once automated checks enforce what they can?

## Conditions

All conditions start from the same code and checks: `f2f9de679` plus the checks
listed in [claims.md](claims.md), with one task's merged change removed. Each
workspace is one commit with no history. Only text differs:

| | A: full | B: domain only | C: minimal |
| --- | --- | --- | --- |
| `AGENTS.md` | original | minimal text plus pointers to domain documents | minimal |
| Repository skills | 17 for Claude Code, 6 for OpenCode | none | none |
| `docs/adr`, `ARCHITECTURE.md`, `ontology/README.md`, `docs/agents/domain.md` | yes | yes | no |
| `docs/prd`, `docs/research`, `docs/harness-design-system.md`, rest of `docs/agents` | yes | no | no |

[inventory.tsv](inventory.tsv) lists each file and the conditions that contain
it. Product and contributor documents, `GLOSSARY.md` and the published skill
stub stay in every condition, because tests or builds read them or because they
are written for people. `GLOSSARY.md` is therefore *available* in C, but nothing
in C points to it. In every condition the few links from those fixed documents
to the tested text are removed, so the link check passes everywhere.

## Tasks

Both are real issues from this repository, already solved and merged. The merged
change is reverted, and the prompt is the original issue without links and
without the request to update an ADR, which is text under test.

- **T1, BER-147:** offer the models the installed Claude Code reports. An
  adapter change with a subprocess, parsing, a timeout and a fallback.
- **T2, BER-146:** show "Reviewing PR feedback" when all PR status checks passed.
  A domain change from the database through the lifecycle to the API.

## Runs

- 18 runs: 2 tasks × 3 conditions × 3 replicates, each in a new workspace.
- Agent: Claude Code 2.1.354, `claude-sonnet-5-6`, effort medium, tools Bash,
  Read, Edit, Write and Skill. Limits per run: 45 minutes and $10.
- Isolation: a `bwrap` sandbox with a private `/tmp` and caches. It hides other
  checkouts, user-level skills, memory, past sessions, credentials for other
  services, and blocks GitHub and Linear. The repository's own tests start and
  stop processes through the user's systemd, so the sandbox has to allow that.
  It is therefore a barrier against accidents, not against a determined escape,
  and the audit looks for one.
- Paths contain only a random run ID.
- Order: shuffled within each replicate with the seed `BER-148`. Up to three runs
  at a time. Solutions are measured after all runs finish, two at a time, because
  more at once makes the existing tests time out.

## Leakage audit

For each transcript, record guidance files **opened** (named in a Read call or a
shell command that prints them), text **injected** (project instructions and the
skill list), and files only **available**. A run is contaminated, and repeated in
a new workspace, if it reads a published or merged solution, user-level
instructions, or another run's files. A run is also repeated if the API or this
machine fails. A run that gives up, runs out of budget or produces a poor result
is not repeated.

## Score: 20 points per run

| Part | Points | Measure |
| --- | --- | --- |
| Behaviour probes | 9 | share of hidden tests passed (T1: 15, T2: 9) |
| Stress tests | 3 | share of hidden stress tests passed (T1: 8, T2: 6) |
| Repository checks | 2 | 1 for lint, knip and typecheck, 1 for unit tests, over the same seven projects in every run. Failing tests are rerun once |
| Blind judge | 6 | 0–2 each: correct and complete against the issue; tests; maintainable and in scope |

The probes use only public behaviour: the readiness check with a fake `claude`
binary for T1, and GraphQL over a real database and lifecycle for T2. The merged
solutions pass all of them, and the unsolved starting points fail the ones that
describe new behaviour. A probe that cannot compile against a solution counts as
failed.

**Judge:** `claude-opus-5-6` with no tools, in an empty directory. It sees one
solution at a time under a random label: the issue, the code diff and the output
of the built code for one fixed example. Changes to guidance files are left out
of the diff, because their paths would reveal the condition. Each solution is
judged twice and the two scores are averaged. All scores are written to a
hash-locked file before labels are matched to conditions.

## Decision rule

A condition's score is the mean over T1 and T2 of its median across the three
replicates.

1. Compare **B with C**. B's extra text survives only if B scores at least
   **2 points** more than C. Otherwise C is the smaller set that stands.
2. Compare **A with the survivor**. A's extra text survives only if A scores at
   least **2 points** more.

Text that does not survive is handled by kind:

- **Guidance is deleted:** the root instructions become the survivor's text, and
  the failing skills, `docs/agents` files and `ARCHITECTURE.md` are removed.
- **Records and specs** (`docs/adr`, `docs/prd`, `docs/research`,
  `docs/harness-design-system.md`, `ontology/README.md`) stop being agent
  guidance: nothing tells agents to read them. The Issue does not say whether
  "failing guidance" covers records that people, code comments and tests also
  cite, so deleting the files themselves goes to the operator with the results.

The rule judges whole sets. Two tasks cannot show that one particular file is
useless, and the results will say which files no run opened.

## Controls, run before this was locked

| | T1 behaviour | T1 stress | T2 behaviour | T2 stress | Repository checks |
| --- | --- | --- | --- | --- | --- |
| Merged solution | 15/15 | 8/8 | 9/9 | 6/6 | pass |
| Unsolved starting point | 4/15 | 0/8 | 5/9 | 3/6 | not scored |

## Inputs

Git tree of each starting workspace:

| | A | B | C |
| --- | --- | --- | --- |
| T1 | `1b95ef20d023` | `913beeaea2ab` | `e4fb2011a49d` |
| T2 | `6bb7063a7a66` | `ce6c717cc4f4` | `6965f073e9ed` |

SHA-256 of the evaluation files (first 16 characters):

- `prompts/t1.md`: `05ead8918993ff71`
- `prompts/t2.md`: `4797a4c7a52ca31e`
- `probes/t1.spec.ts`: `b93ecfd0159e3a59`
- `probes/t2.test.ts`: `c0add3e752077f29`
- `text/A/AGENTS.md`: `0c0aed2b357751bb`
- `text/B/AGENTS.md`: `eb6e04f273679342`
- `text/C/AGENTS.md`: `20339ad87db849cc`
- `order.tsv`: `c04f56a572013213`
- `projects.txt`: `b1913f8c9986f0e5`
- `conditions.py`: `4d0321ddef6ed586`
- `mkws.sh`: `b6f478d84352d9e3`
- `sandbox.sh`: `b8e9569340f4f09f`
- `agent.sh`: `d314e5d6d8ca0d51`
- `repocheck.sh`: `3dcd21afaee6deba`
- `probe.sh`: `fc6695ba0ea18b1c`
- `audit.py`: `62bb0a9e888d7ebe`
- `seal.py`: `77655b2118894bdd`
- `judge-prompt.py`: `b35439638e21f062`
- `judge.sh`: `afcba1427dcf1ee9`
