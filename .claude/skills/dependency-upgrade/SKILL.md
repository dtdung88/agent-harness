---
name: dependency-upgrade
description: Use when upgrading dependencies, patching CVEs or updating base images.
---

# Dependency upgrade

## Steps
1. List vulnerable or outdated packages for the stack:
   - .NET: `dotnet list package --vulnerable --include-transitive`, `dotnet list package --outdated`
   - Node: `npm audit --omit=dev`, `npm outdated`
   - Images and filesystem: `trivy fs .`, `trivy image <image>`
2. Prioritize: Critical/High with an available fix first, then the rest.
3. Upgrade in **small groups**, preferring patch/minor versions. Major upgrades must list breaking changes.
4. Only use internal or approved package sources (NuGet feed, npm registry mirror).
5. Run `node scripts/verify.mjs`.
6. Report as a table: package | old → new | CVEs fixed | breaking changes | test result.
