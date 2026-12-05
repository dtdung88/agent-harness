---
name: secure-change
description: Use for any code change (feature, bugfix, refactor). Includes a security checklist and a mandatory verification step.
---

# Secure change

## Steps
1. Scope the change: which files are affected, and does it touch auth, user input, DB queries, the file system, deserialization or network calls?
2. Write or update tests before changing logic (if the project has tests).
3. Implement the change.
4. Self-review against the checklist below.
5. Run `node scripts/verify.mjs` and fix until it passes.
6. Report using the template at the end of this file.

## Security checklist
- [ ] External input is validated, and output is encoded (XSS, injection)
- [ ] DB queries are parameterized or go through an ORM; no SQL string concatenation
- [ ] No hard-coded secrets, tokens or connection strings
- [ ] New endpoints enforce authorization server-side
- [ ] Errors do not leak stack traces or internal details to clients
- [ ] Logs contain no PII or secrets
- [ ] New dependencies are listed with version and justification

## Report template
```
Change: <summary>
Files: <list>
Verify: <PASS/FAIL + key output>
Security considerations: <...>
Human follow-up: <...>
```
