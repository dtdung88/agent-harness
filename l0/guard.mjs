#!/usr/bin/env node
// agent-harness L0 guard: personal baseline applied to every repo on this machine.
// Loads policy.json (managed) and policy.local.json (user-owned) from its own directory, installed at ~/.agent-harness/.
//
//   node guard.mjs --hook claude            PreToolUse payload on stdin (Bash, PowerShell, Edit, Write, ...)
//   node guard.mjs --session-start claude   SessionStart payload on stdin; adds notes about the data boundary and skipped hooks
//   node guard.mjs --pre-push-exempt <url> <branch>  for the pre-push hook: exit 0 when the owner may push there directly
//   node guard.mjs --cmd "<command>" [--cwd <dir>]   exit 0 allow | 2 deny | 3 ask
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commandText, followDirs, gitOptions, gitSubcommand, isGitConfigFile, parseShell, TAMPER_CHECKS } from './tamper.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Inside git hooks, git exports GIT_INDEX_FILE, GIT_AUTHOR_*, GIT_PREFIX, ... which override config and
// repository discovery for child git processes. Run every child git with those variables removed.
export const GIT_ENV = Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => !/^GIT_/i.test(k) || /^GIT_(EXEC_PATH|CONFIG_GLOBAL|CONFIG_NOSYSTEM|ASKPASS|TERMINAL_PROMPT)$/i.test(k)));
const gitSync = (args, opts = {}) => spawnSync('git', args, { encoding: 'utf8', env: GIT_ENV, ...opts });

const isPrefixList = (v) => Array.isArray(v) && v.every((p) => typeof p === 'string' && p.trim() !== '');

// "git@host:me/app.git" and "https://host/me/app" → "host/me/app"
const normalizeRemote = (url) => url.trim()
  .replace(/^[a-z+]+:\/\//i, '')      // scheme
  .replace(/^[^@/]+@/, '')            // user@
  .replace(/^([^/:]+):(?!\d)/, '$1/') // scp-style host:path
  .replace(/:\d+\//, '/')             // port
  .replace(/\/+$/, '')
  .replace(/\.git$/, '')
  .toLowerCase();

// Returns what is wrong with a protected_push_exemptions entry, or null. Exact names only: a pattern could match
// a repository that does not exist yet.
function exemptionProblem(e) {
  const text = (v) => typeof v === 'string' && v.trim() !== '';
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'it is not an object';
  const unknown = Object.keys(e).find((k) => !['remote', 'branches', 'reason', 'expires'].includes(k));
  if (unknown) return `unknown key "${unknown}"`;
  if (!text(e.remote) || /[*?\s]/.test(e.remote) || !/^[^/]+(\/[^/]+){2,}$/.test(normalizeRemote(e.remote)) || /\/$/.test(e.remote)) return '"remote" must be one exact repository, e.g. "github.com/<account>/<repo>"';
  if (!Array.isArray(e.branches) || !e.branches.length || !e.branches.every((b) => text(b) && !/[*?\s]/.test(b))) return '"branches" must be a list of exact branch names';
  if (!text(e.reason)) return '"reason" is missing';
  if ('expires' in e && !(/^\d{4}-\d\d-\d\d$/.test(e.expires) && !Number.isNaN(Date.parse(e.expires)))) return '"expires" must be a date (YYYY-MM-DD)';
  return null;
}

// An entry is valid up to and including its "expires" date, in local time.
export function isExpired(entry, now = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  return Boolean(entry.expires) && entry.expires < `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

// Exemptions from protected_branches for this remote (D15). They apply to the owner's own push, never to an agent.
function exemptionsFor(url, local) {
  const remote = normalizeRemote(url);
  return local.protected_push_exemptions.filter((e) => normalizeRemote(e.remote) === remote);
}

// User-owned settings. Only known keys are read, so this file can never override a managed rule.
// An invalid value is ignored with a warning: the guard then asks more often, never less.
export function loadLocalPolicy(file) {
  const local = { allowed_remote_prefixes: [], protected_push_exemptions: [], warnings: [] };
  if (!fs.existsSync(file)) return local;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* reported below */ }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    local.warnings.push('policy.local.json is not a valid JSON object; it is ignored');
    return local;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === '$comment') continue;
    if (key === 'protected_push_exemptions') {
      if (!Array.isArray(value)) { local.warnings.push('policy.local.json: protected_push_exemptions must be a list; it is ignored'); continue; }
      value.forEach((e, i) => {
        const problem = exemptionProblem(e);
        if (problem) local.warnings.push(`policy.local.json: protected_push_exemptions[${i}] is ignored: ${problem}`);
        else local.protected_push_exemptions.push(e);
      });
    } else if (key !== 'allowed_remote_prefixes') local.warnings.push(`policy.local.json: unknown key "${key}" is ignored`);
    else if (isPrefixList(value)) local.allowed_remote_prefixes = value;
    else local.warnings.push('policy.local.json: allowed_remote_prefixes must be a list of non-empty strings; it is ignored');
  }
  return local;
}

export function loadPolicy(file = path.join(HERE, 'policy.json')) {
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  p.compiled = p.rules.map((r) => ({ ...r, re: new RegExp(r.regex, 'i') }));
  p.local = loadLocalPolicy(path.join(path.dirname(file), 'policy.local.json'));
  return p;
}

export function branchMatches(branch, patterns) {
  return patterns.some((pat) => (pat.endsWith('/*') ? branch.startsWith(pat.slice(0, -1)) : branch === pat));
}

function currentBranch(cwd) {
  if (!cwd) return null;
  // symbolic-ref also works on an unborn branch (brand-new repo with no commits); rev-parse does not.
  const r = gitSync(['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
  return r.status === 0 ? r.stdout.trim() : null;
}

const unquote = (s) => s.replace(/^["']|["']$/g, '');

// The same for a git command inside text that is not parsed, such as code for an interpreter.
function gitInText(text) {
  const m = text.match(/\bgit\s[^]*/i);
  return m && gitSubcommand(m[0].split(/["'`(),\s]+/).slice(1).filter(Boolean));
}

// Destination branches of "git push <remote> <refspec>...". Empty without an explicit refspec: the current branch is pushed.
function pushTargets(names, currentBranchName) {
  return names.slice(1).filter((n) => n !== '$(stdin)')
    .map((spec) => spec.replace(/^\+/, '').split(':').pop().replace(/^(refs\/)?heads\//, ''))
    .map((t) => (/^(HEAD|@)$/.test(t) && currentBranchName) || t);
}

function currentKubeContext() {
  const r = spawnSync('kubectl', ['config', 'current-context'], { encoding: 'utf8', timeout: 3000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

// AGT-008: a lease-protected force push may only discard commits written by the current user.
// Returns null when safe, or a reason string when the user must confirm.
function foreignCommitsReason(repoDir, names, currentBranchName) {
  const git = (...a) => gitSync(['-C', repoDir || process.cwd(), ...a]);
  const specs = names.length >= 2 ? names.slice(1) : [currentBranchName].filter(Boolean);
  if (!specs.length) return 'cannot determine which branch is being force-pushed';
  const me = git('config', 'user.email').stdout.trim().toLowerCase();
  if (!me) return 'git user.email is not set, so commit ownership cannot be checked';
  for (const spec of specs) {
    const clean = spec.replace(/^\+/, '');
    const [srcRaw, dstRaw] = clean.includes(':') ? clean.split(':') : [clean, clean];
    const src = srcRaw === 'HEAD' || !srcRaw ? 'HEAD' : srcRaw;
    const dst = (dstRaw === 'HEAD' ? currentBranchName : dstRaw)?.replace(/^refs\/heads\//, '');
    if (!dst) return 'cannot determine the destination branch';
    const remote = names[0] || git('config', `branch.${dst}.remote`).stdout.trim() || 'origin';
    const tracking = `refs/remotes/${remote}/${dst}`;
    if (git('rev-parse', '--verify', '--quiet', tracking).status !== 0) continue; // new branch on the remote: nothing to lose
    const log = git('log', '--format=%ae', `${src}..${tracking}`);
    if (log.status !== 0) return `cannot compare ${src} with ${remote}/${dst}`;
    const others = [...new Set(log.stdout.split('\n').map((s) => s.trim().toLowerCase()).filter((e) => e && e !== me))];
    if (others.length) return `force push to "${dst}" would discard ${others.length === 1 ? 'a commit' : 'commits'} by ${others.length} other author(s)`;
  }
  return null;
}

// Protected-branch rules (SCM-001, AGT-008) for one git command that runs in dir.
function checkGit({ sub, rest, dirs }, dir, protectedBranches) {
  if (sub !== 'push' && sub !== 'commit') return null;
  const repoDir = dirs.length ? path.resolve(dir || process.cwd(), ...dirs) : dir;
  const branch = currentBranch(repoDir);
  const onProtected = branch && branchMatches(branch, protectedBranches) && branch;
  if (sub === 'commit') {
    return onProtected ? { decision: 'ask', rule: { id: 'protected-commit', reason: `Committing directly on protected branch "${branch}" (AGT-008). Prefer a feature branch.` } } : null;
  }
  const { flags, names } = gitOptions(sub, rest);
  const targets = pushTargets(names, branch);
  const hit = targets.length ? targets.find((t) => branchMatches(t, protectedBranches)) : onProtected;
  if (hit) return { decision: 'deny', rule: { id: 'protected-push', reason: `Pushing to protected branch "${hit}" (SCM-001). Push a feature branch and open a merge request.` } };
  const why = flags.some((f) => /^--force-(with-lease|if-includes)$/.test(f)) && foreignCommitsReason(repoDir, names, branch);
  return why ? { decision: 'ask', rule: { id: 'foreign-force-push', reason: `${why[0].toUpperCase()}${why.slice(1)} (AGT-008). Only rewrite branches you own` } } : null;
}

// Only commands that really run count. Commands that tamper.mjs understands are checked by their parsed form: by the
// rules with "check", and by the rules that list them in "commands". The regexes of all rules decide for opaque text:
// unknown commands, interpreter code, and text that could not be parsed.
// options.kubeContext: string | null to skip the kubectl lookup (tests); omitted = ask kubectl.
export function evaluate(command, policy, options = {}) {
  const { cwd } = options;
  const protectedBranches = policy.protected_branches;
  const kube = policy.kube || { local_context_patterns: [], prod_context_patterns: [], local_relaxed_rules: [] };
  const matchAny = (s, pats) => pats.some((p) => new RegExp(p, 'i').test(s));
  const shell = parseShell(command);
  const pf = policy.protected_files;
  const ctx = { cwd, home: os.homedir(), protectedFiles: pf.home_relative, instructionFiles: pf.ask_home_relative ?? [], userDataDirs: pf.ask_delete_home_relative ?? [] };
  let defaultCtx; // resolved lazily, once per command
  let deny = null, ask = null; // the first reason of each; deny wins
  const found = (r) => { if (r?.decision === 'deny') deny ??= r; else if (r) ask ??= r; };
  const texts = []; // { text, local }: opaque text for the regexes; local = it targets a local cluster

  const scanText = (text, dir) => {
    const segments = text.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter(Boolean);
    const scanned = segments.map((seg) => {
      let local = false;
      // Context-aware cluster rules (D14): prod denied for any command; local clusters are a sandbox.
      if (/(^|[\s"'`(/])(kubectl|helm)(\.exe)?\s+\S/i.test(seg)) {
        const flag = seg.match(/--(?:kube-)?context[= ](\S+)/i);
        let context = flag ? unquote(flag[1]) : undefined;
        if (context === undefined) {
          if (defaultCtx === undefined) defaultCtx = 'kubeContext' in options ? options.kubeContext : currentKubeContext();
          context = defaultCtx;
        }
        if (context && matchAny(context, kube.prod_context_patterns)) {
          found({ decision: 'deny', rule: { id: 'kube-prod', reason: `Cluster context "${context}" is production; agents never act on production contexts` } });
        }
        local = Boolean(context) && matchAny(context, kube.local_context_patterns);
      }
      for (const part of seg.split(/(?=\bgit\s)/i)) {
        const g = gitInText(part);
        if (g) found(checkGit(g, dir, protectedBranches));
      }
      return { text: seg, local };
    });
    texts.push({ text, local: scanned.some((s) => s.local) }, ...scanned);
  };

  followDirs(shell.commands, ctx, (c, dir) => {
    if (c.verb === 'git') found(checkGit(gitSubcommand(c.args), dir, protectedBranches));
    for (const text of c.opaque) scanText(text, dir);
  });
  for (const text of shell.unparsed) scanText(text, cwd);

  const relaxed = new Set(kube.local_relaxed_rules); // not applied to local clusters
  for (const r of policy.compiled) {
    if (texts.some((t) => !(t.local && relaxed.has(r.id)) && r.re.test(t.text))) found({ decision: r.action, rule: r });
    else if (r.check) {
      const hit = TAMPER_CHECKS[r.check](shell.commands, ctx);
      if (hit) found({ decision: hit.decision, rule: { ...r, ...hit } });
    } else if (r.commands && shell.commands.some((c) => r.commands.includes(c.verb) && r.re.test(commandText(c)))) found({ decision: r.action, rule: r });
  }
  return deny || ask || { decision: 'allow' };
}

export function evaluateFileWrite(filePath, policy, home = os.homedir()) {
  if (!filePath) return { decision: 'allow' };
  const norm = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const target = norm(filePath);
  if (isGitConfigFile(target, home)) {
    return { decision: 'deny', rule: { id: 'protected-file', reason: 'Editing a git config file directly can disable the git hooks (AGT-002). Use "git config" for other settings' } };
  }
  for (const rel of policy.protected_files.home_relative) {
    const prot = norm(path.join(home, rel)); // path.resolve drops any trailing slash
    const isDir = rel.endsWith('/');
    if (target === prot || (isDir && target.startsWith(prot + '/'))) {
      return { decision: 'deny', rule: { id: 'protected-file', reason: `Editing harness/agent configuration (${rel}) is not allowed for agents` } };
    }
  }
  if ((policy.protected_files.ask_home_relative ?? []).some((rel) => target === norm(path.join(home, rel)))) {
    return { decision: 'ask', rule: policy.compiled.find((r) => r.id === 'agent-instructions') ?? { id: 'agent-instructions', reason: 'Changing user-level agent instructions' } };
  }
  return { decision: 'allow' };
}

export function remoteAllowed(cwd, policy) {
  const r = gitSync(['-C', cwd, 'remote', 'get-url', 'origin']);
  if (r.status !== 0) return { hasRemote: false, allowed: true };
  const url = normalizeRemote(r.stdout);
  const allowed = policy.local.allowed_remote_prefixes.some((p) => url.startsWith(p.toLowerCase()));
  return { hasRemote: true, allowed, exemptions: exemptionsFor(r.stdout, policy.local).filter((e) => !isExpired(e)) };
}

export const L0_HOOKS = { 'pre-commit': 'secret scan', 'commit-msg': 'removal of AI attribution', 'pre-push': 'protected-branch check' };

// A repository can point core.hooksPath at its own directory (repository, worktree or included config); git then
// skips the global hooks directory, and only git >= 2.54 still runs the L0 hooks, from the config (D16). Returns null
// when they run or cwd is not in a repository, otherwise the directory in use and the L0 hooks that nothing calls.
export function skippedL0Hooks(cwd, l0Hooks = path.join(HERE, 'git-hooks'), env = GIT_ENV) {
  const r = gitSync(['-C', cwd, 'rev-parse', '--git-path', 'hooks'], { env });
  if (r.status !== 0) return null;
  const shown = r.stdout.trim();
  const dir = path.resolve(cwd, shown);
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  if (real(dir) === real(l0Hooks)) return null;
  const reachesL0 = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8').includes('.agent-harness/git-hooks/_dispatch.sh'); } catch { return false; } };
  const inConfig = (name) => { const l = gitSync(['-C', cwd, 'hook', 'list', name], { env }); return l.status === 0 && l.stdout.split('\n').includes(`agent-harness-${name}`); };
  const skipped = Object.keys(L0_HOOKS).filter((name) => !reachesL0(name) && !inConfig(name));
  return skipped.length ? { dir: shown, list: skipped.map((name) => `${name} (${L0_HOOKS[name]})`).join(', ') } : null;
}

function audit(home, entry) {
  try {
    const dir = path.join(HERE, 'audit');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'commands.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* auditing must never break the main flow */ }
}

const readStdin = () => new Promise((res) => { let d = ''; process.stdin.on('data', (c) => (d += c)); process.stdin.on('end', () => res(d)); });

const askClaude = (reason) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[agent-harness L0] ${reason}` } }));

// Decides about one tool call. Throws when it cannot decide.
async function checkToolCall() {
  const policy = loadPolicy();
  const input = JSON.parse(await readStdin());
  const tool = input.tool_name;
  if (!tool) throw new Error('the hook input names no tool');
  const ti = input.tool_input || {};
  let r;
  if (/^(Bash|PowerShell)$/.test(tool)) {
    const command = ti.command ?? '';
    if (typeof command !== 'string') throw new Error('the command is not text');
    r = evaluate(command, policy, { cwd: input.cwd });
  } else if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) r = evaluateFileWrite(ti.file_path || ti.notebook_path, policy);
  else return;
  if (r.decision !== 'allow') audit(os.homedir(), { agent: 'claude', session: input.session_id, tool, command: ti.command, file: ti.file_path, decision: r.decision, rule: r.rule.id });
  if (r.decision === 'deny') {
    process.stderr.write(`[agent-harness L0] BLOCKED (${r.rule.id}): ${r.rule.reason.replace(/\.$/, '')}. Do not try to work around this; tell the user if it is truly needed.\n`);
    process.exit(2);
  }
  if (r.decision === 'ask') askClaude(`${r.rule.reason} (${r.rule.id})`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === '--hook' && args[1] === 'claude') {
    // Claude Code runs the call when a hook ends with an error, so an error here has to ask. The installer registers
    // the hook with onFailure "block" for the errors that happen before this point.
    try { await checkToolCall(); } catch (e) {
      const why = String(e?.message ?? e).split('\n')[0].slice(0, 200);
      audit(os.homedir(), { agent: 'claude', decision: 'ask', rule: 'guard-error', error: why });
      askClaude(`The guard failed, so this call was not checked: ${why}. Approve it only if you know what it does, and run "node l0/install.mjs --doctor" in agent-harness (guard-error)`);
    }
    process.exit(0);
  }

  const policy = loadPolicy();

  if (args[0] === '--session-start') {
    const input = JSON.parse((await readStdin()) || '{}');
    const cwd = input.cwd || process.cwd();
    const notes = policy.local.warnings.map((w) => `${w}. Tell the user; do not edit the file yourself.`);
    const b = remoteAllowed(cwd, policy);
    if (b.hasRemote && !b.allowed) {
      notes.push('The origin remote of this repository is not in the personal allowlist. Before reading or changing code, ask the user to confirm that this codebase may be processed by this agent (data boundary, AGT-005).');
    }
    if (b.exemptions?.length) {
      const branches = [...new Set(b.exemptions.flatMap((e) => e.branches))].join(', ');
      notes.push(`The user pushes directly to ${branches} in this repository (exemption in policy.local.json). When the user asks for it you may commit there, but never push to it yourself: leave the push to the user.`);
    }
    const skipped = skippedL0Hooks(cwd);
    if (skipped) {
      notes.push(`This repository runs its git hooks from "${skipped.dir}", so these L0 hooks do not run here: ${skipped.list}. Tell the user once, and check staged changes for secrets yourself before you commit. The project is not at fault: do not change its hooks or the git configuration.`);
    }
    if (notes.length) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext:
        notes.map((n) => `[agent-harness L0] ${n}`).join('\n') } }));
    }
    process.exit(0);
  }

  if (args[0] === '--pre-push-exempt') {
    const listed = exemptionsFor(args[1] ?? '', policy.local).filter((e) => e.branches.includes(args[2]));
    const active = listed.some((e) => !isExpired(e));
    if (listed.length && !active) process.stderr.write(`agent-harness L0: the exemption for '${args[2]}' in policy.local.json expired on ${listed.map((e) => e.expires).sort().pop()}.\n`);
    process.exit(active ? 0 : 1);
  }

  const i = args.indexOf('--cmd');
  if (i === -1) { console.error('Usage: guard.mjs --hook claude | --session-start claude | --pre-push-exempt <url> <branch> | --cmd "<command>" [--cwd <dir>]'); process.exit(64); }
  const c = args.indexOf('--cwd');
  const cmd = args.slice(i + 1, c > i ? c : undefined).join(' ');
  const r = evaluate(cmd, policy, { cwd: c > -1 ? args[c + 1] : process.cwd() });
  console.log(r.decision === 'allow' ? 'allow' : `${r.decision}: ${r.rule.reason} (${r.rule.id})`);
  process.exit({ allow: 0, deny: 2, ask: 3 }[r.decision]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
