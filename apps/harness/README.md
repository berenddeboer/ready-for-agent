# Ready for Agent Harness

Use the Harness to choose issues for your coding agent, follow work in
progress, and review changes that need your attention.

## Get started

Check the [requirements](../../README.md#requirements), then run:

```sh
npx ready-for-agent@latest
```

The Harness opens at [http://127.0.0.1:6056](http://127.0.0.1:6056).

1. In **Settings**, choose a coding agent and a default build model.
2. Select a local Git repository or paste its path. Click **Inspect**, verify
   the repository details, then click **Confirm and add**.
3. Label an issue `ready-for-agent` or use the same tag in Azure Boards.
4. Open **Repos** to choose an issue to implement. Follow its progress in
   **Pipeline**.

If the issue doesn't appear, see [Troubleshooting](../../README.md#troubleshooting).

## Access from another device

By default, only your computer can reach the Harness. **Anyone who can
connect can change or delete work without signing in.** Restrict access to
trusted devices if you [enable remote access](../../README.md#listen-on-all-interfaces-or-a-specific-address).

## Find your data

The Harness stores `ready-for-agent.db` in these default locations:

- Linux: `~/.local/share/ready-for-agent/` or `$XDG_DATA_HOME/ready-for-agent/`
- macOS: `~/Library/Application Support/ready-for-agent/`
- Windows: `%LOCALAPPDATA%\ready-for-agent\`

Set `SQLITE_DATABASE_PATH` to use a different database file. Stop the Harness
before moving the file or editing it with another tool.
