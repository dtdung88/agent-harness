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
  const run = (...a) => {
    const r = spawnSync(process.execPath, [INSTALLER, '--home', home, ...a], { encoding: 'utf8', env: GIT_ENV, cwd: tmp });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const apply = (label) => { const r = run('--apply'); check(r.status === 0, `${label}: --apply succeeds`, r.out); return r; };
  const file = (f) => path.join(h, f);
  const read = (f) => (fs.existsSync(file(f)) ? fs.readFileSync(file(f), 'utf8') : null);
  const write = (f, c) => { fs.mkdirSync(h, { recursive: true }); fs.writeFileSync(file(f), typeof c === 'string' ? c : JSON.stringify(c)); };
  // What the installed guard tells an agent that starts in a repository owned by example-user.
  const session = () => {
    const r = spawnSync(process.execPath, [file('guard.mjs'), '--session-start', 'claude'], { encoding: 'utf8', env: GIT_ENV, input: JSON.stringify({ cwd: repo }) });
    return { status: r.status, asks: r.stdout.includes('not in the personal allowlist'), warns: r.stdout.includes('policy.local.json') };
  };
  return { home, run, apply, file, read, write, session };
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
