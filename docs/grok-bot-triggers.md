# Grok Bot triggers

Connect Grok Bot to the [MCP server](../README.md#mcp) first.
Create a [webhook trigger in Grok](https://docs.grok.com/grok-bot/routine-triggers#webhooks).
On the harness host, save the routine URL and bearer key in
`$XDG_CONFIG_HOME/ready-for-agent/webhooks.json` if `XDG_CONFIG_HOME` is an
absolute path, or `~/.config/ready-for-agent/webhooks.json` in the harness user's
home otherwise. Keep the file outside the repository and readable only by the
harness user. For example:

```json
{"grok-work":{"url":"https://example.org/replace-with-routine-url","bearerKey":"<routine-bearer-key>"}}
```

To use a different file, set `READY_FOR_AGENT_WEBHOOKS_FILE` to its path in the
harness environment. The harness reads the selected file at startup; restart it
after making changes. If the default file is absent, the harness starts with no
webhook destinations.

One destination can serve multiple repositories. Over the existing MCP
connection, ask the Bot to call `subscribe`:

```json
{"repository":"github.com://acme/widgets","destination":"grok-work","events":["work_available","attention_needed","pr_merged"]}
```

`list-subscriptions` lists destination names and the ID for each repository/event
filter. Re-registering preserves those IDs. `cancel-subscription` takes `repository`
and `subscriptionId`; it discards pending deliveries for that filter (a POST
already in flight may arrive).

Only future observations are sent. Forge changes arrive **after the harness
observes them**, e.g. during repository refresh. A `work_available` POST batches
new Intake Candidates with `IMPLEMENT_NOW` or `QUEUE`; `attention_needed` includes
the Work Item and reason; `pr_merged` identifies the Work Item and confirmed PR.
The outbound HTTPS POST carries the routine's bearer authorization and JSON
`id`, `type`, and `repositoryId`. Use `candidates` or `status` over MCP for details.
Transient failures are retried with backoff across restarts; deduplicate on `id`.
A 2xx response acknowledges receipt, not completion of the Bot's work.
