#!/usr/bin/env node
// ONE verification command for every agent, git hook and CI: runs the verify steps of the enabled stacks.
//   node scripts/verify.mjs            # a missing required tool => FAIL
//   node scripts/verify.mjs --local    # a missing tool => warning (personal machine without every tool)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, loadHarness, loadStack } from './lib/harness.mjs';

const LOCAL = process.argv.includes('--local');
const h = loadHarness();
const has = (bin) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' }).status === 0;

let failed = 0, skipped = 0, passed = 0;
for (const stack of h.stacks.map(loadStack)) {
  for (const step of stack.verify) {
    if (step.when && !fs.existsSync(path.join(ROOT, step.when))) continue;
    if (step.requires && !has(step.requires)) {
      const soft = step.optional || LOCAL;
      console.log(`${soft ? '⚠ skip   ' : '✗ MISSING'} ${step.name} — "${step.requires}" not found`);
      soft ? skipped++ : failed++;
      continue;
    }
    process.stdout.write(`▶ ${step.name}\n`);
    const r = spawnSync(step.run, { cwd: ROOT, shell: true, stdio: 'inherit' });
    if (r.status === 0) { passed++; console.log(`✓ ${step.name}`); }
    else if (step.optional) { skipped++; console.log(`⚠ ${step.name} failed (optional, exit ${r.status})`); }
    else { failed++; console.log(`✗ ${step.name} (exit ${r.status})`); }
  }
}
console.log(`\nverify: ${passed} passed, ${failed} failed, ${skipped} skipped — profile=${h.profileName}, stacks=${h.stacks.join(',')}`);
process.exit(failed ? 1 : 0);
