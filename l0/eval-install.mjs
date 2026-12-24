#!/usr/bin/env node
// L0 installer regression eval: user-owned settings survive every install. Runs against a throwaway --home.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GIT_ENV } from './guard.mjs';

const INSTALLER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'install.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'l0-install-eval-'));
const PREFIX = 'github.com/example-user/';

let total = 0, fail = 0;
const check = (ok, label, detail = '') => { total++; if (!ok) { fail++; console.error(`✗ ${label}${detail ? `\n${detail}` : ''}`); } };

function newHome(name) {
  const home = path.join(tmp, name);
  const h = path.join(home, '.agent-harness');
  fs.mkdirSync(home);
  const env = { ...GIT_ENV, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') }; // never this machine's git config
  const runIn = (cwd, ...a) => {
    const r = spawnSync(process.execPath, [INSTALLER, '--home', home, ...a], { encoding: 'utf8', env, cwd });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const run = (...a) => runIn(tmp, ...a);
  const apply = (label) => { const r = run('--apply'); check(r.status === 0, `${label}: --apply succeeds`, r.out); return r; };
  const file = (f) => path.join(h, f);
  const read = (f) => (fs.existsSync(file(f)) ? fs.readFileSync(file(f), 'utf8') : null);
  const write = (f, c) => { fs.mkdirSync(h, { recursive: true }); fs.writeFileSync(file(f), typeof c === 'string' ? c : JSON.stringify(c)); };
  // What the installed guard tells an agent that starts in a repository owned by example-user.
  const session = (cwd = repo) => {
    const r = spawnSync(process.execPath, [file('guard.mjs'), '--session-start', 'claude'], { encoding: 'utf8', env, input: JSON.stringify({ cwd }) });
    return { status: r.status, text: r.stdout, asks: r.stdout.includes('not in the personal allowlist'), warns: r.stdout.includes('policy.local.json') };
  };
  return { home, env, run, runIn, apply, file, read, write, session };
}

const repo = path.join(tmp, 'repo');
fs.mkdirSync(repo);
for (const a of [['init', '-q'], ['remote', 'add', 'origin', `https://${PREFIX}example-app.git`]]) spawnSync('git', ['-C', repo, ...a], { env: GIT_ENV });

const LOCAL = 'policy.local.json';
const prefixes = (t) => { try { return JSON.parse(t).allowed_remote_prefixes; } catch { return null; } };

{ // Fresh install, then the user adds a prefix and installs again.
  const h = newHome('reinstall');
  h.apply('fresh install');
  check(prefixes(h.read(LOCAL))?.length === 0, 'fresh install creates an empty local file');
  check(h.session().asks, 'unknown remote asks before the prefix is added');
  const mine = JSON.stringify({ allowed_remote_prefixes: [PREFIX] });
  h.write(LOCAL, mine);
  h.write('policy.json', '{"stale":true}');
  const dry = h.run();
  check(dry.out.includes(`Keep ${h.file(LOCAL)}`) && dry.out.includes(PREFIX), 'dry run shows the kept entries', dry.out);
  h.apply('reinstall');
  check(h.read(LOCAL) === mine, 'reinstall leaves the local file byte-identical');
  check(!h.read('policy.json').includes('stale'), 'reinstall still updates the managed policy');
  check(!h.session().asks, 'guard accepts the remote listed in the local file');
  const doc = h.run('--doctor');
  check(doc.out.includes('✓ personal remote allowlist (1 entries)'), 'doctor counts the local entries', doc.out);
}

{ // Upgrade from the old layout, where the allowlist lived in the managed policy.json.
  const h = newHome('upgrade');
  h.write('policy.json', { boundaries: { allowed_remote_prefixes: [PREFIX, 'gitlab.example.com/me/'] } });
  const dry = h.run();
  check(dry.out.includes(PREFIX) && h.read(LOCAL) === null, 'dry run shows the entries to carry over and writes nothing', dry.out);
  h.apply('upgrade');
  check(prefixes(h.read(LOCAL))?.join() === `${PREFIX},gitlab.example.com/me/`, 'upgrade carries the old entries over');
  check(!h.session().asks, 'guard accepts a carried-over remote');
}

{ // A damaged managed policy must not stop the installer that repairs it.
  const h = newHome('damaged-policy');
  h.write('policy.json', '{ not json');
  h.apply('damaged policy.json');
  check(prefixes(h.read(LOCAL))?.length === 0, 'damaged policy.json: local file starts empty');
}

// An invalid local file makes the guard stricter, never looser, and is left for the user to fix.
for (const [name, content] of Object.entries({
  'not-json': '{ not json',
  'not-an-object': '["github.com/"]',
  'not-a-list': `{"allowed_remote_prefixes":"${PREFIX}"}`,
  'empty-prefix': '{"allowed_remote_prefixes":[""]}',
  'mixed-types': `{"allowed_remote_prefixes":["${PREFIX}",1]}`,
})) {
  const h = newHome(`invalid-${name}`);
  h.write(LOCAL, content);
  h.apply(`invalid local file (${name})`);
  check(h.read(LOCAL) === content, `${name}: installer does not touch the file`);
  const s = h.session();
  check(s.status === 0 && s.asks && s.warns, `${name}: guard ignores the file, asks and warns`, JSON.stringify(s));
  check(/✗ .*policy\.local\.json/.test(h.run('--doctor').out), `${name}: doctor reports the file`);
}

{ // Keys from the managed policy cannot be overridden from the local file.
  const h = newHome('unknown-key');
  h.write(LOCAL, { allowed_remote_prefixes: [PREFIX], rules: [], protected_branches: [] });
  h.apply('unknown key');
  const s = h.session();
  check(!s.asks && s.warns, 'unknown keys are reported and the known key still works', JSON.stringify(s));
  const r = spawnSync(process.execPath, [h.file('guard.mjs'), '--cmd', 'git push origin main'], { env: GIT_ENV, cwd: tmp });
  check(r.status === 2, 'local file cannot switch off managed rules');
}

{ // A guard that breaks must never let a call through in silence: it asks, or Claude Code blocks (onFailure).
  const h = newHome('broken-guard');
  h.apply('install for a broken guard');
  const hook = (input) => {
    const r = spawnSync(process.execPath, [h.file('guard.mjs'), '--hook', 'claude'], { encoding: 'utf8', env: h.env, input });
    let out = {};
    try { out = JSON.parse(r.stdout).hookSpecificOutput; } catch { /* no decision */ }
    return { status: r.status, decision: out.permissionDecision, reason: out.permissionDecisionReason ?? '', all: `exit ${r.status} ${r.stdout}${r.stderr}` };
  };
  const call = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: tmp });
  const asks = (r, label) => check(r.status === 0 && r.decision === 'ask' && r.reason.includes('The guard failed'), label, r.all);

  const free = hook(call('git status'));
  check(free.status === 0 && !free.decision, 'a working guard lets a harmless command through', free.all);
  check(hook(call('git push --force origin main')).status === 2, 'a working guard still denies');
  check(hook(JSON.stringify({ tool_name: 'Read', tool_input: {} })).all.trim() === 'exit 0', 'a tool that the guard does not check stays free');

  asks(hook('not json'), 'malformed input asks');
  asks(hook(''), 'empty input asks');
  asks(hook('null'), 'input that is not an object asks');
  asks(hook(call(42)), 'a command that is not text asks');
  const policy = h.read('policy.json');
  for (const [name, text] of Object.entries({ 'that is not JSON': '{ not json', 'without rules': '{}', 'with an invalid regex': policy.replace('"regex": "', '"regex": "(') })) {
    h.write('policy.json', text);
    asks(hook(call('git status')), `a policy ${name} asks`);
  }
  h.write('policy.json', policy);

  // Errors before the guard runs (a missing file, no node, a timeout) are up to Claude Code.
  const settings = path.join(h.home, '.claude', 'settings.json');
  const ours = () => JSON.parse(fs.readFileSync(settings, 'utf8')).hooks.PreToolUse.flatMap((e) => e.hooks);
  check(ours().length === 1 && ours()[0].onFailure === 'block', 'the guard hook is registered to block when it fails', JSON.stringify(ours()));
  const row = 'Claude blocks the call when the guard cannot run';
  check(h.run('--doctor').out.includes(`✓ ${row}`), 'doctor confirms that a failing guard blocks');
  const old = JSON.parse(fs.readFileSync(settings, 'utf8'));
  delete old.hooks.PreToolUse[0].hooks[0].onFailure;
  fs.writeFileSync(settings, JSON.stringify(old));
  check(h.run('--doctor').out.includes(`✗ ${row}`), 'doctor reports a hook from an older install');
  h.apply('upgrade of the hook');
  check(ours().length === 1 && ours()[0].onFailure === 'block', 'reinstall upgrades the older hook in place', JSON.stringify(ours()));
}

{ // A repository with its own hooks directory switches the L0 git hooks off: warn, but never blame the project.
  const h = newHome('hooks-override');
  h.write(LOCAL, { allowed_remote_prefixes: [PREFIX] });
  h.apply('install for hooks override');
  const git = (dir, ...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: h.env }); if (r.status) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); };
  const newRepo = (name) => { const dir = path.join(h.home, name); fs.mkdirSync(path.join(dir, 'sub'), { recursive: true }); git(dir, 'init', '-q'); return dir; };
  const hook = (dir, name, text) => { const f = path.join(dir, '.githooks', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `#!/bin/sh\n${text}\n`, { mode: 0o755 }); };
  const DELEGATE = 'exec "$HOME/.agent-harness/git-hooks/_dispatch.sh" "$(basename "$0")" "$@"';
  const EVENTS = ['pre-commit', 'commit-msg', 'pre-push'];
  const reported = (t) => EVENTS.filter((n) => t.includes(`${n} (`)).join();
  const doctor = (dir) => { const r = h.runIn(dir, '--doctor'); return { ...r, row: r.out.split('\n').find((l) => l.startsWith('⚠')) ?? '' }; };

  // Git >= 2.54 runs the L0 hooks from the config, so there is nothing to warn about until they are switched off.
  const configHooks = spawnSync('git', ['-C', newRepo('probe'), 'hook', 'list', 'pre-commit'], { encoding: 'utf8', env: h.env }).status === 0;
  if (configHooks) {
    const dir = newRepo('config-hooks');
    git(dir, 'config', 'core.hooksPath', '.githooks');
    check(h.session(dir).text === '' && doctor(dir).row === '', 'no warning when git runs the L0 hooks from the config', h.session(dir).text);
    for (const n of EVENTS) git(dir, 'config', '--global', '--remove-section', `hook.agent-harness-${n}`);
    check(h.runIn(dir, '--doctor').out.includes('✗ L0 config hooks registered'), 'doctor reports missing config hooks');
  }
  const ALL = EVENTS.join();

  const plain = newRepo('plain');
  const healthy = doctor(plain);
  check(h.session(plain).text === '' && healthy.row === '', 'no warning when the L0 hooks are active', healthy.out);
  check(h.session(tmp).text === '' && doctor(tmp).row === '', 'no warning outside a repository');

  const own = newRepo('own-hooks');
  hook(own, 'pre-commit', 'true');
  git(own, 'config', 'core.hooksPath', '.githooks');
  for (const dir of [own, path.join(own, 'sub')]) {
    const at = path.relative(h.home, dir), s = h.session(dir), d = doctor(dir);
    check(reported(s.text) === ALL && s.text.includes('.githooks'), `session start reports the override (${at})`, s.text);
    check(reported(d.row) === ALL && d.row.includes('.githooks'), `doctor warns about the override (${at})`, d.out);
    check(d.status === healthy.status && !/^✗.*\.githooks/m.test(d.out), `the override is not a doctor failure (${at})`, d.out);
  }

  const some = newRepo('some-delegate');
  hook(some, 'pre-push', DELEGATE);
  git(some, 'config', 'core.hooksPath', '.githooks');
  check(reported(h.session(some).text) === 'pre-commit,commit-msg', 'only hooks that do not reach L0 are reported', h.session(some).text);
  for (const n of ['pre-commit', 'commit-msg']) hook(some, n, DELEGATE);
  check(h.session(some).text === '' && doctor(some).row === '', 'no warning when every hook reaches L0');

  const wt = newRepo('worktree-config');
  git(wt, 'config', 'extensions.worktreeConfig', 'true');
  git(wt, 'config', '--worktree', 'core.hooksPath', '.githooks');
  check(reported(h.session(wt).text) === ALL && reported(doctor(wt).row) === ALL, 'override in the worktree config is seen');

  const inc = newRepo('conditional-include');
  fs.writeFileSync(path.join(h.home, 'inc.cfg'), '[core]\n\thooksPath = /tmp/elsewhere\n');
  git(inc, 'config', '--global', `includeIf.gitdir:${fs.realpathSync(inc)}/.path`, path.join(h.home, 'inc.cfg'));
  check(reported(h.session(inc).text) === ALL && reported(doctor(inc).row) === ALL, 'override through a conditional include is seen');
}

{ // Uninstall keeps a copy.
  const h = newHome('uninstall');
  h.apply('install before uninstall');
  h.write(LOCAL, { allowed_remote_prefixes: [PREFIX] });
  const r = h.run('--uninstall', '--apply');
  check(r.status === 0 && !fs.existsSync(h.file('')), 'uninstall removes the harness directory', r.out);
  const root = path.join(h.home, '.agent-harness-backups');
  const kept = fs.readdirSync(root).some((d) => { const f = path.join(root, d, '.agent-harness', LOCAL); return fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(PREFIX); });
  check(kept, 'uninstall keeps the local file in the backup folder');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`L0 install eval: ${total - fail}/${total} correct`);
process.exit(fail ? 1 : 0);
