// Shared helpers: load harness and stack configuration.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

export function loadHarness() {
  const h = readJson('.agents/harness.json');
  const profileName = process.env.HARNESS_PROFILE || h.profile;
  const profile = h.profiles?.[profileName];
  if (!profile) throw new Error(`Profile "${profileName}" not found in .agents/harness.json`);
  const stacks = [...new Set(['core', ...(h.stacks || [])])];
  for (const s of stacks) {
    if (!fs.existsSync(path.join(ROOT, 'stacks', s, 'stack.json'))) {
      throw new Error(`Stack "${s}" has no stacks/${s}/stack.json`);
    }
  }
  return { ...h, profileName, profileCfg: profile, stacks };
}

export function loadStack(name) {
  const stack = readJson(`stacks/${name}/stack.json`);
  const fragPath = path.join(ROOT, 'stacks', name, 'AGENTS.fragment.md');
  stack.fragment = fs.existsSync(fragPath) ? fs.readFileSync(fragPath, 'utf8').trim() : '';
  return stack;
}

export function compileRules(h) {
  return (h.commands?.rules || []).map((r) => ({ ...r, re: new RegExp(r.regex, 'i') }));
}
