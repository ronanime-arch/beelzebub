#!/usr/bin/env node
// Prints the sections of modes/_custom.md that are needed in EVERY session, not
// only inside a mode. SKILL.md loads _custom.md in full, but only when a mode
// runs — in a session without one (a status edit, a question, one-off file work)
// the rules were never read at all. This script hangs off the SessionStart hook.
//
// Single source: modes/_custom.md. Nothing is duplicated here, a slice is printed.
// Change what appears by editing SECTIONS below.
//
// Sections chosen by weight: these four are ~10.8 KB of a 33.5 KB file. The rest
// only applies inside a mode, where _custom.md is loaded anyway.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECTIONS = [
  'House Rules',
  'Message Discipline',
  'Output Preferences',
  'Off-Limits',
];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = join(root, 'modes', '_custom.md');

let text;
try {
  text = readFileSync(file, 'utf8');
} catch {
  process.exit(0); // no file — the hook stays silent
}

const wanted = (heading) => SECTIONS.some((s) => heading.includes(s));

const out = [];
let keep = false;
for (const line of text.split(/\r?\n/)) {
  if (line.startsWith('## ')) keep = wanted(line.slice(3));
  if (keep) out.push(line);
}

if (!out.length) process.exit(0);

const body = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
process.stdout.write(
  `Rules from modes/_custom.md that apply in any session (full file: ${file}):\n\n${body}\n`
);
