# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the right-hand column to match whatever vocabulary you actually use.

## Spec label

- **Single implementation ticket:** Use `ready-for-agent` alone. A standalone
  ticket needs no parent, even when its description contains the full spec.
- **Work split across tickets:** Put `spec` on the parent and `ready-for-agent`
  on each child the Harness should implement. The parent can also carry
  `ready-for-agent`, but the Harness validates the combined result after all
  descendants close; it does not implement the parent.

A Linear issue labeled both `spec` and `ready-for-agent` with no children is
omitted from the Harness repository issue list, even after a refresh. If the
issue itself is the implementation ticket, remove `spec` and keep
`ready-for-agent`. See [ADR 0085](../adr/0085-validate-spec-delivery-after-all-children-close.md).
