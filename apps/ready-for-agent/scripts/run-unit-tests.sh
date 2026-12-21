#!/usr/bin/env bash
# Bun runs all CLI suites, including those using @effect/vitest.
set -euo pipefail

conditions="@ready-for-agent/source"
ignore_args=()

# Only opt out when CI explicitly schedules check-usage alongside test.
# Standalone runs (including Nx without dependencies) stay complete.
if [[ "${RFA_SEPARATE_USAGE_CHECKS:-}" == 1 ]]; then
  ignore_args+=(
    --path-ignore-patterns="**/cli-usage-parity.test.ts"
    --path-ignore-patterns="**/generate-usage-completions.test.ts"
  )
fi

# Real tmux sessions plus direnv/mise activation exceed the 15s default.
# That file skips when the tools are absent.
integration_ignore=(
  --path-ignore-patterns="**/jump-tmux-shell.integration.test.ts"
  --path-ignore-patterns="**/interactive-resume-v2-contract.test.ts"
)

# Match the 15s default used for ready-for-agent Bun suites on main (host-binary
# smoke can exceed the Bun default under load).
bun --conditions="$conditions" test --parallel=3 --timeout=15000 \
  --preload ./test/effect-vitest-ci.ts "${ignore_args[@]}" "${integration_ignore[@]}"
bun --conditions="$conditions" test --timeout=60000 \
  src/jump-tmux-shell.integration.test.ts
