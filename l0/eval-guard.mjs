#!/usr/bin/env node
// L0 guard regression eval. Creates a throwaway git repo per branch to test branch-aware rules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPolicy, evaluate, evaluateFileWrite, GIT_ENV } from './guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const policy = loadPolicy(path.join(HERE, 'policy.json'));
const cases = JSON.parse(fs.readFileSync(path.join(HERE, 'eval-cases.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'l0-eval-'));
const repos = new Map();

function repoOn(branch) {
  if (!repos.has(branch)) {
    const dir = path.join(tmp, branch.replace(/\W/g, '_'));
    fs.mkdirSync(dir);
    const g = (...a) => spawnSync('git', ['-C', dir, ...a], { stdio: 'ignore', env: GIT_ENV });
    g('init', '-q', '-b', branch);
    g('config', 'user.email', 'me@example.invalid');
    repos.set(branch, dir);
  }
  return repos.get(branch);
}

// Force-push ownership scenarios (AGT-008): local branch feature/x plus a fake refs/remotes/origin/feature/x.
//   remote-own              remote has my commit that local no longer has (e.g. after a rebase)
//   remote-foreign          remote has another author's commit that local does not have
//   remote-foreign-included another author's commit exists on the remote and is still in local history
function scenarioRepo(kind) {
  const key = `scenario:${kind}`;
  if (repos.has(key)) return repos.get(key);
  const dir = path.join(tmp, key.replace(/\W/g, '_'));
  fs.mkdirSync(dir);
  const g = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: GIT_ENV });
  const commit = (email, msg) => g('-c', `user.email=${email}`, '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', msg);
  g('init', '-q', '-b', 'feature/x');
  g('config', 'user.email', 'me@example.invalid');
  commit('me@example.invalid', 'base');
  commit(kind === 'remote-own' ? 'me@example.invalid' : 'other@example.invalid', 'remote work');
  const sha = g('rev-parse', 'HEAD').stdout.trim();
  if (kind !== 'remote-foreign-included') g('reset', '-q', '--hard', 'HEAD~1');
  g('update-ref', 'refs/remotes/origin/feature/x', sha);
  repos.set(key, dir);
  return dir;
}

let fail = 0;
const tests = cases.filter((c) => !c.$section);
for (const c of tests) {
  // kubeContext: fixed per case (null when absent) so the eval never depends on this machine's kubeconfig.
  const cwd = c.scenario ? scenarioRepo(c.scenario) : c.branch ? repoOn(c.branch) : undefined;
  const opts = { cwd, kubeContext: c.kubeContext ?? null };
  const result = c.file
    ? evaluateFileWrite(path.join(os.homedir(), c.file), policy)
    : evaluate(c.cmd.replace(/{repo:([^}]+)}/g, (_, b) => `"${repoOn(b)}"`), policy, opts);
  const got = c.rule ? `${result.decision} (${result.rule?.id})` : result.decision; // "rule" is optional in a case
  const expect = c.rule ? `${c.expect} (${c.rule})` : c.expect;
  if (got !== expect) { fail++; console.error(`✗ ${c.cmd ?? 'write ' + c.file}${c.branch ? ` [on ${c.branch}]` : ''}${c.kubeContext ? ` [ctx ${c.kubeContext}]` : ''}: expected ${expect}, got ${got}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`L0 guard eval: ${tests.length - fail}/${tests.length} correct`);
process.exit(fail ? 1 : 0);
