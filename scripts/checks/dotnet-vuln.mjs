#!/usr/bin/env node
// `dotnet list package --vulnerable` exits 0 even when vulnerabilities exist, so parse its output.
import { spawnSync } from 'node:child_process';
const r = spawnSync('dotnet', ['list', 'package', '--vulnerable', '--include-transitive'], { encoding: 'utf8', shell: true });
process.stdout.write(r.stdout || '');
process.stderr.write(r.stderr || '');
if (r.status !== 0) process.exit(r.status ?? 1);
if (/has the following vulnerable packages/i.test(r.stdout)) {
  console.error('✗ Vulnerable packages found. Use the dependency-upgrade skill to fix them.');
  process.exit(1);
}
