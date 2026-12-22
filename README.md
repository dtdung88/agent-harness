# agent-harness

A **vendor-neutral** harness for AI coding agents (Claude Code, Codex, …), built for DevSecOps.
The harness belongs to the **project**, not to the agent: switching agents does not mean rewriting your workflow or policy.

## Three layers

| Layer | Where | Role |
|---|---|---|
| 1. Enforcement | `.githooks/`, `.github/workflows/`, `ci/gitlab/`, `CODEOWNERS`, sandbox | Mandatory for every agent and every human. This is where real security lives |
| 2. Canonical | `.agents/` (`harness.json`, `AGENTS.base.md`, `skills/`), `stacks/` | Single source of truth |
| 3. Adapters (generated) | `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.mcp.json`, `.codex/` | Per-agent translation. Never edit by hand |

## Personal baseline (L0) — install once per machine

L0 applies to **every repository** you open, including a brand-new one with no rules yet: no push to protected branches, no force push, no hook bypass, no secret reads, destructive operations blocked. See `docs/DESIGN.md` §6.1.

```bash
node l0/install.mjs              # dry run: shows exactly what will change
node l0/install.mjs --apply      # install (backs up every file it touches)
node l0/install.mjs --doctor     # check the installed state
node l0/install.mjs --uninstall --apply
```

The guard asks before every `git push` by an agent. It also asks before an agent installs, enables or updates a Claude Code plugin (its hooks run outside the guard), changes your user-level instructions (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`), or deletes anything under `~/.config`, `~/.local/share` or `~/.local/state`. Rewriting your own feature branch is allowed with `--force-with-lease`; the question says so when the push would discard commits by another author. Recommended alongside it, because IDE background fetches can defeat the lease: `git config --global push.useForceIfIncludes true`.

Then add your own remotes (e.g. `github.com/<your-account>/`) to `allowed_remote_prefixes` in `~/.agent-harness/policy.local.json`. That file is yours: the installer creates it once and never overwrites it. First push of a brand-new repo to `main` is a human-only override: `HARNESS_ALLOW_PROTECTED_PUSH=1 git push -u origin main`.

If you always push straight to `main` in one of your repositories, list it in the same file. This allows fast-forward pushes by you; force pushes, branch deletion and agent pushes stay blocked. `expires` is optional.

```json
"protected_push_exemptions": [
  { "remote": "github.com/<your-account>/<repo>", "branches": ["main"], "reason": "docs only", "expires": "2027-12-31" }
]
```

A repository that sets its own `core.hooksPath` (husky, `.githooks`) needs no change: git >= 2.54 runs the L0 hooks there as well. Older git skips them, and `--doctor` and the session start note say so.

### Personal skills

`l0/skills/` holds personal skills that follow you everywhere, for example `session-handoff` (end a session with a handoff, resume from one). The installer does not copy them. Upload each one to claude.ai instead, so it works in chat and Claude Code syncs it down to `~/.claude/skills/synced/` (v2.1.273 or later, signed in with a claude.ai account):

```bash
cd l0/skills && zip -r /tmp/session-handoff.zip session-handoff
```

Then in claude.ai: **Plugins → Add → Upload plugin** (older layout: **Customize → Skills → Create skill → Upload a skill**). Do not also copy the skill into `~/.claude/skills/`: Claude Code would load it twice. The matching session and delegation rules are part of `l0/rules.md`, so the installer already writes them to `CLAUDE.md` and Codex `AGENTS.md`; for claude.ai chat, paste the "Sessions" and "Delegation within one task" sections into **Settings → Instructions**.

## Project harness — getting started

```bash
# 1. Copy this template into your project (or use it as a template repo)
# 2. Edit .agents/harness.json: profile (personal|enterprise), stacks, mcp
node scripts/sync-agents.mjs          # generate adapters for Claude + Codex
git config core.hooksPath .githooks   # enable pre-commit
node scripts/verify.mjs --local       # dry run (missing tools only warn)
```

Commit the generated adapters so agents work right after cloning. CI runs `sync-agents.mjs --check` to catch hand edits.

## Choosing stacks per project

`stacks` in `harness.json` is a list of pluggable profiles. `core` is always on.

| Project | `profile` | `stacks` | CI |
|---|---|---|---|
| Enterprise .NET + on-prem K8s | `enterprise` | `["dotnet", "k8s"]` | `include: local: ci/gitlab/harness.gitlab-ci.yml` |
| Personal (anything) | `personal` | `["node"]`, … | `.github/workflows/harness.yml` |

To add a stack (Go, Python, Terraform, …), create `stacks/<name>/stack.json` (verify steps) and `AGENTS.fragment.md` (conventions). No script changes needed.

## Adding a new agent

Add a `targets.has('<agent>')` branch in `scripts/sync-agents.mjs` that translates `harness.json` into that agent's format. Layers 1 and 2 stay unchanged.

## Guard and policy

- Rules live in `harness.json > commands.rules`, as `deny` (block) or `ask` (require a human).
- Claude: `prefix` rules become `permissions`, and a `PreToolUse` hook calls `scripts/guards/guard.mjs`. The hook parses the command line (`l0/tamper.mjs`), so it also catches compound commands such as `a && git push -f` or `bash -c "…"`, but not text that only mentions a command.
- Codex: `sandbox_mode`, `approval_policy` and `network_access` follow the profile. Setting `"rules": true` generates `.codex/rules/harness.rules` (execpolicy), **but verify the syntax against your Codex version first**.
- Every agent still has to pass the git hooks and CI.
- When changing a rule, add cases to `evals/guard-cases.json`. `node evals/eval-guard.mjs` is the policy regression suite.
- Audit: every command that passes through the guard is logged to `.agents/audit/commands.jsonl` (gitignored). In enterprise setups, ship this file to central logging.

## Caveats

- The guard is only the **first line of defense**. Regexes can be bypassed, so real limits must come from credentials: the agent's kubeconfig has dev/staging RBAC only, CI tokens are least-privilege, and production changes only go through the pipeline/GitOps.
- Codex only loads the project's `.codex/config.toml` when the project is trusted. Enterprises can enforce settings with an admin-managed `requirements.toml`.
- On GitLab, enable **Code owner approval** on protected branches so `CODEOWNERS` takes effect.
- In air-gapped environments, point the `*_IMAGE` variables in CI to the internal registry and pin them by digest.

## Design

The overall design (scopes L0/L1/L2, developer and operator planes, policy intents, SDLC playbook, roadmap) is in [`docs/DESIGN.md`](docs/DESIGN.md).

## License

[Apache-2.0](LICENSE)
