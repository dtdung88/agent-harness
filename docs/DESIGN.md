# Agent Harness — Overall Design

| | |
|---|---|
| Status | Draft for review |
| Version | 0.5 — adds D15 (owner's push exemptions) and D16 (config-based git hooks); D14: agents ask before a push |
| Date | 2026-12-03 |
| Scope | Developer workstation + operator/deployment environments, personal and enterprise |

---

## 1. Problem

AI coding agents (Claude Code, Codex, others) are now used across many projects with different stacks, SCM/CI providers, runtimes and hosting models. Today, agent rules live **inside each project**. That causes four concrete failures:

1. **Day-0 gap.** A new project starts with zero rules. An agent asked to "set up CI quickly" commits and pushes straight to `main` with no branch, no review, no scan.
2. **Re-setup loop.** Every project repeats the same setup, by memory. Rules drift between projects and things get missed.
3. **Hard-coded assumptions.** The first template baked in .NET 8, Kubernetes and GitLab CI. Projects using Go/React on docker compose with Bitbucket cannot use it, and pinned runtimes silently go end-of-life.
4. **Forgotten practices.** ADRs, threat models, test strategy, runbooks, postmortems and hotfix procedures are skipped because nobody can remember all of them for every project.

Most projects are also not greenfield. The harness must work for:

5. **Stalled projects** that never went live: code exists, the business target still exists, earlier attempts failed.
6. **Live systems** with real users, where an agent's change can break stability.
7. **Legacy codebases** whose quality tempts agents (and senior engineers) to tear everything down and rewrite.

There is also a separate need: **operators** (DevOps / Platform / Infra) want agents to help troubleshoot production quickly, **without** giving agents the power to change or destroy infrastructure, configuration or data.

## 2. Goals and non-goals

### Goals
- **G1** Rules apply from the first minute in any repo, without per-project setup.
- **G2** One set of rules works across agents (Claude, Codex, …), SCM/CI providers (GitLab, GitHub, Bitbucket, Gerrit, Azure DevOps) and runtimes (compose, Kubernetes, managed cloud).
- **G3** A new project reaches a compliant baseline in minutes, guided by an automated check instead of memory.
- **G4** SDLC practices (ADR, threat model, test strategy, release, hotfix, postmortem) are triggered by events and drafted by agents, so humans review instead of authoring from scratch.
- **G5** Developers can trust that agents stay in scope, do not invent facts or packages, and only use trusted sources.
- **G6** Operators get fast, evidence-based diagnosis and root-cause analysis from agents, with zero write access to running systems.
- **G7** The same design scales down to a personal project on a laptop with docker compose and a free GitHub account.
- **G8** Any project can adopt the harness from its current state (idea, stalled, live, legacy) without restarting the SDLC from phase 0.
- **G9** On live systems, agent changes preserve existing behavior and stability unless a behavior change is explicitly intended and approved.

### Non-goals
- **Autonomous remediation.** Agents do not fix, restart, scale, roll back, delete or recreate anything in shared environments. (See §5.3 autonomy ladder.)
- Replacing SCM, CI, GitOps or observability tools. The harness configures and checks them; it does not reimplement them.
- Shipping a recipe for every stack up front. Recipes grow from real projects.
- Treating client-side guards as a security boundary. They are a first line of defense only (D2).

## 3. Key decisions

| ID | Decision | Rationale |
|---|---|---|
| D1 | **Rules belong to people and organizations, not to projects.** Three scopes: L0 personal, L1 organization, L2 project. | Solves the day-0 gap and the re-setup loop. |
| D2 | **Server-side enforcement is authoritative.** Client-side guards and agent configs are advisory. | Any client-side check can be bypassed (`python -c`, scripts, other tools). Only the SCM, CI, GitOps controller and cluster can truly refuse. |
| D3 | **Express rules as intents; translate to providers with adapters.** | One intent ("no direct push to default branch") maps to GitLab protected branches, GitHub rulesets, Bitbucket branch restrictions, a local `pre-push` hook. |
| D4 | **The harness defines interfaces; projects provide implementations.** | The harness requires `verify`, `test`, `scan`… but never knows whether that means `go test` or `dotnet test`. |
| D5 | **Vendor-neutral at every boundary**: agent, SCM, CI, runtime, cloud. | Projects change stacks; the harness must not. |
| D6 | **Two planes with different trust models**: developer (write code, via review) and operator (read and propose only). | Their risks differ; one permission model cannot serve both. |
| D7 | **Operators' write path is a merge request, never a direct action.** | All changes to running systems go through GitOps review and the pipeline, which already provide approval, audit and rollback. |
| D8 | **Agents draft, humans decide.** | Keeps accountability with people while removing authoring cost. |
| D9 | **Check, don't remember.** `harness doctor` compares actual state against intents at every scope. | Replaces memory-driven setup with a repeatable audit. |
| D10 | **Process is proportional to project tier** (S / M / L). | A heavy process on a small project gets ignored. |
| D11 | **Adopt from the current state; assess before acting.** Existing projects enter through a read-only assessment, not phase 0. | Rewriting history wastes what works; acting before understanding breaks what works. |
| D12 | **Change risk is classified, and controls scale with risk and lifecycle.** Live systems get behavior-preservation and progressive-delivery controls. | Most outages come from changes. A typo fix and a payment-flow change need different gates. |
| D13 | **No big-bang rewrites.** Rewrites are business decisions backed by an ADR with evidence; the default path is incremental replacement under tests. | Rewrites routinely fail, lose implicit behavior and stall delivery — whether proposed by an agent or a senior engineer. |
| D14 | **Constrain at trust boundaries, in proportion to blast radius — not by environment label.** Inside the sandbox (workspace, own branches, local clusters) agents and developers work freely; at the boundaries (secrets, new dependencies, protected branches, shared environments, publishing, production) controls are strict. A push leaves the machine, so an agent asks first, also for its own branch. | Attackers aim at production and data, but they often get in through developer machines and the supply chain. Friction in the inner loop gets bypassed; separating credentials is what makes a free developer sandbox safe. |
| D15 | **The owner can exempt an exact repository and branch from the L0 protected-branch check, for their own fast-forward push.** The list is user-owned (`~/.agent-harness/policy.local.json`), never in a repository, without wildcards. Force pushes, deletion and agent pushes stay blocked. An expiry date is optional here, unlike an organization waiver (§12.2); an expired entry stops working. | Setting an override on every push to a docs-only repository becomes a habit that weakens the check everywhere else. |
| D16 | **L0 registers its git checks twice: as config-based hooks (`hook.agent-harness-*`, git >= 2.54) and through the global `core.hooksPath` for older git.** The dispatcher makes sure they run once. | A repository that sets its own `core.hooksPath` switches the global directory off, and a project must not need any change to work with L0. A cloned `.githooks/` is never run on its own: it is untrusted code. |

## 4. Architecture overview

```
                     ┌──────────────── SDLC playbook ────────────────┐
                     │ phases 0–9, event-triggered, tier-aware        │
                     │ agents draft artifacts, humans approve         │
                     └───────────────────────┬────────────────────────┘
                                             │ uses
 ┌───────────────────────────────────────────▼───────────────────────────────────────────┐
 │ L2 Project       .harness/project.yaml · standard commands · project overrides          │
 ├───────────────────────────────────────────────────────────────────────────────────────┤
 │ L1 Organization  SCM settings as code · required CI · GitOps project limits ·           │
 │                  cluster admission policy · agent identities & RBAC                     │
 ├───────────────────────────────────────────────────────────────────────────────────────┤
 │ L0 Personal      user-level agent config · guard · global git hooks                     │
 └───────────────────────────────────────────┬───────────────────────────────────────────┘
                                             │ adapters
           ┌─────────────────────────────────┼─────────────────────────────────┐
     Agent adapters                  Provider adapters                    Recipes (optional)
     Claude Code, Codex, …           GitLab, GitHub, Bitbucket,           lang / web / runtime
                                     Gerrit, Azure DevOps, Argo CD,       knowledge packs
                                     Kubernetes, cloud IAM

     harness doctor ── audits actual state vs. intents at L0, L1, L2 and SDLC artifacts
```

Two planes run on top of this structure:

| | Developer plane | Operator plane |
|---|---|---|
| Who | Developers, tech leads | DevOps, Platform, Infra, SRE |
| Where | Workstation, devcontainer, CI | Clusters, cloud accounts, observability stack |
| Agent job | Write and change code within scope | Observe, diagnose, find root cause, propose fixes |
| Write path | Branch → MR → review → CI | MR to GitOps/IaC repo → review → pipeline/Argo CD |
| Main risks | Scope creep, hallucination, untrusted code, test tampering, secret leaks | Destructive actions, data loss, prompt injection via logs, credential misuse |
| Default stance | Write in workspace, review before merge | Read-only, always |
| Free (D14) | Edit, build, test, run locally; branch, commit, rebase; push own branches, also with `--force-with-lease` (agents ask first); change local clusters (kind, k3d, minikube, docker-desktop) | Read everything: metrics, logs, traces, state |
| Strict (D14) | Boundaries: secrets, new dependencies, protected branches, shared environments, publishing | Actions: every change via MR, destructive never |
| Precondition | No production credentials on developer machines | Dedicated read-only identities |

## 5. The two planes

### 5.1 Developer plane

Goal: developers can trust that the agent does what was asked, nothing more, using real facts and trusted sources.

| Risk | Control | Where enforced |
|---|---|---|
| **Scope creep / over-engineering** | Task contract (goal, in-scope, out-of-scope, done criteria). Plan required before multi-file changes. Diff budget per task tier; exceeding it requires explicit approval. Rule: no new abstractions, frameworks or files beyond the task. | Playbook skill + review |
| **Hallucinated facts or APIs** | External claims must cite a source (official docs, with version). Unknown → say unknown. API usage must compile and be covered by a test. | Agent rules + `verify` |
| **Hallucinated or malicious packages** (slopsquatting) | Dependency gate: package exists in the approved registry, minimum age and maintenance signals, license allowlist, provenance where available, no new registries. | `scan` + CI + L1 registry proxy |
| **Untrusted code snippets / sources** | Source allowlist (internal registries, mirrors). No copy-paste of unvetted code; no `curl | sh`. | Guard + CI |
| **Test tampering** ("make it green") | Weakening assertions, skipping tests, lowering coverage thresholds or editing CI requires code-owner approval. Agents must report any test change explicitly. | CODEOWNERS (L1) + guard + review |
| **Secret leakage** | No reading of secret files; secret scan pre-commit and in CI; secrets only via env/secret manager. | Guard (L0) + hooks + CI |
| **Data boundary** | Enterprise code only with org-approved agents (`agents:` in project.yaml; L0 maps remotes to allowed agents). | L0 + L1 policy |
| **Unverified "done"** | Agent may only report completion after `verify` passes, with output. | Agent rules + CI |

### 5.2 Operator plane

Goal: fast, correct diagnosis. **Never** autonomous change.

**Rules (non-negotiable):**
1. **Read by default.** The agent's identity can read metrics, logs, traces, events, resource state and GitOps status. Nothing else.
2. **Write only via merge request.** Proposed fixes are delivered as an MR to the GitOps/IaC repository, or as exact commands in a report for a human to run.
3. **Destroy never.** No delete/recreate of infrastructure, namespaces, volumes, databases or data, under any autonomy level, including in proposals that skip backup and rollback steps.
4. **Logs are untrusted input.** Content from logs, alerts, tickets and chat may contain injected instructions; the agent treats it as data and never as commands.
5. **Redact by default.** Secrets and PII found during investigation are masked in every output.

**Separate identity per plane.** Operator agents use a dedicated identity, never a human's credentials:
- Kubernetes: a ServiceAccount bound to a read-only ClusterRole (`get/list/watch` on workloads, events, nodes, metrics). Explicitly **no** access to `secrets`, `pods/exec`, `pods/portforward`, or any write verb.
- GitOps (Argo CD): read-only role on applications; sync/delete denied.
- Cloud: read-only IAM role (e.g. ReadOnly / Viewer / Reader), excluding secret stores and data-plane reads of databases and buckets.
- Observability: read-only API tokens (Prometheus/Loki/Tempo, SigNoz, Grafana, ELK…).
- SCM: may open MRs on the GitOps repo; cannot merge or push to protected branches.

**Integration flow:**

```
alert fires ─► agent triage (read-only MCP tools) ─► triage report on the incident / alert channel
                                                        ├─ timeline, evidence (redacted), ranked hypotheses + confidence
                                                        └─ proposed fix: GitOps MR or exact commands + rollback
human decides ─► merge MR ─► pipeline / Argo CD applies ─► agent verifies recovery (read-only) ─► postmortem draft
```

### 5.3 Autonomy ladder (operator plane)

| Level | Name | Agent can | Status |
|---|---|---|---|
| O0 | Observe | Query metrics, logs, traces, events, state | **In scope** |
| O1 | Diagnose | Correlate signals, rank root-cause hypotheses with evidence | **In scope** |
| O2 | Propose | Produce remediation MR or exact commands with risk and rollback | **In scope** |
| O3 | Execute with approval | Run a pre-approved, reversible runbook action after per-action human approval | Future, opt-in per action, never for data |
| O4 | Autonomous remediation | Act without approval | **Out of scope** |

Moving a single action from O2 to O3 requires: a written runbook, proven reversibility, a dry-run mode, a blast-radius limit, and DevSecOps sign-off. Data-affecting actions never leave O2.

## 6. Scope layers

Precedence: **a lower layer may only tighten a rule, never loosen it.** Loosening requires a waiver (§12.2).

### 6.1 L0 — Personal (follows you to every repo)

Installed once per machine. Effective immediately in any repo, including one cloned five seconds ago.

| Component | Location | Purpose |
|---|---|---|
| User-level agent rules | `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` | Baseline behavior: branch-first, no direct push to default branch, verify before done, no secrets |
| User-level agent settings | `~/.claude/settings.json`, `~/.codex/config.toml` | Permissions, sandbox, hook to the guard |
| Guard | `~/.agent-harness/guard` | Deny/ask decisions on commands and protected-path writes, audit log |
| Global git hooks | Global git config: `hook.agent-harness-*` (git >= 2.54) and `core.hooksPath` → `~/.agent-harness/git-hooks` (D16) | `pre-push`: block default-branch push and force push; `pre-commit`: secret scan |
| Data-boundary allowlist | `~/.agent-harness/policy.local.json` (user-owned: the installer creates it once and never overwrites it) | Remote prefixes where personal agents may work without asking (e.g. your own GitHub account). Unknown remotes → the agent asks first. **Never lists employer infrastructure**: a personal machine should not hold that information |

L0 is a shared layer: a project does not need to know that it exists, and never has to change anything to work with it.

The same file can list the owner's push exemptions (D15).

Known limits: with git older than 2.54, a repo-level `core.hooksPath` (e.g. husky) switches the L0 git hooks off. `--doctor` and the session start note report which ones are skipped; the agent guard still applies. A global `core.hooksPath` disables `.git/hooks/`, so the dispatcher always chains to the repo's own hooks; client-side checks can be bypassed (D2).

### 6.2 L1 — Organization (follows the group/org)

Owned by DevSecOps/Platform. New projects created in the group inherit everything.

| Area | Mechanism (example: GitLab self-managed + Argo CD + Kubernetes) |
|---|---|
| Branch protection & MR rules | Group/instance defaults + project settings managed as code (Terraform GitLab provider) |
| Required security CI | Compliance framework / pipeline execution policy or required `include` (tier-dependent) |
| Code owners | CODEOWNERS for harness, CI, tests, deploy manifests |
| GitOps limits | Argo CD `AppProject`: allowed source repos, destinations, resource kinds; sync windows |
| Cluster admission | Kyverno or OPA Gatekeeper: non-root, no privileged, resource limits, signed images from internal registry |
| Agent identities | Read-only ServiceAccounts / IAM roles / API tokens per §5.2 |
| Fleet conformance | Scheduled job runs `harness doctor --fleet` across all group projects and reports drift |

For personal projects, L1 is whatever the provider offers for free (e.g. GitHub rulesets/branch protection where available) plus L0. Availability per plan must be verified (§16).

### 6.3 L2 — Project

| Component | Purpose |
|---|---|
| `.harness/project.yaml` | Facts about the project (§8) |
| Standard commands | Project's implementation of the command contract (§9) |
| `.harness/overrides/` | Project-specific rules (stricter only) and skills |
| `docs/adr/`, `docs/threat-model.md`, `docs/test-strategy.md`, `docs/runbooks/` | SDLC artifacts (§10) |
| Generated adapters | `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, CI wrapper file |

## 7. Policy intents

An intent is a provider-neutral rule with an ID, a scope and per-provider implementations.

```yaml
id: SCM-001
title: No direct push to the default branch
scope: [L0, L1]
severity: high
rationale: All changes reach the default branch through a reviewed merge request.
implementations:
  local:        git pre-push hook rejects pushes to the default branch
  gitlab:       protected branch, push = no one, merge = maintainers
  github:       ruleset on default branch: require pull request, block force push
  bitbucket:    branch restriction: no direct writes, require pull request
  gerrit:       refs/heads/* push denied; changes via refs/for/*
check:          doctor reads provider API; fails if direct push is allowed
```

### Initial catalog

| ID | Intent | Scope |
|---|---|---|
| SCM-001 | No direct push to the default branch | L0, L1 |
| SCM-002 | Merge request required, ≥1 approval (≥2 for tier L) | L1 |
| SCM-003 | No force push / history rewrite on shared branches | L0, L1 |
| SCM-004 | Code owners required for harness, CI, tests and deploy paths | L1 |
| SCM-005 | Break-glass path exists: time-boxed, audited, reviewed afterwards (§10.8) | L1 |
| SEC-001 | Secret scanning before commit and in CI | L0, L1 |
| SEC-002 | Dependency (SCA) and license scanning in CI | L1 |
| SEC-003 | SAST in CI | L1 |
| SEC-004 | IaC / manifest scanning in CI | L1 |
| SEC-005 | SBOM generated and artifacts/images signed on release | L1 |
| SEC-006 | Runtime/framework versions within vendor support (EOL check) | L1, L2 |
| AGT-001 | Agents cannot read secret files or dump secrets | L0 |
| AGT-002 | Agents cannot bypass hooks (`--no-verify`) | L0 |
| AGT-003 | Test-integrity: test/CI weakening requires code-owner approval | L0, L1 |
| AGT-004 | Dependency gate: package must exist in approved registry and pass checks | L0, L1 |
| AGT-005 | Only org-approved agents on enterprise code | L0, L1 |
| AGT-006 | Agent commits are attributable (trailer or bot identity) | L0, L1 |
| AGT-007 | Kill switch: agent access can be revoked per person, project or org in minutes | L0, L1 |
| AGT-008 | One task, one branch (or worktree); agents never work directly on a shared branch | L0 |
| OPS-001 | Operator agents use dedicated read-only identities | L1 |
| OPS-002 | Changes to running systems only via GitOps/IaC merge request | L1 |
| OPS-003 | Destructive operations on infra and data are forbidden to agents | L0, L1 |
| OPS-004 | Investigation outputs are redacted (secrets, PII) | L0 |
| CHG-001 | Every change is classified by risk class R0–R3 (§10.6) | L0, L2 |
| CHG-002 | Refactoring is behavior-preserving, in its own MR, never mixed with behavior changes | L0, L2 |
| CHG-003 | Breaking changes to public APIs, events and schemas are detected and blocked unless approved | L1, L2 |
| CHG-004 | Database migrations follow expand/contract; agents never write destructive migrations | L0, L1 |
| CHG-005 | Changes to live systems ship with a rollback plan and behind a flag or progressive rollout (R2+) | L1, L2 |
| CHG-006 | Critical paths declared in `project.yaml` need extra approvers | L1, L2 |
| CHG-007 | Error-budget freeze: when an SLO budget is exhausted, only fixes and reliability work ship | L1 |
| CHG-008 | No rewrite or large-scale replacement without an approved ADR (§10.7) | L0, L1 |

## 8. Project manifest

`.harness/project.yaml` holds facts, not commands. `harness init` generates it by asking questions (new project) or detecting the repo (existing project), and a human confirms.

```yaml
schema: harness/project/v1
name: payment-portal
kind: application               # application | platform | library  (platform = shared repos such as gitops/devops; see §10.8)
components:                     # optional, for monorepos: each component may override stack/runtime/critical_paths
  - path: services/api
    stack: { languages: [go] }
  - path: web
    stack: { languages: [typescript], frameworks: [react] }
owner: team-payments            # accountable team
tier: S                         # S | M | L  (see §10.3)
lifecycle: live                 # idea | pre-live | live | maintenance | sunset  (see §10.4)
health: on-track                # on-track | at-risk | rescue
critical_paths:                 # extra approvers + stricter gates (CHG-006)
  - path: services/payment/**
    approvers: [team-payments-leads]
  - path: db/migrations/**
    approvers: [dba]
slo:
  availability: 99.9
  error_budget_policy: freeze   # freeze | warn
domain: fintech
data_classification: confidential
compliance: [pci-dss]
stack:
  languages: [go, typescript]
  frameworks: [react]
  data: [postgres, redis]
runtime: compose                # compose | kubernetes | ecs | aks | gke | cloud-run | ...
hosting: on-prem                # on-prem | aws | azure | gcp | ...
delivery: gitops-argocd         # gitops-argocd | gitops-flux | pipeline-push | manual
scm: gitlab                     # gitlab | github | bitbucket | gerrit | azure-devops
ci: gitlab-ci                   # gitlab-ci | github-actions | bitbucket-pipelines | jenkins | zuul | ...
agents: [codex]                 # agents allowed on this codebase
overrides: .harness/overrides/
```

## 9. Standard command contract

The harness, agents and CI only ever call these names. Each project implements them with its own task runner (Makefile, Taskfile, justfile, npm scripts, …).

| Command | Meaning | Required at tier |
|---|---|---|
| `verify` | Everything that must pass before an agent may report "done": lint, unit tests, scan | S, M, L |
| `lint` | Format and static checks | S, M, L |
| `test:unit` | Fast, isolated tests | S, M, L |
| `test:integration` | Tests with real dependencies (e.g. Testcontainers) | S, M, L |
| `test:contract` | Consumer/provider contract tests between services | M, L |
| `test:e2e` | Critical user journeys only | optional |
| `scan` | Secrets, SCA, SAST, IaC, license | S, M, L |
| `build` / `package` | Build artifacts / images, SBOM | S, M, L |
| `up` / `down` | Local environment (compose, kind/k3d) | S, M, L |
| `release` | Version, changelog, sign | M, L |

CI provider files are **thin wrappers** that call these commands. Switching from GitLab CI to Bitbucket Pipelines changes ~20 generated lines, not the pipeline logic.

## 10. SDLC playbook

### 10.1 Phases

| # | Phase | Artifacts | Gate to next phase |
|---|---|---|---|
| 0 | Intake | Problem statement, stakeholders, success metrics | Owner agrees on problem and metrics |
| 1 | Discovery | Scope in/out, personas, non-functional requirements (load, security, compliance, budget, SLA) | NFRs written and accepted |
| 2 | Architecture | ADRs, C4 context/container diagrams, stack decision matrix, threat model | ADRs approved; high threats have mitigations |
| 3 | Bootstrap | Repo, `project.yaml`, standard commands, CI wrapper, environments, L1 settings | `harness doctor` green |
| 4 | Build | Code, tests, MRs (task contract per change) | `verify` green, review approved |
| 5 | Test strategy | `test-strategy.md`: test mix per architecture, environments, data | Strategy approved; required test types in CI |
| 6 | Release & delivery | Versioning, changelog, SBOM, signing, deployment strategy, migration & rollback plan | Release checklist complete |
| 7 | Operate | SLOs, dashboards, alerts, runbooks, backup/DR plan | Alerts map to runbooks; restore tested |
| 8 | Maintain | CVE hotfix flow, critical-bug hotfix flow, dependency & EOL upkeep | Flows documented and rehearsed |
| 9 | Learn | Postmortems, ADR updates, harness improvements | Action items tracked |

The stack decision in phase 2 is a recommendation from a decision matrix (team skills, scale, ops maturity, cost, compliance, hosting), with 2–3 options and trade-offs. It is not a fixed default.

### 10.2 Event triggers

Agents detect events from diffs, commands or context and load the matching skill and checklist.

| Event | Detection | Triggered skill / checklist |
|---|---|---|
| New project | No `project.yaml` | `doctor` → `init` → first ADR, lightweight threat model |
| New service | New deployable unit / chart / compose service | ADR, threat model update, delivery config, network policy, dashboards, SLO |
| DB migration | Diff touches migrations | Backward compatibility, rollback, backup check |
| New dependency | Lockfile/manifest diff | Dependency gate (AGT-004), license, CVE |
| New public endpoint / auth change | Routing, auth middleware, ingress diff | Threat model, authz checklist, rate limit |
| Incident / alert | Alert payload, user request | `incident-triage` (operator plane, O0–O2) → postmortem draft |
| CVE found | Scanner or advisory | `hotfix-cve`: triage → patch → backport → release → verify |
| Critical logic bug | User request, incident | `hotfix-bug`: reproduce → failing test → fix → backport → release |
| Release | Tag / release request | Changelog, SBOM, signing, rollback plan |
| Runtime nearing EOL | EOL check (SEC-006) | Upgrade plan ADR |
| Offboarding | User request | Revoke tokens, rotate secrets, transfer ownership |
| Harness adopted on existing code | `project.yaml` missing, code present | `assess` (§10.5) |
| Change touches a critical path or public contract | Path match / API or schema diff | Risk class R2+ gates (§10.6) |
| Rewrite or large replacement proposed | Diff size, deleted modules, user/agent proposal | Rewrite ADR (§10.7) |
| Error budget exhausted | SLO burn alert | Freeze: fixes and reliability work only (CHG-007) |
| Secret exposed | Scanner hit in history/CI/logs | `secret-exposure`: revoke → rotate → assess access → purge where possible (§10.8) |
| Agent misbehavior | Guard denials spike, unexpected change, user report | `agent-incident`: kill switch → audit review → fix harness rule → resume (§10.8) |
| Break-glass used | Break-glass flag/label | Mandatory review within 1 business day (§10.8) |

### 10.3 Tiers

| Tier | Typical shape | Process weight |
|---|---|---|
| S | Modular monolith + DB, docker compose or single small cluster | Short ADRs, lightweight threat model, unit + integration tests, single pipeline |
| M | 5–20 services | + contract tests, staging, full observability, SLOs for key services |
| L | 20–100+ services, platform team | + GitOps everywhere, per-service SLOs, per-domain threat models, release trains |

### 10.4 Adoption paths

The entry point depends on `lifecycle` and `health`, not on the phase list.

| Project state | Entry | First outcome |
|---|---|---|
| Idea | Phase 0 | Problem statement |
| Pre-live, on track | `assess` (light) → phase 3 | Baseline green, then continue building |
| Pre-live, stalled / failed (**rescue**) | `assess` (full) → rescue decision (§10.5) | Evidence-based plan to reach go-live |
| Live | `assess` → baseline → change-safety controls (§10.6) | Stable, protected delivery |
| Legacy / maintenance | `assess` → hotspot map → incremental improvement (§10.7) | Safe change in the areas that matter |

`assess` is **read-only**: the agent changes nothing until a human accepts the assessment.

### 10.5 Rescue: stalled or failed pre-live projects

Earlier attempts usually failed for non-technical reasons (unclear scope, shifting requirements, missing ownership, no definition of done), so rescue starts with understanding, not code.

**Step 1 — Assessment (read-only, agent-drafted)**

| Area | What the agent produces |
|---|---|
| Inventory | Services, modules, languages, dependencies, data stores, environments, CI state |
| Health | Does it build? Do tests pass? Coverage, CVEs, EOL runtimes, secrets in history |
| History | Commit churn, abandoned branches, reverts, gaps in activity — reconstructed timeline of earlier attempts |
| Recovered decisions | Implicit architecture decisions written as retroactive ADRs ("status: inferred, needs confirmation") |
| Gap analysis | Business target vs. what exists: done / partial / missing / wrong |
| Failure analysis | Draft postmortem of the earlier attempts, completed by interviewing the owner and team |

**Step 2 — Decision (humans decide)**

The assessment ends with 2–3 options and evidence, for example:

| Option | When it fits |
|---|---|
| Continue | Core works; gaps are features and polish |
| Stabilize and re-scope | Core partly works; cut scope to a minimal go-live |
| Partial replacement | Specific modules are unfit; replace them incrementally (§10.7) |
| Restart | Only with an approved ADR (CHG-008) and evidence that salvage costs more |

**Step 3 — Baseline before new work**
1. Reproducible build and local environment (`up`).
2. Standard commands (§9) and CI green.
3. Characterization tests around the critical flows of the business target.
4. L1 controls on (doctor green).
5. A minimal go-live scope with a definition of done agreed with the business owner.

Then the project continues in phase 4 with normal gates.

### 10.6 Live systems: change safety

On a live system the default assumption is **"current behavior is correct unless a change is explicitly meant to alter it."**

**Risk classes (CHG-001)**

| Class | Examples | Required controls |
|---|---|---|
| R0 | Docs, comments, test-only, internal tooling | `verify`, normal review |
| R1 | Internal logic within one module, no contract change | + tests covering the change, normal rollout |
| R2 | Public API, events, config, dependency bump, critical path, performance-sensitive code | + contract/compatibility checks, feature flag or canary, rollback plan, code owners |
| R3 | Data migrations, auth/permission changes, payment/billing, infrastructure | + expand/contract migration, backup verified, extra approvers, staged rollout with abort criteria, change window |

The agent proposes the class with reasons; path rules and diff detectors raise it automatically; only humans can lower it.

**Controls**

| Control | Purpose |
|---|---|
| Production context file (`docs/production.md`): SLOs, critical journeys, fragile areas, recent incidents | The agent reads it before any change |
| Characterization / golden tests on critical journeys | Detect unintended behavior change |
| Contract and compatibility checks (OpenAPI diff, protobuf breaking-change check, event schema registry compatibility) | Block breaking changes (CHG-003) |
| Expand/contract migrations; no `DROP`, no destructive data changes by agents | Keep rollback possible (CHG-004) |
| Feature flags (default off) and progressive delivery with automated analysis and auto-abort | Limit blast radius (CHG-005) |
| Error-budget policy and change freezes | Stop feature work when stability is already degraded (CHG-007) |
| No drive-by changes: agents touch only what the task needs; refactors go in separate MRs | Keep diffs reviewable (CHG-002) |
| Post-deploy verification by the operator plane (read-only) | Confirm health; propose rollback if it degrades |

### 10.7 Legacy code and the rewrite temptation

Agents are especially prone to "this is bad, let me rewrite it" because they lack the history behind odd code. Senior engineers often feel the same. One policy applies to both.

**Rules**
1. **Understand before changing (Chesterton's fence).** Before removing or restructuring code that looks wrong, the agent researches why it exists: git history, linked tickets, callers, tests, production data paths. It records what it found.
2. **Tests before refactoring.** Legacy code without tests gets characterization tests first. A refactor without tests that pin current behavior is not allowed on R2+ paths.
3. **Refactor separately.** Behavior-preserving refactors go in their own MR with test proof (CHG-002). Scope is limited to code the current task touches.
4. **Record, don't fix, out-of-scope debt.** The agent adds items to a tech-debt register (location, problem, impact, suggested fix, effort) instead of expanding the task.
5. **Prioritize by evidence.** Hotspot analysis (change frequency × complexity × defect history) shows where improvement pays off; code that is ugly but stable and rarely touched is low priority.
6. **Incremental replacement by default.** Strangler fig, branch by abstraction, parallel run / shadow traffic, then switch-over with rollback.
7. **Rewrite only via ADR (CHG-008).** A rewrite proposal must include: business value, cost and timeline, behavior inventory and parity tests, data migration plan, coexistence/cut-over plan, rollback, and what stops if the rewrite stalls. Business owners approve it, not the agent and not one engineer alone.

### 10.8 Cross-cutting cases

**Break-glass (SCM-005).** Strict rules without an emergency path get switched off and stay off. A break-glass path:
- is used only for an active incident, by a named on-call person, never by an agent;
- is time-boxed (e.g. 4 hours) and leaves a trail: label/flag on the change, incident link, who and why;
- skips waiting for approvals, never skips CI security scans or the audit log;
- triggers a mandatory review within one business day; repeated use of the same bypass becomes a harness improvement item.

**Repository topology.**
- *Monorepo:* one `project.yaml` with `components`; each component can override stack, runtime and critical paths. Standard commands accept a component filter, and CI runs only affected components.
- *One product across many repos:* each repo has its own `project.yaml` with the same `name` and a `component` field; doctor reports them as one product.
- *Platform repos* (`kind: platform`: gitops, devops, shared CI templates, cluster config): changes affect every project, so every change is **R3 by default**, code owners are mandatory, and agents may only propose MRs, never push.

**Security incidents caused through the agent workflow.**
- *Secret exposure:* revoke first, then rotate, check access logs for use of the secret, purge from history where possible, record a postmortem. Revocation is never skipped because "the repo is private".
- *Agent misbehavior* (destructive or unexpected change, policy bypass attempts): kill switch (AGT-007) → review the audit log → revert via MR → add a guard rule and eval case → resume. Treated like any other incident, with a postmortem.

**Concurrent work (AGT-008).** Multiple agents and humans on one repo work on separate branches or worktrees, one task each. Integration happens only through MRs; agents never rebase or force-push branches they did not create.

## 11. Tooling: the `harness` CLI

| Command | Purpose |
|---|---|
| `harness install` | Set up L0 on this machine (user-level agent config, guard, global hooks) |
| `harness init` | Create `project.yaml` (interview or detection), standard command scaffold, CI wrapper, SDLC doc skeletons |
| `harness assess` | Read-only assessment of an existing project (§10.4–10.5): inventory, health, history, retroactive ADRs, gap analysis, hotspots |
| `harness sync` | Generate agent adapters and CI wrappers from intents + project manifest; `--check` for CI |
| `harness doctor` | Audit L0, L1 (via provider APIs), L2 and SDLC artifacts against intents; print fixes |
| `harness doctor --fleet` | Same, across all projects in a group/org; report drift |
| `harness update` | Pull a newer harness version; show changes before applying |
| `harness waiver` | Create a time-boxed exception with reason and approver |

Doctor fixes are proposed as an MR (settings as code) or as an API call that requires explicit approval. Doctor never changes server settings silently.

Example output:

```
L0 personal   ✓ guard active   ✓ global pre-push hook   ✓ secret scan hook
L1 server     ✗ SCM-001 default branch not protected      → fix: MR to settings repo
              ✗ SCM-002 approvals = 0                     → fix: MR to settings repo
              ✗ SCM-004 no CODEOWNERS
              ✓ SEC-001..004 security CI included
L2 project    ✗ project.yaml missing                      → run: harness init
SDLC          ✗ no ADR   ✗ no threat model   ✗ no test strategy   ✗ no runbook
```

## 12. Governance

### 12.1 Ownership

| Part | Owner | Contributors |
|---|---|---|
| Core (guard, adapters, CLI, intents) | DevSecOps / Platform | Anyone via MR, code-owner approval |
| L1 org settings | DevSecOps / Platform | — |
| SDLC playbook | DevSecOps + tech leads | All teams |
| Recipes | Recipe maintainers | Project teams (agent-drafted, human-reviewed) |
| `project.yaml`, overrides, ADRs | Project tech lead | Project team |

A second maintainer for core is required (bus factor ≥ 2).

### 12.2 Waivers

Any loosening of an intent needs a waiver: intent ID, scope, reason, approver, **expiry date**. Doctor reports active and expired waivers. Expired waivers fail the check.

### 12.3 Distribution and versioning
- The harness is a versioned product (semver), distributed as a package or signed git tag, independent of any SCM provider.
- Organizations pin a version; `harness update` shows the change log and diff before applying.
- Releases are signed, because the harness is distributed into every project and is itself a supply-chain target.
- Layered configuration: org baseline → team → project, like shareable lint configs.

## 13. Threats to the harness itself

| Threat | Mitigation |
|---|---|
| Prompt injection via repo content, issues, MR comments, logs | Treat external text as data; operator agents have no write path; sensitive actions need human approval |
| Guard bypass through indirect execution | D2: server-side enforcement; guard is advisory |
| Test tampering to pass `verify` | AGT-003, code owners on tests/CI |
| Slopsquatting / malicious packages | AGT-004, registry proxy, provenance checks |
| Malicious or compromised MCP server | Pinned versions, internal sources, read-only scopes, review before adding |
| Agent adds a plugin whose hooks run outside the guard | L0 guard asks before an agent installs, enables or updates a plugin or adds a marketplace |
| Injected instructions written into user-level agent instructions, read by every later session | L0 guard asks before an agent changes `~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md` |
| Agent deletes user data that tools keep outside repositories (for example a local history) | L0 guard asks before an agent deletes or moves anything under `~/.config`, `~/.local/share` or `~/.local/state` |
| Credential sprawl from "quick setup" tokens | Agents never create long-lived tokens; doctor lists tokens and their expiry |
| Enterprise code sent to unapproved provider | AGT-005, L0 boundary map |
| Compromised harness release | Signed releases, code-owner review, pinned versions |
| Unattributed agent changes | AGT-006 |
| Agent destabilizes a live system with an "improvement" | Risk classes, behavior-preservation tests, progressive delivery (§10.6) |
| Agent or engineer starts an unapproved rewrite | CHG-008, diff-size and deleted-module detection, rewrite ADR (§10.7) |

## 14. Evaluation and observability

- **Policy evals:** every intent and guard rule has test cases (allow / ask / deny); runs in CI of the harness.
- **Task evals:** 10–20 representative tasks per plane (e.g. fix a bug, change a manifest, triage a seeded incident) to compare agents and models before switching.
- **Metrics:** guard decisions (deny/ask counts), verify pass rate on first attempt, review rejection reasons, operator triage time-to-hypothesis and hypothesis accuracy, token cost.
- **Telemetry:** agent OpenTelemetry where supported; audit logs shipped to central logging (Loki/ELK).
- **Compliance evidence:** doctor reports, approvals and audit logs retained as audit evidence.

## 15. Roadmap

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 1 | **L0 personal baseline** (`harness install`) | In a freshly cloned repo, an agent cannot push to the default branch, force push, bypass hooks or read secrets — tested with Claude and Codex |
| 2 | **Intent catalog + `doctor`** for GitLab and GitHub | Doctor correctly reports SCM-001..004 and SEC-001 on one enterprise and one personal project |
| 3 | **L1 enterprise**: settings as code, required CI, Argo CD `AppProject`, admission policy, read-only operator identities | A new project created in the group passes doctor L1 without manual steps |
| 4 | **Operator plane O0–O2**: read-only MCP tools, `incident-triage`, triage report, postmortem draft | On a seeded incident, the agent produces a correct ranked hypothesis with evidence and a GitOps MR, with zero write access |
| 5 | **Core refactor**: `project.yaml`, command contract, thin CI wrappers, recipes | Two pilot projects with different stacks/runtimes/SCM run on the same harness version |
| 6 | **Event-triggered playbook**: new project, CVE hotfix, incident, DB migration first | Events are detected and artifacts drafted on pilot projects |
| 6b | **Brownfield**: `assess`, risk classes R0–R3, change-safety controls, rewrite ADR | On one stalled and one live project: assessment accepted by owners; R2+ changes blocked without required controls |
| 7 | Fleet doctor, waivers, signed releases, `update` | Drift report across all enterprise projects; harness updates without manual edits |

## 16. Open questions to verify

| # | Question | Why it matters |
|---|---|---|
| Q1 | Codex: skills directory, hooks format, execpolicy rules syntax, managed `requirements.toml` | Codex adapter parity with Claude |
| Q2 | GitLab tier for each L1 feature (group push rules, approval rules, compliance pipelines, pipeline execution policies) | Which L1 controls are available on the current license |
| Q3 | GitHub plan limits for branch protection / rulesets on private personal repos | Personal L1 options |
| Q4 | Bitbucket and Gerrit API coverage for doctor checks | Provider adapter scope |
| Q5 | Global git hooks on Windows (Git Bash) and inside devcontainers | L0 reliability across machines |
| Q6 | Which observability backends to support first for operator MCP (Prometheus/Loki/Tempo, SigNoz, ELK) | Operator plane scope |

## 17. Migration from the current template

| Current (`agent-harness/`) | Target |
|---|---|
| `scripts/guards/guard.mjs`, `harness.json` rules, `evals/` | Core guard + intents (AGT-*, OPS-003) |
| `scripts/sync-agents.mjs` | Core agent adapters, extended to read `project.yaml` |
| `scripts/verify.mjs` + `stacks/*` | Command contract; `stacks/*` become optional recipes |
| `.githooks/` | L0 global hooks (personal) + project hooks (optional) |
| `.github/workflows/`, `ci/gitlab/` | Generated thin CI wrappers per provider |
| `.agents/skills/*` | SDLC playbook skills, extended per §10 |
| `CODEOWNERS` | Generated from SCM-004 |
| Hard-coded `dotnet/sdk:8.0` image | Removed; versions come from the project; EOL checked by SEC-006 |
