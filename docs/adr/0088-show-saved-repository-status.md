# Pages show saved Repository status

Status: accepted

Opening a page should never have to wait for a Forge to report Repository
status. Pages read the latest status held by the Harness. Background work
observes it and announces changes through existing notifications. Explicit
operator actions such as opening the CI Gate catalog may still make live
requests.

For example, Repository refresh saves open non-draft PR counts after Issue
and CI Gate work. Repos shows the last successful count, which may be stale
through an outage or a token change. Until the first successful observation
for the current GitHub or GitLab project, Repos shows the count as unavailable.
This keeps page reads and local actions responsive even during a slow lookup.

Credential details follow the same rule. The credential check that gates Issue
Polling saves whether each Repository has a credential and its Keymaxxer secret
name, never the token. A check that Keymaxxer cannot answer keeps the last saved
details. They are for display only: Forge operations resolve credentials when
they run.

## PR counts and Issue refreshes

Each due count gets ten seconds, including admission and retries. Shortening
that window to the next scheduled Issue poll can repeatedly interrupt healthy
lookups, leaving Repos without a count. Under [ADR 0050](0050-harness-github-operation-coordinator.md),
manual and scheduled GitHub refreshes may wait for the rest of an active
count's budget. The Harness releases the GitHub permit at timeout. Count
failures leave Issue Polling cadence and failure backoff unchanged.

The [Keymaxxer Sidecar](0004-development-keymaxxer-sidecar.md) serializes
approval prompts. A prompt already open when a count expires may keep other
vault-backed work waiting until the prompt settles. Approving the expired
count cannot start a Forge request.
