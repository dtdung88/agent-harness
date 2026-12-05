## Harness
- Agent configuration lives in `.agents/` (single source of truth). `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.mcp.json` and `.codex/` are **generated**. Do not edit them by hand; edit `.agents/` and run `node scripts/sync-agents.mjs`.
