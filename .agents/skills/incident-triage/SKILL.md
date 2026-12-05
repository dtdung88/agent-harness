---
name: incident-triage
description: Use when investigating an incident, alert, or a slow/failing service. READ-ONLY. The agent gathers evidence and proposes actions; a human executes them.
---

# Incident triage (read-only)

## Boundaries
- Read-only commands only: `kubectl get/describe/logs/top/events`, dashboards, logs and traces via read-only MCP.
- **Never** restart, scale, delete or roll back. Propose the exact command for a human to run.
- Never copy secrets or PII from logs into the report; mask them when quoting.

## Steps
1. **Scope**: which service, since when, who is impacted, any recent deploy or config change?
2. **Collect**:
   - `kubectl get pods -n <ns> -o wide`, `kubectl describe pod <pod> -n <ns>`
   - `kubectl logs <pod> -n <ns> --since=30m [--previous]`
   - `kubectl get events -n <ns> --sort-by=.lastTimestamp`
   - `kubectl top pods -n <ns>`
   - Metrics and traces around the incident window (error rate, latency, saturation)
3. **Hypotheses**: list 1–3 likely causes, ranked by evidence.
4. **Recommendation**: remediation, risk level, rollback path.

## Report template
```
Summary: <1–2 sentences>
Timeline: <start – now>
Impact: <...>
Evidence: <commands + excerpts with secrets masked>
Likely causes: <ranked>
Recommendation (human executes): <command/action, risk, rollback>
```
