#!/usr/bin/env node
// Policy regression eval: whenever rules in harness.json change, these cases must still hold.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, loadHarness, compileRules, readJson } from '../scripts/lib/harness.mjs';
import { evaluate } from '../scripts/guards/guard.mjs';

const rules = compileRules(loadHarness());
const cases = readJson('evals/guard-cases.json');
let fail = 0;
for (const c of cases) {
  const got = evaluate(c.cmd, rules).decision;
  if (got !== c.expect) { fail++; console.error(`✗ "${c.cmd}": expected ${c.expect}, got ${got}`); }
}

// A guard that breaks must not let a call through in silence: it asks, or Claude Code blocks (onFailure).
let total = cases.length;
const check = (ok, label, detail = '') => { total++; if (!ok) { fail++; console.error(`✗ ${label}\n${detail}`); } };
const hook = (input, env = {}) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/guards/guard.mjs'), '--hook', 'claude'], { encoding: 'utf8', input, env: { ...process.env, ...env } });
const call = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
const asks = (r, label) => check(r.status === 0 && r.stdout.includes('"permissionDecision":"ask"') && r.stdout.includes('The guard failed'), label, `exit ${r.status} ${r.stdout}${r.stderr}`);
const free = hook(call('git status'));
check(free.status === 0 && free.stdout === '', 'a working guard lets a harmless command through', free.stdout + free.stderr);
asks(hook('not json'), 'malformed input asks');
asks(hook(''), 'empty input asks');
asks(hook(call(42)), 'a command that is not text asks');
asks(hook(call('git status'), { HARNESS_PROFILE: 'missing' }), 'a harness.json that cannot be used asks');
const registered = readJson('.claude/settings.json').hooks.PreToolUse.flatMap((e) => e.hooks);
check(registered.every((x) => x.onFailure === 'block'), 'the generated hook blocks when the guard cannot run', JSON.stringify(registered));

console.log(`guard eval: ${total - fail}/${total} correct`);
process.exit(fail ? 1 : 0);
