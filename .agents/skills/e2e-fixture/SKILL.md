---
name: e2e-fixture
description: Maintain the Harness live Forge test repositories. Use for missing sentinel issues, GitLab fixture setup, or rotating GitHub and GitLab credentials in the Keymaxxer test vault.
---

# Maintain the live Forge fixtures

Check `apps/harness/e2e/support/constants.ts` for the expected project and
issue identity. Distinguish a missing credential from a missing issue before
changing anything. A fork pull request normally has no access to CI secrets.

## Restore a fixture

Keep the sentinel issue open, labelled `ready-for-agent`, and free of
parents, children, blockers, and pull or merge requests that would close it.
Preserve unrelated issues.

Drupal.org restricts project creation and issue settings through its API.
For a new GitLab fixture, have the operator create the project in the UI,
enable Issues, and push an initial commit. Run `scripts/setup-gitlab-e2e-fixture.sh`
with an authorized setup account. Check the printed issue number against the
expected one before running the suite.

## Rotate credentials

Read `scripts/regenerate-e2e-keymaxxer-vault.sh` for the required token
permissions and run it with `--help` for the available options. Use read-only
tokens for CI. Keep setup credentials out of the vault.

Have the operator supply tokens at the hidden prompts and load the existing
master key from their secret manager. Never request secrets in chat or put
them in command arguments. Use `--with-gitlab` to preserve both credentials.
A master key change also requires updating the GitHub Actions secret.

Verify both fixtures with `E2E_REQUIRE_GITLAB=1 bunx nx run harness:e2e-live-forge`
so a skipped GitLab scenario cannot mask a missing credential. Check that
only `vault.db` and `vault.meta.json` changed in the fixture directory.
Report which checks passed and any outstanding operator steps.
