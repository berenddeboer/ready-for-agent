# Agent instructions

Lint, type checks and tests enforce this repository's rules, and their failure
messages say how to fix a problem. This file holds only what they cannot check.

- **Talk to the user like a product owner:** decisions, outcomes and
  trade-offs. Keep file paths, function names and other internals for the code
  and commits unless the user asks.
- **Run the checks CI runs, through Nx:**
  `bunx nx affected -t lint knip typecheck test`.
- **Domain model changes start in `ontology/*.ttl`.** Then run
  `bunx nx run lifecycle-model:generate`; never edit generated files.
- **Effect:** read the real source in `~/.local/share/effect-solutions/effect`
  instead of guessing an API.
- **Tickets and specs live in Linear:** workspace `berenddeboer`, team `BER`,
  project `ready-for-agent`. Use `$LINEAR_API_KEY` if no Linear tool is
  available, and never create GitHub issues instead. Code and pull requests
  live on GitHub.
- **Linear labels:** `ready-for-agent` marks work the Harness should implement.
  When work is split, put `spec` on the parent and `ready-for-agent` on each
  child. An issue labelled `spec` with no children is ignored.
