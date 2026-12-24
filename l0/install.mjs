#!/usr/bin/env node
// agent-harness L0 installer: personal baseline for every repo on this machine.
//
//   node l0/install.mjs                 dry run (default): show exactly what would change
//   node l0/install.mjs --apply         install / update (backs up every file it touches)
//   node l0/install.mjs --uninstall     remove everything L0 added (dry run unless --apply)
//   node l0/install.mjs --doctor        check the installed state
// Options:
//   --home <dir>     target home directory (default: your home); uses <dir>/.gitconfig as git global config
//   --with-codex     also write ~/.codex/AGENTS.md even if Codex is not installed yet
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isExpired, L0_HOOKS, loadLocalPolicy, skippedL0Hooks } from './guard.mjs';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);

const HOME = path.resolve(opt('--home') || os.homedir());
const APPLY = flag('--apply');
const MODE = flag('--uninstall') ? 'uninstall' : flag('--doctor') ? 'doctor' : 'install';
const VERSION = '0.1.0';

const H = path.join(HOME, '.agent-harness');
const HOOKS = path.join(H, 'git-hooks');
const CLAUDE_DIR = path.join(HOME, '.claude');
const CLAUDE_SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const CLAUDE_MD = path.join(CLAUDE_DIR, 'CLAUDE.md');
const CODEX_DIR = path.join(HOME, '.codex');
const CODEX_MD = path.join(CODEX_DIR, 'AGENTS.md');
const STATE = path.join(H, 'install-state.json');
const LOCAL = path.join(H, 'policy.local.json'); // user-owned: created once, never overwritten
const BACKUPS = path.join(HOME, '.agent-harness-backups', new Date().toISOString().replace(/[:.]/g, '-'));

const fwd = (p) => p.replace(/\\/g, '/');
const GUARD_CMD = `node "${fwd(path.join(H, 'guard.mjs'))}"`;
const MARK = 'agent-harness/guard.mjs';
const BEGIN = '<!-- agent-harness:L0:begin (managed; edit l0/rules.md and re-run the installer) -->';
const END = '<!-- agent-harness:L0:end -->';
const HOOK_NAMES = ['applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit',
  'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push',
  'post-rewrite', 'pre-auto-gc', 'push-to-checkout', 'post-index-change', 'reference-transaction', 'sendemail-validate'];

// Git >= 2.54 runs these from the global config, also where a repository sets its own core.hooksPath (D16); older
// git ignores them. Without the test, a deleted ~/.agent-harness would block every commit.
const DISPATCH = `'${fwd(path.join(HOOKS, '_dispatch.sh')).replace(/'/g, "'\\''")}'`;
const CONFIG_HOOKS = Object.keys(L0_HOOKS).map((event) => ({
  event, section: `hook.agent-harness-${event}`, command: `! test -x ${DISPATCH} || ${DISPATCH} --checks-only ${event} "$@"`,
}));

const gitEnv = { ...process.env, ...(opt('--home') && { GIT_CONFIG_GLOBAL: path.join(HOME, '.gitconfig') }) };
const git = (...a) => spawnSync('git', a, { encoding: 'utf8', env: gitEnv });
const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const policy = readJson(path.join(SRC, 'policy.json'));
const rules = fs.readFileSync(path.join(SRC, 'rules.md'), 'utf8').trim();

const plan = [];
const step = (title, detail, run) => plan.push({ title, detail, run });

function backup(file) {
  if (!fs.existsSync(file)) return;
  const dest = path.join(BACKUPS, path.relative(HOME, file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
}
function write(file, content, mode) {
  backup(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode ? { mode } : undefined);
}
function upsertBlock(text, block) {
  const re = new RegExp(`${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`);
  const wrapped = `${BEGIN}\n${block}\n${END}\n`;
  if (re.test(text)) return text.replace(re, wrapped);
  return (text.trim() ? text.replace(/\s*$/, '\n\n') : '') + wrapped;
}
function removeBlock(text) {
  return text.replace(new RegExp(`\\n*${escape(BEGIN)}[\\s\\S]*?${escape(END)}\\n?`), '\n').replace(/^\n+/, '');
}
function oldestBackupSettings() {
  const root = path.join(HOME, '.agent-harness-backups');
  if (!fs.existsSync(root)) return null;
  for (const dir of fs.readdirSync(root).sort()) { // ISO timestamps sort chronologically
    const f = path.join(root, dir, '.claude', 'settings.json');
    if (fs.existsSync(f)) return readJson(f, null);
  }
  return null;
}
function escape(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
const indent = (s) => s.split('\n').map((l) => '      ' + l).join('\n');

// Older versions kept the allowlist in the managed policy.json. A damaged file has nothing to carry over.
function legacyAllowlist() {
  try {
    const old = JSON.parse(fs.readFileSync(path.join(H, 'policy.json'), 'utf8')).boundaries.allowed_remote_prefixes;
    return old.filter((p) => typeof p === 'string' && p.trim());
  } catch { return []; }
}

// ---------------------------------------------------------------- install
function planInstall() {
  // 0. User-owned settings. Runs before policy.json is replaced, which may hold entries to carry over.
  if (fs.existsSync(LOCAL)) {
    const local = loadLocalPolicy(LOCAL);
    const detail = [`your settings, never overwritten; allowed remotes: ${local.allowed_remote_prefixes.join(', ') || '(none)'}`, ...local.warnings.map((w) => `⚠ ${w}`)];
    plan.push({ title: `Keep ${LOCAL}`, detail: detail.join('\n'), run: null });
  } else {
    const carried = legacyAllowlist();
    const content = {
      $comment: 'Your own L0 settings; the installer never overwrites this file. allowed_remote_prefixes: remotes (host/path) where personal agents may work without asking, e.g. "github.com/<your-account>/". Never list employer infrastructure here. protected_push_exemptions (optional): repositories where you push straight to a protected branch, e.g. [{ "remote": "github.com/<your-account>/<repo>", "branches": ["main"], "reason": "docs only", "expires": "2027-12-31" }]; fast-forward pushes by you only, "expires" is optional.',
      allowed_remote_prefixes: carried,
    };
    step(`Create ${LOCAL}`, `your settings, created once; allowed remotes carried over from policy.json: ${carried.join(', ') || '(none)'}`, () => {
      fs.mkdirSync(H, { recursive: true });
      fs.writeFileSync(LOCAL, JSON.stringify(content, null, 2) + '\n', { flag: 'wx' }); // wx: fail rather than overwrite
    });
  }

  // 1. Harness files
  const files = {
    'tamper.mjs': fs.readFileSync(path.join(SRC, 'tamper.mjs'), 'utf8'), // before guard.mjs, which imports it
    'guard.mjs': fs.readFileSync(path.join(SRC, 'guard.mjs'), 'utf8'),
    'policy.json': JSON.stringify(policy, null, 2) + '\n',
    'rules.md': rules + '\n',
    'git-hooks/_dispatch.sh': fs.readFileSync(path.join(SRC, 'git-hooks/_dispatch.sh'), 'utf8'),
    'git-hooks/protected-branches': policy.protected_branches.join('\n') + '\n',
    ...Object.fromEntries(HOOK_NAMES.map((n) => [`git-hooks/${n}`, `#!/bin/sh\nexec "$(dirname "$0")/_dispatch.sh" ${n} "$@"\n`])),
  };
  step(`Write harness files to ${H}`,
    `guard.mjs, tamper.mjs, policy.json, rules.md, git-hooks/_dispatch.sh, protected-branches (${policy.protected_branches.join(', ')}),\n` +
    `${HOOK_NAMES.length} hook shims that run L0 checks and then chain to each repo's own .git/hooks/<name>`,
    () => { for (const [rel, c] of Object.entries(files)) write(path.join(H, rel), c, rel.startsWith('git-hooks/') ? 0o755 : undefined); });

  // 2. Global hooksPath
  const cur = git('config', '--global', '--get', 'core.hooksPath').stdout.trim();
  if (cur && path.resolve(cur.replace(/^~/, HOME)) !== path.resolve(HOOKS)) {
    throw new Error(`git global core.hooksPath is already set to "${cur}". Refusing to override; remove or merge it manually first.`);
  }
  step('Set git global core.hooksPath', `${cur || '(unset)'}  →  ${fwd(HOOKS)}`,
    () => { const r = git('config', '--global', 'core.hooksPath', fwd(HOOKS)); if (r.status) throw new Error(r.stderr); });

  // 2b. The same checks as config-based hooks; after the files they call
  step('Register the L0 checks as git config hooks', `${CONFIG_HOOKS.map((c) => c.section).join(', ')}\nused by git >= 2.54, ignored by older versions`, () => {
    for (const { event, section, command } of CONFIG_HOOKS) {
      for (const [key, value] of [['command', command], ['event', event]]) {
        const r = git('config', '--global', '--replace-all', `${section}.${key}`, value);
        if (r.status) throw new Error(r.stderr);
      }
    }
  });

  // 3. Claude user settings (merge, never replace)
  const s = readJson(CLAUDE_SETTINGS, {});
  const existingEvents = Object.keys(s.hooks || {});
  const merged = structuredClone(s);
  merged.hooks ??= {};
  const addHook = (event, entry) => {
    merged.hooks[event] = (merged.hooks[event] || []).filter((e) => !JSON.stringify(e).includes(MARK));
    merged.hooks[event].push(entry);
  };
  const preToolUse = { matcher: 'Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: `${GUARD_CMD} --hook claude`, timeout: 10, onFailure: 'block' }] }; // without it a guard that cannot run lets the call through; Claude Code >= 2.1.295
  const sessionStart = { hooks: [{ type: 'command', command: `${GUARD_CMD} --session-start claude`, timeout: 10 }] };
  addHook('PreToolUse', preToolUse);
  addHook('SessionStart', sessionStart);
  merged.permissions ??= {};
  const prevDeny = merged.permissions.deny || [];
  const newDeny = policy.claude_deny_read.filter((d) => !prevDeny.includes(d));
  merged.permissions.deny = [...prevDeny, ...newDeny];
  // Keep ownership across re-runs: entries added by an earlier install still belong to L0.
  // Also recover ownership from the oldest backup (the settings before L0 was first installed),
  // which repairs state written by older installer versions.
  const prevState = readJson(STATE, { addedDeny: [] });
  const original = oldestBackupSettings();
  const recovered = original
    ? policy.claude_deny_read.filter((d) => prevDeny.includes(d) && !(original.permissions?.deny || []).includes(d))
    : [];
  const addedDeny = [...new Set([...(prevState.addedDeny || []), ...recovered, ...newDeny])];
  step(`Merge into ${CLAUDE_SETTINGS}`,
    `keeps all existing settings and hooks (${existingEvents.length} hook events: ${existingEvents.join(', ') || 'none'})\n` +
    `adds hooks.PreToolUse  += ${JSON.stringify(preToolUse)}\n` +
    `adds hooks.SessionStart += ${JSON.stringify(sessionStart)}\n` +
    `adds permissions.deny  += ${JSON.stringify(newDeny)}`,
    () => write(CLAUDE_SETTINGS, JSON.stringify(merged, null, 2) + '\n'));

  // 4. Claude user memory
  step(`Add managed block to ${CLAUDE_MD}`, `${fs.existsSync(CLAUDE_MD) ? 'file exists; block inserted/replaced, other content untouched' : 'file will be created'}\n${indent(rules)}`,
    () => write(CLAUDE_MD, upsertBlock(fs.existsSync(CLAUDE_MD) ? fs.readFileSync(CLAUDE_MD, 'utf8') : '', rules)));

  // 5. Codex user instructions
  if (fs.existsSync(CODEX_DIR) || flag('--with-codex')) {
    step(`Add managed block to ${CODEX_MD}`, 'same rules as CLAUDE.md',
      () => write(CODEX_MD, upsertBlock(fs.existsSync(CODEX_MD) ? fs.readFileSync(CODEX_MD, 'utf8') : '', rules)));
  } else {
    plan.push({ title: `Skip ${CODEX_MD}`, detail: 'Codex is not installed (no ~/.codex). Re-run after installing Codex, or pass --with-codex.', run: null });
  }

  // 6. State for uninstall/doctor
  step(`Write ${STATE}`, 'records what was added so --uninstall removes exactly that',
    () => write(STATE, JSON.stringify({ version: VERSION, installedAt: new Date().toISOString(), hooksPath: fwd(HOOKS), addedDeny, codex: fs.existsSync(CODEX_MD) }, null, 2) + '\n'));
}

// ---------------------------------------------------------------- uninstall
function planUninstall() {
  const st = readJson(STATE, null);
  if (!st) throw new Error(`No install state at ${STATE}; nothing to uninstall.`);
  const cur = git('config', '--global', '--get', 'core.hooksPath').stdout.trim();
  if (cur && path.resolve(cur) === path.resolve(st.hooksPath)) {
    step('Unset git global core.hooksPath', cur, () => git('config', '--global', '--unset', 'core.hooksPath'));
  }
  const registered = CONFIG_HOOKS.map((c) => c.section).filter((s) => git('config', '--global', '--get', `${s}.command`).status === 0);
  if (registered.length) {
    step('Remove the L0 config hooks', registered.join(', '), () => { for (const s of registered) git('config', '--global', '--remove-section', s); });
  }
  if (fs.existsSync(CLAUDE_SETTINGS)) {
    step(`Remove L0 entries from ${CLAUDE_SETTINGS}`, `hooks containing "${MARK}"; permissions.deny ${JSON.stringify(st.addedDeny)}`, () => {
      const s = readJson(CLAUDE_SETTINGS, {});
      for (const ev of Object.keys(s.hooks || {})) {
        s.hooks[ev] = s.hooks[ev].filter((e) => !JSON.stringify(e).includes(MARK));
        if (!s.hooks[ev].length) delete s.hooks[ev];
      }
      if (s.permissions?.deny) {
        s.permissions.deny = s.permissions.deny.filter((d) => !st.addedDeny.includes(d));
        if (!s.permissions.deny.length) delete s.permissions.deny;
        if (!Object.keys(s.permissions).length) delete s.permissions;
      }
      write(CLAUDE_SETTINGS, JSON.stringify(s, null, 2) + '\n');
    });
  }
  for (const f of [CLAUDE_MD, CODEX_MD]) {
    if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(BEGIN)) {
      step(`Remove managed block from ${f}`, 'other content untouched', () => {
        const t = removeBlock(fs.readFileSync(f, 'utf8'));
        if (t.trim()) write(f, t); else { backup(f); fs.rmSync(f); }
      });
    }
  }
  step(`Remove ${H}`, 'audit log and policy.local.json are kept in the backup folder', () => {
    backup(LOCAL);
    if (fs.existsSync(path.join(H, 'audit'))) fs.cpSync(path.join(H, 'audit'), path.join(BACKUPS, 'audit'), { recursive: true });
    fs.rmSync(H, { recursive: true, force: true });
  });
}

// ---------------------------------------------------------------- doctor
function doctor() {
  const rows = [];
  const check = (ok, label, hint = '') => rows.push(`${ok ? '✓' : '✗'} ${label}${!ok && hint ? `  → ${hint}` : ''}`);
  const st = readJson(STATE, null);
  check(!!st, `L0 installed${st ? ` (v${st.version}, ${st.installedAt})` : ''}`, 'run: node l0/install.mjs --apply');
  const hp = git('config', '--global', '--get', 'core.hooksPath').stdout.trim();
  const hooksOk = hp && path.resolve(hp) === path.resolve(HOOKS);
  check(hooksOk, `global core.hooksPath → ${hp || '(unset)'}`);
  const registered = CONFIG_HOOKS.every((c) => git('config', '--global', '--get', `${c.section}.command`).stdout.trim() === c.command);
  check(registered, `L0 config hooks registered (used by git >= 2.54; this is ${git('--version').stdout.trim().replace('git version ', '')})`, 're-run installer');
  const s = readJson(CLAUDE_SETTINGS, {});
  check(JSON.stringify(s.hooks?.PreToolUse || []).includes(MARK), 'Claude PreToolUse guard hook');
  check((s.hooks?.PreToolUse || []).flatMap((e) => e.hooks || []).some((x) => x.command?.includes(MARK) && x.onFailure === 'block'), 'Claude blocks the call when the guard cannot run', 're-run installer');
  check(JSON.stringify(s.hooks?.SessionStart || []).includes(MARK), 'Claude SessionStart boundary hook');
  check(fs.existsSync(CLAUDE_MD) && fs.readFileSync(CLAUDE_MD, 'utf8').includes(BEGIN), 'Claude user rules (CLAUDE.md block)');
  if (fs.existsSync(CODEX_DIR)) check(fs.existsSync(CODEX_MD) && fs.readFileSync(CODEX_MD, 'utf8').includes(BEGIN), 'Codex user rules (AGENTS.md block)', 're-run installer');
  check(spawnSync(process.platform === 'win32' ? 'where' : 'which', ['gitleaks'], { stdio: 'ignore' }).status === 0, 'gitleaks available for pre-commit secret scan', 'install gitleaks');
  const local = loadLocalPolicy(LOCAL);
  for (const w of local.warnings) check(false, w, `edit ${fwd(LOCAL)}`);
  const allow = local.allowed_remote_prefixes;
  check(allow.length > 0, `personal remote allowlist (${allow.length} entries)`,
    fs.existsSync(LOCAL) ? `edit ${fwd(LOCAL)} > allowed_remote_prefixes` : 'run: node l0/install.mjs --apply');
  for (const e of local.protected_push_exemptions) {
    const what = `${e.remote} [${e.branches.join(', ')}]: ${e.reason}`;
    rows.push(isExpired(e) ? `⚠ direct push exemption expired on ${e.expires}, no longer used: ${what}` : `✓ direct push allowed for you (fast-forward only)${e.expires ? ` until ${e.expires}` : ''}: ${what}`);
  }
  // A warning, not a failure: a project does not have to know about L0. Only useful when the global setting is right.
  const skipped = hooksOk && skippedL0Hooks(process.cwd(), HOOKS, gitEnv);
  if (skipped) rows.push(`⚠ this repository runs its git hooks from ${skipped.dir}, so these L0 hooks do not run here: ${skipped.list}. Nothing to change in the project; git >= 2.54 runs them there too`);
  console.log(rows.join('\n'));
  process.exit(rows.some((r) => r.startsWith('✗')) ? 1 : 0);
}

// ---------------------------------------------------------------- main
try {
  if (MODE === 'doctor') doctor();
  MODE === 'install' ? planInstall() : planUninstall();
  console.log(`agent-harness L0 ${MODE} — ${APPLY ? 'APPLY' : 'DRY RUN (nothing is changed; add --apply)'}\nhome: ${HOME}\n`);
  plan.forEach((p, i) => console.log(`${i + 1}. ${p.title}\n${indent(p.detail)}\n`));
  if (APPLY) {
    for (const p of plan) if (p.run) p.run();
    console.log(`✓ done. Backups of changed files: ${BACKUPS}`);
    if (MODE === 'install') console.log('Next: node l0/install.mjs --doctor');
  }
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exit(1);
}
