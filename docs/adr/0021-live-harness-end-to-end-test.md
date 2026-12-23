# Validate Harness end to end against controlled Forge Repositories

Use a real, controlled Forge Repository to verify that adding a Repository
brings a known Issue into the UI. Read-only credentials keep CI from changing
shared Forge state, so workflows that push code or merge changes stay outside
this check.

Run scenarios that share a fixture one at a time to prevent interference.
When only the UI behavior matters, seed an isolated Harness database so the
tests can run in parallel and on fork pull requests without Forge credentials.
