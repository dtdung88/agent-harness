## Stack: Kubernetes (on-prem)
- Manifests, Helm charts and Kustomize live in `deploy/`. Use the `iac-k8s-change` skill for every change there.
- Deploy **only via the pipeline/GitOps**. The agent may `get/describe/logs` on dev/staging contexts; any cluster-mutating command needs human approval; contexts containing `prod` are blocked entirely.
- Images must come from the internal registry with a fixed tag or digest.
- Air-gapped environments: never add public Helm repos or image registries.
