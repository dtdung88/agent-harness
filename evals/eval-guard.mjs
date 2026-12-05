#!/usr/bin/env node
// Policy regression eval: whenever rules in harness.json change, these cases must still hold.
import { loadHarness, compileRules, readJson } from '../scripts/lib/harness.mjs';
import { evaluate } from '../scripts/guards/guard.mjs';

const rules = compileRules(loadHarness());
const cases = readJson('evals/guard-cases.json');
let fail = 0;
for (const c of cases) {
  const got = evaluate(c.cmd, rules).decision;
  if (got !== c.expect) { fail++; console.error(`✗ "${c.cmd}": expected ${c.expect}, got ${got}`); }
}
console.log(`guard eval: ${cases.length - fail}/${cases.length} correct`);
process.exit(fail ? 1 : 0);
