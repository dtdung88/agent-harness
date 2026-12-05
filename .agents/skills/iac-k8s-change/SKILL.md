---
name: iac-k8s-change
description: Use when changing Kubernetes manifests, Helm charts, Kustomize or IaC. The agent renders, lints, scans and diffs only; it never applies to a cluster.
---

# IaC / Kubernetes change

## Boundaries
- **Never** run `kubectl apply/delete/patch`, `helm install/upgrade` or `terraform apply` against shared environments. Changes are deployed through an MR and the pipeline (GitOps where available).
- Only use a local cluster (kind, k3d, minikube) or `--dry-run=server`, and only when the user allows it.

## Steps
1. Edit the manifests, values or IaC.
2. Render: `helm template <chart> -f <values>` or `kustomize build <dir>`.
3. Check:
   - Schema: `kubeconform -strict -summary <rendered>`
   - Best practices: `kube-linter lint <dir>` (if available)
   - Security: `trivy config <dir>` or `checkov -d <dir>`
4. Workload security review:
   - [ ] `securityContext`: `runAsNonRoot: true`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`
   - [ ] `resources.requests/limits` are set
   - [ ] Images use a fixed tag or digest (never `latest`) from an approved internal registry
   - [ ] No `hostNetwork`, `hostPath` or `privileged` without an approved reason
   - [ ] Secrets are referenced via `secretKeyRef` / External Secrets, never placed in values
   - [ ] A NetworkPolicy exists for new namespaces or workloads
   - [ ] Liveness and readiness probes are defined
5. Include the rendered manifest diff in the report for human review.
6. Run `node scripts/verify.mjs`.
