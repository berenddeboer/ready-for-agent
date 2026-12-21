---
name: vendor-update
description: Update vendor packages across this Bun workspace. Use for dependency upgrades, reviewing bun outdated -r, aligning runtime and library pins, or resolving bun audit findings.
---

# Vendor update

## Choose releases

1. Work from the repository root. Check `git status --short` and compare `bun --version` with `mise exec -- bun --version`. Use `mise exec --` for the commands below so local checks match CI. If the user requests a Bun upgrade, change the pin in `mise.toml`, verify CI installs Bun from it, and align `@types/bun` across workspaces.
2. Run `bun outdated -r`. For an inventory-only request, report the results and stop. For an update, cover every workspace within scope, including root dev dependencies. Compare **Current**, **Update** and **Latest**: exact pins can hide available upgrades in the Update column. Respect `bunfig.toml` minimum release age; an asterisk with equal versions can mean there is nothing eligible to change.
3. Apply eligible green (patch) and orange (minor) upgrades wherever compatible. Use the version numbers when color is absent. Check breaking changes in 0.x releases. If Latest is a major, still take an available same-major update. Discuss major changes with the user before applying them, including transitive overrides. Explain the benefit, migration cost and alternatives. Continue independent work while majors are deferred.

## Update and verify

- Preserve aliases, pin styles and `workspace:` links. Update the manifests and root overrides together. Keep the Effect runtime and matching platform, SQL and test packages aligned. Check `@effect/tsgo` separately; its version follows its own releases. Keep Nx packages in sync, check Biome's schema version, and check TanStack Start's Router dependency for duplicate versions.
- Treat OpenCode libraries and the CLI baseline as separate decisions. Follow the repository's CLI contract rules for baseline or invocation changes.
- Run `bun install --linker=isolated` and review the manifest and `bun.lock` diffs. When compiler tooling changes, verify the prepare step, `node_modules/.bin/tsc --version`, and Nx project discovery. Preserve the classic TypeScript alias while Nx needs it.
- Run `bun outdated -r` again. Account for every remaining patch and minor. Resolve failures from changed APIs, fixtures and formatting without weakening the checks.

## Audit and finish

1. Run `bun audit` on the full lockfile. Aim for zero critical findings first, then zero high. Use `bun why <package>` and `bun audit fix --dry-run` to identify affected parents and constraints. Prefer upgrading the parent or taking a compatible fixed release. Review changes before applying fixes. Keep release-age and audit settings intact.
2. For an approved override, exercise each affected consumer's real API, including streaming paths. A clean audit alone cannot establish compatibility. Remove an incompatible override, restore the lockfile with Bun, and explain the blocker. Ask before taking on maintained vendor patches.
3. Verify the final state with `bun install --frozen-lockfile --linker=isolated`, `bunx nx affected -t lint knip test typecheck` against the relevant base, and any affected contract or integration checks. Run `git diff --check`, `bun outdated -r` and `bun audit` again.
4. Report upgrades, deferred majors, incompatible versions, checks and final audit counts by severity. Name outstanding critical and high dependencies and what blocks each fix. If the audit could not run, say so explicitly.
