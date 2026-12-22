# What the guidance claimed, and what now enforces it

Snapshot: commit `f2f9de679`. [inventory.tsv](inventory.tsv) lists all 198 files
with sizes and hashes: 954,530 bytes in total. There are no nested `AGENTS.md`
files, `CLAUDE.md` files or Cursor rules.

This records the audit before the evaluation. [results.md](results.md) says what
happened to each file afterwards.

Each claim is one of:

- **Restated:** code, types or an existing test already say it. Delete.
- **Enforceable:** a check replaces the text. "New" checks were added here.
- **Judgment:** no check can decide it. Keep only if short.

Claims are classified one by one for text that steers agents. Decision records,
specs and research notes are classified per kind, at the end.

## New checks

Each one passes on the current code and was confirmed to fail on a planted
violation. All of them run in the `quality-gates` job, through `nx affected`.

| Check | Where | Replaces |
| --- | --- | --- |
| Nx settings live in `project.json`, never under `nx` in `package.json`. Four packages broke this rule and were fixed | `scripts/repo-rules/repo-rules.test.ts` | `AGENTS.md`, "Nx project config" |
| Every `.agents/skills` entry is linked for Claude Code, and its name matches its folder | `scripts/repo-rules/repo-rules.test.ts` | `AGENTS.md`, "Agent skills" |
| Instruction files only cite files that exist | `scripts/repo-rules/repo-rules.test.ts` | manual upkeep |
| Every flag and API path that the OpenCode adapter or the jump command passes to OpenCode is in `CLI-CONTRACT.md` | `scripts/opencode-contract-ci.test.ts` | `AGENTS.md`, "OpenCode CLI contract" |
| Blank model identifiers from Claude Code are ignored | `packages/claude/test/claude.spec.ts` | nothing: a failure that recurred in the evaluation |
| `styles.css` gains no component classes | `apps/harness/test/interchange-phase5.test.ts` | `ARCHITECTURE.md`, "Tailwind first" |
| The harness server cannot be started in the foreground from OpenCode | `.opencode/plugin/stop-dumb-tool-calls.js` | `AGENTS.md`, "Harness preview server" |
| `import type`, `const` and `node:` imports are errors, not warnings | `biome.json` | `typescript-best-practices` |
| No `console.log` in shipped code, except command-line output | `biome.json` | `typescript-best-practices` |

## `AGENTS.md`

| Claim | Class | Check or reason |
| --- | --- | --- |
| Start the preview server in the background, without a timeout | Enforceable | New tool-call guard |
| Talk like a product owner | Judgment | Kept |
| Skill files and links | Enforceable | New |
| Use global skills; do not copy them here | Judgment | Contradicted by the seven copies that were here |
| Specs and tickets live in Linear, pull requests on GitHub | Judgment | Kept, with the destination |
| `spec` and `ready-for-agent` labels | Judgment | Kept in two lines |
| Token scopes are in `docs/forge-token-scopes.md` | Restated | `forge-token-scopes-doc.test.ts`; error messages link to it |
| Fine-grained tokens get a 403 from the Checks API | Restated | `github-service` implements and tests the fallback |
| `workflows=write` differs from Actions write | Restated | `repository-credentials.ts` and its test |
| OpenCode invocations update the contract and pass `cli-contract` | Enforceable | New inventory check; required `opencode-cli-contract` job |
| `GLOSSARY.md` matches `ontology/context.ttl` | Enforceable | Existing parity test in `lifecycle-model:test` |
| Do not edit generated lifecycle files | Enforceable | Existing `lifecycle-model:check-generated` |
| Model changes start in the ontology | Judgment | Kept in one line: the check says what to run, not where to start |
| Run `effect-solutions` before writing Effect code | Judgment | Tested by the evaluation |
| Effect source is in `~/.local/share/effect-solutions` | Judgment | Kept: nothing in the repository reveals it |
| Run tasks through Nx, with `bunx` | Judgment | Kept in one line. The guard already blocks `run-many`, cache skipping and `--no-verify` in OpenCode |
| Use the `nx-workspace` and `nx-generate` skills first; when to use `nx_docs` | Judgment | Tested by the evaluation. `nx_docs` is not a tool in this repository |
| Never guess CLI flags | Judgment | Tested by the evaluation |
| Nx settings go in `project.json` | Enforceable | New |

## `ARCHITECTURE.md`

| Claim | Class | Check or reason |
| --- | --- | --- |
| SPA mode, one server, loopback by default | Restated | `vite.config.ts`, `listen-host.test.ts` |
| Separate GraphQL contract, client and handler packages | Restated | The packages |
| The sidecar's capability URL never reaches disk | Restated | `keymaxxer-service` sidecar tests |
| Turso, Effect services, job worker fibers, idle polling | Restated | Dependencies and `job-worker.ts` |
| Queue names, serial refresh, moving old refresh rows | Restated | `job-worker.test.ts` |
| Capacity limits and their defaults | Restated | `schema.ts`, `capacity-gate.spec.ts` |
| Visibility and one redelivery | Restated | `sqlite-queue-service.spec.ts` |
| `qjob-<ULID>` job IDs | Restated | The `queue-service` type |
| Finish issue #13 before implementing the worker | Restated | Out of date: the worker exists |
| Prefer Bun APIs | Judgment | Tested by the evaluation |
| The harness steers; the agent does the work | Judgment | Tested by the evaluation |
| Tailwind first, no new component classes | Enforceable | New |
| Data directory and `SQLITE_DATABASE_PATH` | Restated | `product-data-dir.test.ts`, `CONTRIBUTING.md` |

## `docs/agents`

| File | Class | Check or reason |
| --- | --- | --- |
| `issue-tracker.md` | Judgment | The destination and the "no GitHub issues" rule are kept in the root. The rest describes ordinary Linear use |
| `triage-labels.md` | Judgment | The rule for `spec` is kept. All five triage labels map to themselves |
| `domain.md` | Judgment | Generic; half of it describes a multi-context layout this repository does not use |

## Skills

| Skill | Class | Check or reason |
| --- | --- | --- |
| `ontology-change` | Enforceable | `check-generated`, parity, shape and transition tests. It wrongly says `type-defs.gen.ts` is checked in CI; that file is not committed |
| `typescript-best-practices` | Mixed | `any`, `!`, `import type` and `console.log` are lint errors. Casts, branding and exhaustiveness are judgment |
| `principle-*` (4) | Judgment | General engineering advice. Never loaded unless a person asks |
| `claroview` | Judgment | Procedure around `_sokrates/README.md`, which holds the policy |
| `vendor-update` | Judgment | Procedure; `tool-pins.test.ts` enforces the pins |
| `audit-opencode-session-tokens` | Judgment | Procedure around a script that a person starts |
| `code-review`, `codebase-design`, `diagnosing-bugs`, `improve-codebase-architecture`, `research`, `tdd`, `wait-what` | Judgment | Copies of public skills. `AGENTS.md` says not to copy them |
| `.opencode/skills/nx-*`, `link-workspace-packages` | Restated | Copies of Nx's skills. `nx-run-tasks` recommends `nx run-many`, which this repository's guard blocks |
| `ready-for-agent` | — | Published for harness operators and covered by a test. Not under test here |

## Records and specs

| Kind | Files | Bytes | Class |
| --- | --- | --- | --- |
| Decision records, `docs/adr` | 86 | 244,336 | The decision is restated in code; the reasoning is judgment |
| Specs, `docs/prd` | 3 | 49,542 | Restated: the features have shipped |
| Research notes, `docs/research` | 5 | 54,098 | Judgment: evidence for past decisions |
| Design system, `docs/harness-design-system.md` | 1 | 41,226 | Tokens and recipes are restated in `styles.css` and `ui.ts`; the rest is judgment |
| Domain model, `ontology/README.md` | 1 | 12,926 | Restated in the `.ttl` files; the explanation is judgment |
