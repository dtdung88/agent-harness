#!/usr/bin/env node
// L0 git hook regression eval: real commits and pushes against a throwaway --home. No network: a fake ssh command serves
// local bare repositories, so that the hooks see normal remote URLs. A fake gitleaks counts how often the checks run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GIT_ENV } from './guard.mjs';

const INSTALLER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'install.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'l0-hooks-eval-')));
const home = path.join(tmp, 'home'), bin = path.join(tmp, 'bin'), server = path.join(tmp, 'server'), log = path.join(tmp, 'log');
const L0 = path.join(home, '.agent-harness');
const DISPATCH = path.join(L0, 'git-hooks/_dispatch.sh');

let total = 0, fail = 0;
const check = (ok, label, detail = '') => { total++; if (!ok) { fail++; console.error(`✗ ${label}${detail ? `\n${detail}` : ''}`); } };

const script = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 }); };
script(path.join(bin, 'gitleaks'), `case "$*" in *--help*) exit 0 ;; esac\necho scan >> "${log}"\n! git diff --cached | grep -q FAKE-SECRET`);
script(path.join(bin, 'fake-ssh'), `for last; do :; done\neval "set -- $last"\nexec git "\${1#git-}" "${server}/$2"`);
fs.mkdirSync(home);

const env = {
  ...Object.fromEntries(Object.entries(GIT_ENV).filter(([k]) => !k.startsWith('HARNESS_'))),
  HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_SSH_COMMAND: path.join(bin, 'fake-ssh'), GIT_SSH_VARIANT: 'simple', PATH: `${bin}${path.delimiter}${process.env.PATH}`,
};
const run = (cmd, args, opts = {}) => { const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts, env: { ...env, ...opts.env } }); return { ok: r.status === 0, out: (r.stdout ?? '') + (r.stderr ?? '') }; };
const git = (dir, ...a) => run('git', ['-C', dir, ...a]);
const must = (r, what) => { if (!r.ok) throw new Error(`${what}: ${r.out}`); return r; };
const install = (...a) => run(process.execPath, [INSTALLER, '--home', home, ...a], { cwd: tmp });
const logged = (word) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith(word)).length : 0);
const count = (text, re) => (text.match(re) ?? []).length;

must(install('--apply'), 'install');
must(git(tmp, 'config', '--global', 'user.name', 't'), 'config');
must(git(tmp, 'config', '--global', 'user.email', 'me@example.invalid'), 'config');
const [major, minor] = git(tmp, '--version').out.match(/(\d+)\.(\d+)/).slice(1).map(Number);
const CONFIG_HOOKS = major > 2 || (major === 2 && minor >= 54);

// A repository with one commit on main that is already on its remote, made without any hook.
const NO_HOOKS = ['-c', `core.hooksPath=${path.join(tmp, 'none')}`, ...['pre-commit', 'commit-msg', 'pre-push'].flatMap((e) => ['-c', `hook.agent-harness-${e}.enabled=false`])];
function newRepo(name) {
  const dir = path.join(tmp, 'work', name), bare = path.join(server, 'example-user', `${name}.git`);
  for (const d of [dir, bare]) fs.mkdirSync(d, { recursive: true });
  must(git(bare, 'init', '-q', '--bare', '-b', 'main'), 'init');
  must(git(dir, 'init', '-q', '-b', 'main'), 'init');
  must(git(dir, 'remote', 'add', 'origin', `git@github.com:example-user/${name}.git`), 'remote');
  must(git(dir, ...NO_HOOKS, 'commit', '-q', '--allow-empty', '-m', 'base'), 'base commit');
  must(git(dir, ...NO_HOOKS, 'push', '-q', '-u', 'origin', 'main'), 'base push');
  fs.rmSync(log, { force: true });
  return dir;
}
const commit = (dir, text, msg = 'change', ...opts) => { fs.writeFileSync(path.join(dir, 'f.txt'), text); must(git(dir, 'add', '-A'), 'add'); return git(dir, ...opts, 'commit', '-q', '-m', msg); };

// ---------------------------------------------------------------- where the hooks of a repository live (D16)
const EVENTS = ['pre-commit', 'commit-msg', 'pre-push'];
const OWN = (dir) => { for (const e of EVENTS) script(path.join(dir, e), `echo "repo-${e}" >> "${log}"${e === 'pre-push' ? `\nsed "s/^/stdin /" >> "${log}"` : ''}`); };
const layouts = {
  'no repository hooks': { l0: true, own: 0, setup() {} },
  '.git/hooks': { l0: true, own: 1, setup: (d) => OWN(path.join(d, '.git/hooks')) },
  'own core.hooksPath': { l0: CONFIG_HOOKS, own: 1, setup: (d) => { OWN(path.join(d, '.githooks')); git(d, 'config', 'core.hooksPath', '.githooks'); } },
  'own core.hooksPath that delegates to L0': { l0: true, own: 0, setup: (d) => { for (const e of EVENTS) script(path.join(d, '.githooks', e), `exec "$HOME/.agent-harness/git-hooks/_dispatch.sh" ${e} "$@"`); git(d, 'config', 'core.hooksPath', '.githooks'); } },
  'cloned .githooks that nobody enabled': { l0: true, own: 0, setup: (d) => OWN(path.join(d, '.githooks')) },
  'L0 config hook disabled in the repository': { l0: true, own: 0, setup: (d) => { for (const e of EVENTS) git(d, 'config', `hook.agent-harness-${e}.enabled`, 'false'); } },
};
Object.entries(layouts).forEach(([name, { l0, own, setup }], i) => {
  const dir = newRepo(`layout-${i}`), times = l0 ? 1 : 0;
  setup(dir);
  const c = commit(dir, 'x', 'change\n\nCo-authored-by: Claude <x@example.invalid>');
  check(c.ok && logged('scan') === times, `${name}: secret scan runs ${times}×`, `${c.out} scans: ${logged('scan')}`);
  check(git(dir, 'log', '-1', '--format=%B').out.includes('Co-authored-by') !== l0, `${name}: AI attribution ${l0 ? 'removed' : 'kept'}`);
  check(logged('repo-pre-commit') === own && logged('repo-commit-msg') === own, `${name}: repository commit hooks run ${own}×`);
  const p = git(dir, 'push', 'origin', 'main');
  check(p.ok !== l0 && count(p.out, /direct push to protected/g) === times, `${name}: push to main ${l0 ? 'blocked once' : 'not checked'}`, p.out);
  fs.rmSync(log, { force: true });
  const f = git(dir, 'push', 'origin', 'main:feature/x', 'main:feature/y');
  check(f.ok && logged('repo-pre-push') === own && logged('stdin') === own * 2, `${name}: push to feature branches passes; repository pre-push runs ${own}× with all refs`, f.out);
  if (l0) check(!commit(dir, 'FAKE-SECRET').ok, `${name}: a secret blocks the commit`);
});

// ---------------------------------------------------------------- exemptions for the owner's push (D15)
const URL = (name) => `github.com/example-user/${name}`;
const exempt = (...list) => fs.writeFileSync(path.join(L0, 'policy.local.json'), JSON.stringify({ allowed_remote_prefixes: [], protected_push_exemptions: list }));
const entry = (name, extra) => ({ remote: URL(name), branches: ['main'], reason: 'docs only', ...extra });
{
  const dir = newRepo('example-docs');
  const push = (env2, ...a) => run('git', ['-C', dir, 'push', ...a], { env: env2 });
  commit(dir, '1');
  exempt(entry('example-docs-2'), entry('example'));
  check(!push({}, 'origin', 'main').ok, 'a similar remote name does not exempt');
  exempt(entry('example-docs', { branches: ['develop'] }));
  check(!push({}, 'origin', 'main').ok, 'an unlisted branch is blocked');
  exempt(entry('example-docs', { expires: '2020-01-31' }));
  const old = push({}, 'origin', 'main');
  check(!old.ok && old.out.includes('expired on 2020-01-31'), 'an expired entry is blocked, with the reason', old.out);
  exempt(entry('example-docs', { expires: '2999-12-31' }));
  const ff = push({}, 'origin', 'main');
  check(ff.ok, 'fast-forward push to an exempt branch passes', ff.out);
  check(!push({}, 'origin', 'main:develop').ok, 'another protected branch of the exempt repository stays blocked');
  must(git(dir, 'push', 'origin', 'main:feature/z'), 'feature push');
  exempt(entry('example-docs', { branches: ['main', 'develop'] }));
  check(push({}, 'origin', 'main:develop').ok, 'a new exempt branch can be created, also without "expires"');
  check(!push({}, 'origin', '--delete', 'develop').ok, 'deleting an exempt branch is blocked');
  commit(dir, '2', 'rewritten', ...NO_HOOKS);
  must(git(dir, 'push', 'origin', 'main'), 'second push');
  must(git(dir, ...NO_HOOKS, 'commit', '-q', '--amend', '-m', 'amended'), 'amend');
  for (const a of [['--force', 'origin', 'main'], ['--force-with-lease', 'origin', 'main'], ['origin', '+main']]) {
    const r = push({}, ...a);
    check(!r.ok && r.out.includes('non-fast-forward'), `push ${a.join(' ')} to an exempt branch is blocked`, r.out);
  }
  check(!push({ HARNESS_ALLOW_FORCE_PUSH: '1' }, '--force', 'origin', 'main').ok, 'the force override alone does not rewrite an exempt branch');
  check(push({ HARNESS_ALLOW_PROTECTED_PUSH: '1', HARNESS_ALLOW_FORCE_PUSH: '1' }, '--force', 'origin', 'main').ok, 'both human overrides still work');

  // The agent guard does not know exemptions: an agent push stays denied, an agent commit asks.
  const agent = (cmd) => spawnSync(process.execPath, [path.join(L0, 'guard.mjs'), '--cmd', cmd, '--cwd', dir], { env }).status;
  check(agent('git push origin main') === 2 && agent('git push') === 2 && agent('git push origin HEAD') === 2, 'agent push to an exempt branch is denied');
  check(agent('git commit -m x') === 3, 'agent commit on an exempt branch asks');
  const session = () => run(process.execPath, [path.join(L0, 'guard.mjs'), '--session-start', 'claude'], { input: JSON.stringify({ cwd: dir }) }).out;
  check(session().includes('leave the push to the user'), 'the session start note explains the exemption');
  check(install('--doctor').out.includes(`✓ direct push allowed for you (fast-forward only): ${URL('example-docs')}`), 'doctor lists the exemption');
  exempt(entry('example-docs', { expires: '2020-01-31' }));
  check(!session().includes('leave the push to the user'), 'no note for an expired exemption');
  check(install('--doctor').out.includes('⚠ direct push exemption expired on 2020-01-31'), 'doctor reports the expired exemption');

  // Invalid entries never loosen anything and are reported.
  commit(dir, '3', 'next', ...NO_HOOKS);
  for (const [label, e] of Object.entries({
    'a wildcard remote': entry('*'), 'an account prefix': { ...entry(''), remote: 'github.com/example-user/' }, 'a wildcard branch': entry('example-docs', { branches: ['*'] }),
    'no branches': entry('example-docs', { branches: [] }), 'no reason': entry('example-docs', { reason: '' }), 'a bad date': entry('example-docs', { expires: 'soon' }),
    'a misspelled key': entry('example-docs', { expire: '2020-01-31' }), 'not an object': URL('example-docs'),
  })) {
    exempt(e);
    check(!push({}, 'origin', 'main').ok && /✗ .*protected_push_exemptions\[0\] is ignored/.test(install('--doctor').out), `${label} is ignored and reported`);
  }
  for (const remote of ['https://github.com/example-user/example-docs.git', 'git@github.com:Example-User/example-docs', 'ssh://git@github.com:22/example-user/example-docs.git']) {
    exempt({ ...entry(''), remote });
    const r = run(DISPATCH, ['--checks-only', 'pre-push', 'origin', 'https://github.com/example-user/example-docs'], { cwd: dir, input: `refs/heads/main ${git(dir, 'rev-parse', 'main').out.trim()} refs/heads/main ${'0'.repeat(40)}\n` });
    check(r.ok, `the remote may be written as ${remote}`, r.out);
  }
}

// ---------------------------------------------------------------- a removed harness must not block git
{
  const dir = newRepo('without-harness');
  fs.renameSync(L0, `${L0}.away`);
  const c = commit(dir, 'x');
  check(c.ok, 'commits work when the harness directory is missing', c.out);
  fs.renameSync(`${L0}.away`, L0);
  const doc = install('--doctor').out;
  check(doc.includes('✓ L0 config hooks registered'), 'doctor checks the config hooks', doc);
  must(install('--uninstall', '--apply'), 'uninstall');
  check(!/hook\.|hookspath/i.test(git(tmp, 'config', '--global', '--list').out), 'uninstall removes the hook configuration');
  check(commit(dir, 'y').ok, 'commits work after uninstall');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`L0 hooks eval (git ${major}.${minor}, config hooks ${CONFIG_HOOKS ? 'active' : 'not supported: own core.hooksPath is only warned about'}): ${total - fail}/${total} correct`);
process.exit(fail ? 1 : 0);
