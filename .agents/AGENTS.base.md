# Instructions for AI agents

This file is shared by every agent (Claude Code, Codex, …). It is the working contract between the agent and the project.

## Non-negotiable rules
1. **Verify before claiming done.** Always run `node scripts/verify.mjs` and only report completion when it passes. If it cannot run, say why. Never guess the result.
2. **Never touch production.** Do not use production contexts, credentials or namespaces. Every production change goes through an MR/PR and the pipeline.
3. **Never read, print or commit secrets.** Use environment variables or secret-manager references; never copy secret values into code or logs.
4. **Small, reversible changes.** Every change has a clear reason. Irreversible actions (delete, push, apply, publish) require asking the user.
5. **Never disable safeguards.** No `--no-verify`. Do not modify `.agents/`, `scripts/guards/`, CI or CODEOWNERS unless explicitly asked.
6. **New dependencies need justification.** State name, version, license and why it is needed. Prefer what is already in use.

## Workflow
1. **Understand**: read the relevant files and the matching skill in `.agents/skills/`.
2. **Plan**: for changes spanning more than one file, or any infrastructure change, state a short plan first.
3. **Implement** within the given scope. Do not expand it.
4. **Verify**: run `node scripts/verify.mjs`.
5. **Report**: what changed, verify result, remaining risks, follow-ups for a human.

## Available skills (`.agents/skills/`)
- `secure-change`: any code change, with a security checklist
- `iac-k8s-change`: Kubernetes manifests, Helm, IaC changes
- `incident-triage`: read-only incident investigation for Ops
- `dependency-upgrade`: upgrading or patching dependencies
