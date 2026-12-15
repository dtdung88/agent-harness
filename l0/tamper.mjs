// Structural checks for the rules with "check" in policy.json: find out what a command does, so that reading or
// mentioning a protected setting stays free. Used by guard.mjs.
//
// This is not a full shell. Only commands known to treat their arguments as data are exempt from text matching.
// Everything else (unknown commands, code for an interpreter, text that cannot be parsed) is returned as "opaque",
// and the guard matches it with the rule's broad regex. As with every client-side check, indirect execution can
// still get around it (D2).
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------- parsing
const newCommand = () => ({ env: [], words: [], writes: [], stdin: [] });

// Index just after the ")" that closes a substitution starting at i (the first character inside it).
function closeParen(s, i) {
  for (let depth = 1; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') i++;
    else if (c === "'") { i = s.indexOf("'", i + 1); if (i < 0) break; }
    else if (c === '"') { for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; }
    else if (s.startsWith('<<', i) && s[i + 2] !== '<') { // a heredoc body may hold unbalanced quotes: $(cat <<'EOF' ...)
      const m = s.slice(i).match(/^<<-?\s*(['"]?)([\w.-]+)\1[^\n]*\n(?:[\s\S]*?\n)??[\t]*\2(?=\r?\n|\)|$)/);
      i += m ? m[0].length - 1 : 1;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  throw new Error('unbalanced parenthesis');
}

// Commands inside $(...) and `...` run even within double quotes and unquoted heredocs.
function substitutionAt(s, i, out) {
  if (s.startsWith('$(', i)) { const end = closeParen(s, i + 2); parseInto(s.slice(i + 2, end - 1), out); return end; }
  const end = s[i] === '`' ? s.indexOf('`', i + 1) : -1;
  if (end > 0) { parseInto(s.slice(i + 1, end), out); return end + 1; }
  return 0;
}

function tokenize(s, out) {
  let cmd = newCommand(), word = null, quoted = false, redirect = null, i = 0;
  const heredocs = [];
  const add = (t) => { word = (word ?? '') + t; };
  const endWord = () => {
    if (word === null) return;
    if (redirect === 'write') cmd.writes.push(word);
    else if (redirect === 'dup') { if (!/^(\d+|-)$/.test(word)) cmd.writes.push(word); }
    else if (redirect === 'herestring') cmd.stdin.push(word);
    else if (redirect?.heredoc) heredocs.push({ cmd, delimiter: word, raw: quoted, strip: redirect.strip });
    else if (redirect === null) {
      const m = !cmd.words.length && word.match(/^([A-Za-z_]\w*)\+?=([\s\S]*)$/);
      if (m) cmd.env.push([m[1], m[2]]); else cmd.words.push(word);
    }
    word = null; quoted = false; redirect = null;
  };
  const endCommand = () => {
    endWord();
    if (cmd.words.length || cmd.env.length || cmd.writes.length) out.commands.push(cmd);
    cmd = newCommand(); redirect = null;
  };
  while (i < s.length) {
    const c = s[i];
    const sub = substitutionAt(s, i, out);
    if (sub) { add('$()'); i = sub; continue; }
    if (c === '\\') {
      if (s[i + 1] === '\n') { i += 2; continue; }
      // Keep the backslash before path characters, so that Windows paths survive.
      add(/[\w.]/.test(s[i + 1] ?? '') ? c : (s[i + 1] ?? '')); i += /[\w.]/.test(s[i + 1] ?? '') ? 1 : 2;
    } else if (c === "'" || s.startsWith("$'", i)) {
      let end = i + (c === "'" ? 1 : 2); const from = end;
      while (end < s.length && s[end] !== "'") end += c === '$' && s[end] === '\\' ? 2 : 1;
      if (end >= s.length) throw new Error('unterminated quote');
      add(s.slice(from, end)); quoted = true; i = end + 1;
    } else if (c === '"') {
      add(''); quoted = true; i++;
      while (s[i] !== '"') {
        if (i >= s.length) throw new Error('unterminated quote');
        const inner = substitutionAt(s, i, out);
        if (inner) { add('$()'); i = inner; }
        else if (s[i] === '\\' && '"\\$`'.includes(s[i + 1])) { add(s[i + 1]); i += 2; }
        else add(s[i++]);
      }
      i++;
    } else if (c === '#' && word === null) {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '\n') {
      endCommand(); i++;
      for (const h of heredocs.splice(0)) {
        const body = [];
        while (i < s.length) {
          const eol = s.indexOf('\n', i) < 0 ? s.length : s.indexOf('\n', i);
          const line = s.slice(i, eol).replace(/\r$/, '');
          i = eol + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delimiter) break;
          body.push(line);
        }
        const text = body.join('\n');
        h.cmd.stdin.push(text);
        if (!h.raw) for (let j = 0; j < text.length;) j = text[j] === '\\' ? j + 2 : substitutionAt(text, j, out) || j + 1;
      }
    } else if (/\s/.test(c)) { endWord(); i++; }
    else if (c === '>' || c === '<' || s.startsWith('&>', i)) {
      if (c !== '&' && /^\d+$/.test(word ?? '') && !quoted) word = null; // file descriptor
      endWord();
      const op = s.slice(i).match(/^(?:&>>?|>>|>\||>&|>|<<<|<<-?|<>|<&|<)/)[0];
      i += op.length;
      redirect = op === '>&' || op === '<&' ? 'dup' : op === '<<<' ? 'herestring' : op.startsWith('<<') ? { heredoc: true, strip: op === '<<-' }
        : op === '<' ? 'read' : 'write';
      if (s[i] === '(') { // process substitution: <(...) or >(...)
        const end = closeParen(s, i + 1);
        parseInto(s.slice(i + 1, end - 1), out);
        i = end; redirect = null;
      }
    } else if (';|&()'.includes(c)) { endCommand(); i++; }
    else { add(c); i++; }
  }
  endCommand();
}

function parseInto(text, out) {
  const before = out.commands.length;
  try { tokenize(text, out); } catch { out.commands.length = before; out.opaque.push(text); }
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time']);
// Commands that run another command, with their single-letter options that take a separate value.
const WRAPPERS = { sudo: 'ugCDhpRTU', doas: 'uC', env: 'uC', nohup: '', command: '', exec: 'a', builtin: '', nice: 'n', ionice: 'cnp',
  timeout: 'sk', stdbuf: 'ioe', setsid: '', xargs: 'InPLsdaE' };
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);
const INTERPRETERS = /^(python[\d.]*|node|deno|bun|perl|ruby|php)$/;
const WRITES_ALL_ARGS = new Set(['rm', 'unlink', 'rmdir', 'shred', 'truncate', 'touch', 'chmod', 'chown', 'chgrp', 'mkdir', 'mv', 'tee', 'sponge',
  'del', 'erase', 'rd', 'ri', 'move', 'mi', 'ren', 'rni', 'ni', 'remove-item', 'move-item', 'rename-item', 'new-item', 'set-content',
  'add-content', 'clear-content', 'out-file', 'tee-object']);
const WRITES_LAST_ARG = new Set(['cp', 'ln', 'install', 'rsync', 'scp', 'copy', 'cpi', 'copy-item']);
// Commands whose arguments are data: reading or printing a protected name is harmless.
const READS = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ls', 'tree', 'stat', 'file', 'wc',
  'sort', 'uniq', 'cut', 'tr', 'nl', 'tac', 'column', 'diff', 'cmp', 'comm', 'echo', 'printf', 'test', '[', '[[', 'true', 'false', ':', 'jq', 'yq',
  'which', 'type', 'readlink', 'realpath', 'dirname', 'basename', 'du', 'sha256sum', 'md5sum', 'xxd', 'od', 'strings', 'gh', 'get-content', 'gc',
  'select-string', 'sls', 'write-output', 'write-host', 'test-path', 'get-childitem', 'gci', 'dir']);
const CHANGES_DIR = new Set(['cd', 'pushd', 'set-location', 'sl']);
const SETS_VARS = new Set(['export', 'declare', 'typeset', 'readonly', 'local', 'set', 'setx', 'set-item']);
const STRUCTURED = new Set([...WRITES_ALL_ARGS, ...WRITES_LAST_ARG, ...READS, ...CHANGES_DIR, ...SETS_VARS, ...SHELLS, 'git', 'sed', 'dd', 'find']);
const GIT_RUNS_COMMANDS = new Set(['submodule', 'rebase', 'bisect', 'filter-branch', 'for-each-repo', 'difftool', 'mergetool']);
const SHELL_STARTUP_FILE = /(^|[\\/])\.?(bashrc|bash_profile|bash_login|bash_aliases|profile|zshrc|zshenv|zprofile|envrc|config\.fish)$/;

// Text of a command that has to be matched by the broad regex, because its arguments may be run or kept for later.
function opaqueText({ verb, args, words, stdin, writes }, whole) {
  const text = [...words, ...stdin].join('\n').replace(/\n/g, ' ');
  if (verb === null) return [];
  if (INTERPRETERS.test(verb)) return [...stdin, ...args.filter((_, i) => /^(-\w*[cepr]|--eval|--print)$/.test(args[i - 1] ?? ''))];
  if (SHELLS.has(verb)) return stdin.length || args.some((a) => !a.startsWith('-')) ? [] : [whole]; // reads its script from a pipe
  if (/^\$env:/.test(verb)) return [];
  if (verb.startsWith('$')) return [whole]; // the command itself comes from a variable
  if (!STRUCTURED.has(verb) || (verb === 'printf' && args[0] === '-v')) return [text];
  if (verb === 'git' && args.some((a) => GIT_RUNS_COMMANDS.has(a) || /^alias\./i.test(a))) return [text];
  return writes.some((w) => SHELL_STARTUP_FILE.test(w)) ? [text] : [];
}

// Resolve keywords and wrappers: "then sudo -u root /bin/rm x" → verb "rm", args ["x"].
function resolveVerb(cmd) {
  const words = [...cmd.words], env = [...cmd.env];
  for (;;) {
    const w = words.shift();
    if (w === undefined) return { ...cmd, env, verb: null, args: [] };
    if (KEYWORDS.has(w)) continue;
    const a = w.match(/^([A-Za-z_]\w*)=([\s\S]*)$/);
    if (a) { env.push([a[1], a[2]]); continue; }
    const verb = w.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
    if (!Object.hasOwn(WRAPPERS, verb)) return { ...cmd, env, verb, args: words };
    while (words[0]?.startsWith('-')) {
      const o = words.shift();
      if (o.length === 2 && WRAPPERS[verb].includes(o[1])) words.shift();
    }
    if (verb === 'timeout') words.shift();
    if (verb === 'xargs') words.push('$(stdin)'); // at least one more argument arrives from the pipe
  }
}

// Flat list of simple commands in execution order, including those inside "bash -c", eval and substitutions.
export function parseShell(text, depth = 0) {
  const raw = { commands: [], opaque: [] };
  parseInto(text, raw);
  const result = { commands: [], opaque: raw.opaque };
  for (const cmd of raw.commands.map(resolveVerb)) {
    result.commands.push(cmd);
    const nested = [];
    const codeAfter = (re) => cmd.args.filter((_, i) => i > 0 && re.test(cmd.args[i - 1]));
    if (SHELLS.has(cmd.verb)) nested.push(...codeAfter(/^(-\w*c|-command|\/c)$/i), ...cmd.stdin);
    if (cmd.verb === 'eval' || cmd.verb === 'iex' || cmd.verb === 'invoke-expression') nested.push(cmd.args.join(' '));
    result.opaque.push(...opaqueText(cmd, text));
    for (const code of nested) {
      if (depth >= 5) { result.opaque.push(code); continue; }
      const inner = parseShell(code, depth + 1);
      result.commands.push(...inner.commands);
      result.opaque.push(...inner.opaque);
    }
  }
  return result;
}

// ---------------------------------------------------------------- what a command writes
function writtenPaths(verb, args) {
  const plain = args.filter((a) => !a.startsWith('-'));
  if (WRITES_ALL_ARGS.has(verb)) return plain;
  if (WRITES_LAST_ARG.has(verb)) {
    const named = args.flatMap((a, i) => (/^(-t|--target-directory|-destination)$/i.test(a) ? [args[i + 1] ?? ''] : a.match(/^--target-directory=(.*)$/)?.slice(1) ?? []));
    return named.length ? named : plain.length > 1 ? plain.slice(-1) : ['.'];
  }
  if ((verb === 'sed' && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) || (verb === 'perl' && args.some((a) => /^-[a-z]*i/.test(a)))) {
    const isScriptOpt = (a) => /^(-[a-zA-Z]*[ef]|--expression|--file)$/.test(a ?? '');
    const files = args.filter((a, i) => a && !a.startsWith('-') && !isScriptOpt(args[i - 1]));
    return args.some((a) => isScriptOpt(a) || /^--(expression|file)=/.test(a)) ? files : files.slice(1);
  }
  if (verb === 'dd') return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
  if (verb === 'find') {
    const firstTest = args.findIndex((a) => /^[-(!]/.test(a));
    const roots = firstTest < 0 ? args : args.slice(0, firstTest);
    const exec = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    const sub = exec < 0 ? [] : args.slice(exec + 1).filter((a) => a !== ';' && a !== '+');
    const written = sub.length ? writtenPaths(path.basename(sub[0]), sub.slice(1)) : [];
    const valueOf = (re) => args.filter((_, i) => re.test(args[i - 1] ?? ''));
    const paths = valueOf(/^-i?(path|wholename)$/), names = valueOf(/^-i?name$/);
    const found = [...roots, ...paths, ...roots.flatMap((r) => (names.length ? names : paths.length ? [] : ['*']).map((n) => `${r}/${n}`))];
    return [...(args.includes('-delete') ? found : []), ...written.flatMap((p) => (p.includes('{}') ? found : [p]))];
  }
  return [];
}

const REMOVES = new Set(['rm', 'rmdir', 'unlink', 'shred', 'del', 'erase', 'rd', 'ri', 'remove-item']);
const MOVES = new Set(['mv', 'move', 'mi', 'ren', 'rni', 'move-item', 'rename-item']);

// Effects on whole directories: paths that disappear, directories filled with unknown names ("cp -r x/. dir"),
// and files created inside a destination directory ("cp a.json dir" → dir/a.json, or a glob such as dir/*.json).
function directoryEffects(verb, args) {
  const plain = args.filter((a) => !a.startsWith('-'));
  if (REMOVES.has(verb)) return { removed: plain, filled: [], inside: [] };
  if (!MOVES.has(verb) && !WRITES_LAST_ARG.has(verb)) return { removed: [], filled: [], inside: [] };
  const target = writtenPaths(MOVES.has(verb) ? 'cp' : verb, args)[0];
  const sources = plain.filter((a) => a !== target);
  const unknown = sources.some((a) => /(^|[\\/])\.$/.test(a) || (verb === 'rsync' && /[\\/]$/.test(a)));
  return {
    removed: MOVES.has(verb) ? sources : [],
    filled: unknown ? [target] : [],
    inside: sources.map((a) => `${target}/${a.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}`),
  };
}

// Can the glob in the last part of "pattern" name the file, or a directory above it? As in a shell, "*" skips dotfiles.
function globReaches(pattern, file) {
  const slash = pattern.lastIndexOf('/');
  const dir = pattern.slice(0, slash + 1), glob = pattern.slice(slash + 1);
  if (!/[*?]/.test(glob) || !file.startsWith(dir)) return false;
  const name = file.slice(dir.length).split('/')[0];
  if (name.startsWith('.') && !glob.startsWith('.')) return false;
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(name);
}

function resolvePath(p, cwd, home) {
  const expanded = p.replace(/^(~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?=$|[\\/])/i, () => home);
  return path.resolve(cwd, expanded).replace(/\\/g, '/');
}

// Calls visit(command, writtenPaths, resolve) for every command, following "cd".
function walk(commands, { cwd, home }, visit) {
  let dir = cwd || process.cwd();
  for (const c of commands) {
    if (CHANGES_DIR.has(c.verb)) { dir = resolvePath(c.args.find((a) => !a.startsWith('-')) ?? '~', dir, home); continue; }
    const resolve = (p) => resolvePath(p, dir, home);
    visit(c, [...c.writes, ...writtenPaths(c.verb, c.args)].map(resolve), resolve);
  }
}

// ---------------------------------------------------------------- git configuration
export function isGitConfigFile(file, home = os.homedir()) {
  const p = file.replace(/\\/g, '/').toLowerCase();
  const h = home.replace(/\\/g, '/').toLowerCase();
  return p === `${h}/.gitconfig` || p === `${h}/.config/git/config` || p === '/etc/gitconfig'
    || /(^|\/)\.git\/((modules|worktrees)\/.+\/)?config(\.worktree)?$/.test(p);
}

const L0_EVENTS = ['pre-commit', 'commit-msg', 'pre-push'];
const strictest = (...d) => (d.includes('deny') ? 'deny' : d.includes('ask') ? 'ask' : null);

function keyDecision(key) {
  const k = (key ?? '').toLowerCase();
  if (k === 'core.hookspath') return 'deny';
  if (!k.startsWith('hook.')) return null;
  const name = k.slice('hook.'.length, Math.max(k.lastIndexOf('.'), 'hook.'.length));
  return name.startsWith('agent-harness-') || (L0_EVENTS.includes(name) && k.endsWith('.enabled')) ? 'deny' : 'ask';
}
function sectionDecision(section) {
  const s = (section ?? '').toLowerCase();
  if (s === 'core' || s.startsWith('hook.agent-harness-') || L0_EVENTS.some((e) => s === `hook.${e}`)) return 'deny';
  return s === 'hook' || s.startsWith('hook.') ? 'ask' : null;
}

const CONFIG_VALUE_OPTS = new Set(['-f', '--file', '--blob', '-t', '--type', '--default', '--comment', '--value', '--url']);

// Decision for "git config <args>"; null for reads and unrelated keys.
function configDecision(args) {
  const names = [], flags = [];
  for (let i = 0; i < args.length; i++) {
    if (CONFIG_VALUE_OPTS.has(args[i])) i++;
    else (args[i].startsWith('-') ? flags : names).push(args[i]);
  }
  const has = (re) => flags.some((f) => re.test(f));
  const sub = /^(list|get|set|unset|rename-section|remove-section|edit)$/.test(args[0] ?? '') ? names.shift() : null;
  if (sub === 'list' || sub === 'get' || has(/^(--get.*|--list|-l)$/)) return null;
  if (sub === 'edit' || has(/^(--edit|-e)$/)) return 'ask';
  if (/-section$/.test(sub ?? '') || has(/^--(rename|remove)-section$/)) return strictest(...names.map(sectionDecision));
  const writes = sub || has(/^--(unset|unset-all|add|replace-all)$/) || names.length > 1;
  return writes ? keyDecision(names[0]) : null;
}

// Subcommands that run none of the L0 hooks. Overriding the config for them bypasses nothing; an unknown name may be an alias.
const NO_L0_HOOK = new Set(['add', 'archive', 'blame', 'branch', 'cat-file', 'check-ignore', 'checkout', 'clean', 'clone', 'config', 'describe',
  'diff', 'fetch', 'for-each-ref', 'grep', 'help', 'hook', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge-base', 'reflog', 'remote',
  'reset', 'restore', 'rev-list', 'rev-parse', 'shortlog', 'show', 'show-ref', 'stash', 'status', 'switch', 'symbolic-ref', 'tag', 'update-index',
  'update-ref', 'version', 'worktree']);
const GIT_VALUE_OPTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);

// "git -C dir -c k=v push origin x" → sub "push", rest ["origin", "x"], overrides ["k=v"]
function gitSubcommand(args) {
  const overrides = [];
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (args[i] === '-c' || args[i] === '--config-env') overrides.push(args[++i] ?? '');
    else if (args[i].startsWith('--config-env=')) overrides.push(args[i].slice('--config-env='.length));
    else if (GIT_VALUE_OPTS.has(args[i])) i++;
  }
  return { sub: args[i], rest: args.slice(i + 1), overrides };
}

function gitDecision(args, env) {
  const { sub, rest, overrides } = gitSubcommand(args);
  const found = [];
  if (sub === 'config') found.push(configDecision(rest));
  if (sub === 'clone') { // stored in the new repository
    rest.forEach((a, n) => { if (a === '-c' || a === '--config') found.push(keyDecision(rest[n + 1]?.split('=')[0])); else if (a.startsWith('--config=')) found.push(keyDecision(a.split('=')[1])); });
  }
  if (sub && !NO_L0_HOOK.has(sub)) {
    found.push(...overrides.map((o) => keyDecision(o.split('=')[0])));
    for (const [name, value] of env) {
      if (name === 'GIT_CONFIG_GLOBAL') found.push('deny');
      if (/^GIT_CONFIG_KEY_\d+$/.test(name)) found.push(keyDecision(value));
      if (name === 'GIT_CONFIG_PARAMETERS') found.push(...[...value.matchAll(/[\w-]+(?:\.[\w-]+)+/g)].map((m) => keyDecision(m[0])));
    }
  }
  return strictest(...found);
}

// Variables a command assigns for the commands after it.
function exportedVars({ verb, args, env }) {
  if (verb === null) return env;
  const ps = [verb, ...args].join(' ').match(/^\$env:(\w+)\s*=\s*(.*)$/i);
  if (ps) return [[ps[1].toUpperCase(), ps[2]]];
  if (verb === 'setx' && args.length) return [[args[0], args[1] ?? '']];
  if (verb === 'set-item' || verb === 'new-item') return args.filter((a) => /^env:/i.test(a)).map((a) => [a.slice(4).toUpperCase(), '']);
  if (!SETS_VARS.has(verb)) return [];
  return args.map((a) => a.match(/^(\w+)=([\s\S]*)$/)).filter(Boolean).map((m) => [m[1], m[2]]);
}

// ---------------------------------------------------------------- rules
// Each check returns null, or { decision: 'deny' | 'ask', reason? }.
export const TAMPER_CHECKS = {
  'hook-tamper'(commands, ctx) {
    let decision = null;
    const exported = [];
    walk(commands, ctx, (c, written) => {
      const vars = exportedVars(c);
      exported.push(...vars);
      if ([...c.env, ...vars].some(([n]) => /^HARNESS_ALLOW_(PROTECTED|FORCE)_PUSH$/.test(n))) decision = 'deny';
      if (written.some((p) => isGitConfigFile(p, ctx.home))) decision = 'deny';
      if (c.verb === 'git') decision = strictest(decision, gitDecision(c.args, [...exported, ...c.env]));
    });
    return decision && { decision, ...(decision === 'ask' && { reason: 'Changing git hook configuration (AGT-002)' }) };
  },
  // A push leaves the machine (D14). A dry run changes nothing.
  'git-push'(commands) {
    const pushes = commands.some((c) => {
      if (c.verb !== 'git') return false;
      const { sub, rest } = gitSubcommand(c.args);
      const pushing = sub === 'push' || sub === 'send-pack' || (sub === 'subtree' && rest.includes('push'));
      return pushing && !rest.some((a) => a === '--dry-run' || a === '-n');
    });
    return pushes ? { decision: 'ask' } : null;
  },
  'harness-tamper'(commands, ctx) {
    let hit = false;
    walk(commands, ctx, (_, written) => { hit ||= written.some((p) => /(^|\/)\.agent-harness([/*?]|$)/i.test(p)); });
    return hit ? { decision: 'deny' } : null;
  },
  // Same list as the Edit/Write tools: protected_files.home_relative.
  'protected-files'(commands, ctx) {
    let decision = null;
    const files = ctx.protectedFiles.map((f) => resolvePath(f, ctx.home, ctx.home).toLowerCase());
    walk(commands, ctx, (c, written, resolve) => {
      const { removed, filled, inside } = directoryEffects(c.verb, c.args);
      const lower = (paths) => paths.map((p) => resolve(p).toLowerCase());
      const within = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, '')}/`);
      const direct = [...written.map((p) => p.toLowerCase()), ...lower(inside)].some((p) => files.some((f) => within(p, f)))
        || written.some((p) => files.some((f) => globReaches(p.toLowerCase(), f)));
      const parentGone = lower(removed).some((p) => files.some((f) => within(f, p)));
      const maybe = lower(filled).some((p) => files.some((f) => within(f, p))) || lower(inside).some((p) => files.some((f) => globReaches(p, f)));
      decision = strictest(decision, direct || parentGone ? 'deny' : null, maybe ? 'ask' : null);
    });
    return decision && { decision, ...(decision === 'ask' && { reason: 'Copying into a directory that holds agent configuration; it may overwrite it' }) };
  },
};
