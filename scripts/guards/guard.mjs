#!/usr/bin/env node
// Vendor-neutral guard: checks a shell command against .agents/harness.json and writes an audit log.
//   node scripts/guards/guard.mjs --cmd "kubectl delete pod x"     # exit 0 allow | 2 deny | 3 ask
//   node scripts/guards/guard.mjs --hook claude                     # read a PreToolUse JSON payload from stdin
// Agents without hooks (or with a different hook format) are still covered by sandbox + git hooks + CI.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, loadHarness, compileRules } from '../lib/harness.mjs';
import { commandText, parseShell, TAMPER_CHECKS } from '../../l0/tamper.mjs';

export function evaluate(command, rules) {
  // Only commands that really run count, not text that mentions them. The regexes decide for opaque text: unknown
  // commands, interpreter code, and text that could not be parsed.
  const shell = parseShell(command);
  const texts = shell.opaque.flatMap((t) => [t, ...t.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter(Boolean)]);
  const matches = (r) => texts.some((t) => r.re.test(t))
    || (r.check && TAMPER_CHECKS[r.check](shell.commands))
    || (r.commands && shell.commands.some((c) => r.commands.includes(c.verb) && r.re.test(commandText(c))));
  let ask = null;
  for (const r of rules) {
    if (!matches(r)) continue;
    if (r.action === 'deny') return { decision: 'deny', rule: r };
    ask ??= { decision: 'ask', rule: r };
  }
  return ask || { decision: 'allow' };
}

function audit(entry) {
  try {
    const dir = path.join(ROOT, '.agents/audit');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'commands.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* auditing must never break the main flow */ }
}

const readStdin = () => new Promise((res) => { let d = ''; process.stdin.on('data', (c) => (d += c)); process.stdin.on('end', () => res(d)); });
const askClaude = (reason) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[harness guard] ${reason}` } }));

// Decides about one tool call. Throws when it cannot decide.
async function checkToolCall() {
  const rules = compileRules(loadHarness());
  const input = JSON.parse(await readStdin());
  const cmd = input.tool_input?.command ?? '';
  if (typeof cmd !== 'string') throw new Error('the command is not text');
  const r = evaluate(cmd, rules);
  audit({ agent: 'claude', session: input.session_id, command: cmd, decision: r.decision, rule: r.rule?.id });
  if (r.decision === 'deny') {
    process.stderr.write(`[harness guard] BLOCKED (${r.rule.id}): ${r.rule.reason}. Do not try to work around this; tell the user if it is truly needed.\n`);
    process.exit(2);
  }
  if (r.decision === 'ask') askClaude(`${r.rule.reason} (${r.rule.id})`);
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--hook') && args[args.indexOf('--hook') + 1] === 'claude') {
    // Claude Code runs the call when a hook ends with an error, so an error here has to ask. The generated settings
    // use onFailure "block" for the errors that happen before this point.
    try { await checkToolCall(); } catch (e) {
      const why = String(e?.message ?? e).split('\n')[0].slice(0, 200);
      audit({ agent: 'claude', decision: 'ask', rule: 'guard-error', error: why });
      askClaude(`The guard failed, so this call was not checked: ${why}. Approve it only if you know what it does (guard-error)`);
    }
    process.exit(0);
  }

  const rules = compileRules(loadHarness());
  const i = args.indexOf('--cmd');
  if (i === -1) { console.error('Usage: guard.mjs --cmd "<command>" | --hook claude'); process.exit(64); }
  const cmd = args.slice(i + 1).join(' ');
  const r = evaluate(cmd, rules);
  audit({ agent: process.env.HARNESS_AGENT || 'cli', command: cmd, decision: r.decision, rule: r.rule?.id });
  console.log(r.decision === 'allow' ? 'allow' : `${r.decision}: ${r.rule.reason} (${r.rule.id})`);
  process.exit({ allow: 0, deny: 2, ask: 3 }[r.decision]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
