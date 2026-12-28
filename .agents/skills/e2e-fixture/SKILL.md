---
name: e2e-fixture
description: Maintain the Harness live Forge test repositories. Use for missing sentinel issues, GitLab fixture setup, or rotating GitHub and GitLab credentials for the live tests.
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

CI reads the fixtures with two GitHub Actions secrets of this repository. Use
read-only tokens limited to the fixture project:

- `E2E_GITHUB_TOKEN`: fine-grained, with Contents, Issues, Pull requests and
  Actions read access. Locally the tests fall back to the `gh` login.
- `E2E_GITLAB_TOKEN`: `read_api` and `read_repository`.

Have the operator enter each value at the hidden prompt of `gh secret set
<name>`. Never request secrets in chat or put them in command arguments. Keep
setup credentials out of these secrets.

Verify both fixtures with `E2E_REQUIRE_GITLAB=1 bunx nx run harness:e2e-live-forge`
so a skipped GitLab scenario cannot mask a missing credential. Report which
checks passed and any outstanding operator steps.
