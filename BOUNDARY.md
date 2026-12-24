# Boundary with agent-ops-kit

agent-harness and agent-ops-kit run on the same machine and inside the same agent. agent-harness owns the rules, the guardrails and the role workflows; agent-ops-kit owns the tools that preserve session state. This file states only the agent-harness side.

## What this repository owns

Everything in this repository. At the boundary, that means:

- `l0/rules.md` and every heading in it, including "Sessions", "Delegation within one task" and "Compact instructions".
- The L0 guard (`l0/guard.mjs`, `l0/policy.json`, `l0/tamper.mjs`), the `permissions.deny` entries it adds, the L0 git hooks and the SessionStart note.
- What the L0 installer writes outside the repository: `~/.agent-harness/`, the global git hook settings (`core.hooksPath`, `hook.agent-harness-*`), the hook entries in `~/.claude/settings.json`, and the managed block in `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. `~/.agent-harness/policy.local.json` belongs to the user; only its schema is owned here.
- The skills `secure-change`, `dependency-upgrade`, `iac-k8s-change` and `incident-triage`, and any later role packs.

## What this repository must not ship

- A skill named `session-handoff`, `task-brief` or `decide`. Mentioning a name is fine.
- A PreCompact brief hook or memory-history hooks.
- Anything that writes `task-*` files in the auto-memory folders (`~/.claude/projects/<project>/memory/`), or anything under `~/.local/state/agent-ops/`.
- Its own version of `baseline.mjs` or `docs/STANDARD.md` from agent-ops-kit.
- A dependency on agent-ops-kit: no import, install, call or run-time path, in code or in tests. A plain string in a test fixture is not a dependency. Docs may name agent-ops-kit but not copy its text.

## What needs a cross-project decision first

agent-ops-kit relies on the behavior below. Agree on a change with that project before making it here. Everything else follows this repository's own process.

| Touch point | Do not change alone |
|---|---|
| Managed block in `~/.claude/CLAUDE.md` | The `agent-harness:L0:begin` and `agent-harness:L0:end` markers, and the headings inside the block |
| Guard | Any rule that would deny, or ask on every use of: writes under `~/.claude/projects/*/memory/`, reads or writes under `~/.local/state/agent-ops/`, read-only git commands, or running `baseline.mjs` |
| Git hooks | What they do to commits in a repository without a remote or on a non-protected branch |
| SessionStart | The output of the L0 note |

Two guard rules are not restricted by this table: asking before an agent deletes or moves anything under `~/.local/state` (`user-data-delete`), and asking before `claude plugin` changes (`agent-plugin`).
