#!/usr/bin/env node
/**
 * queue-brief.mjs — slice of the queue by TEER and archetype, without hand-grepping.
 *
 * Why this exists: 72 new postings were once grouped in a report by the wording of their
 * titles — "dispatch and logistics", "warehouse and supply" — and presented as candidates.
 * Reading the NOC afterwards showed that of 16 "dispatchers" only 7 counted, and of 12
 * "warehouse" roles exactly one: `clerk` is TEER 4 while `coordinator` is TEER 3, and the
 * title alone cannot tell those two groups apart. Counting by name does not work.
 *
 * The mapping table is NOT duplicated here: it is read from `modes/_profile.md` (the
 * "Title families" section), which is the source of truth. Edit the table and the output
 * changes with it — there is nowhere for a discrepancy to come from.
 *
 * Every output row carries WHERE its TEER came from:
 *   `table`     — exact match against a family in _profile.md; this is a fact.
 *   `heuristic` — the clerk/coordinator/supervisor mnemonic; this is a GUESS, verify it
 *                 against Job Bank before any decision.
 *   `none`      — unclassified, and never silently discarded.
 *
 * Read-only. Writes nothing without --out, changes no queue row, rules nothing out.
 *
 * Usage:
 *   node scripts/queue-brief.mjs
 *   node scripts/queue-brief.mjs --teer 2,3        # only the postings that count
 *   node scripts/queue-brief.mjs --json
 *   node scripts/queue-brief.mjs --out output/queue-brief.md
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const asJson = args.includes('--json');
const teerFilter = flag('teer') ? new Set(flag('teer').split(',').map((s) => Number(s.trim()))) : null;

/** Family table from modes/_profile.md. Single source — never copied in here. */
function loadFamilies() {
  const p = path.join(ROOT, 'modes/_profile.md');
  const md = fs.readFileSync(p, 'utf8');
  const families = [];
  // Cell shaped like: "purchasing clerk · supply clerk → **14403 · TEER 4**"
  for (const m of md.matchAll(/([^|→\n]+?)→\s*\*\*(\d{5})\s*·\s*TEER\s*(\d)\*\*/g)) {
    const titles = m[1]
      .replace(/\*\*/g, '')
      .split('·')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s.length > 3);
    for (const t of titles) families.push({ title: t, noc: m[2], teer: Number(m[3]) });
  }
  return families;
}

// The mnemonic from _profile.md. A guess and nothing more — labelled as such and never
// used to reject: an undetermined NOC is no reason to skip a posting
// (modes/_profile.md → «Uncertain NOC is not a reason to skip»).
const HEURISTIC = [
  [/\bsupervisor\b|\bsupervisory\b/i, null, 2, 'supervisor → usually TEER 2'],
  [/\bcoordinator\b/i, null, 3, 'coordinator → usually TEER 3'],
  [/\bclerk\b/i, null, 4, 'clerk → usually TEER 4'],
  [/\bmanager\b|\bdirector\b|\bhead of\b/i, null, 0, 'manager → often TEER 0-1, needs CLB 7'],
  [/\bassociate\b|\bhelper\b|\bworker\b|\bhandler\b|\bpicker\b|\bcashier\b/i, null, 5, 'hands-on title → usually TEER 4-5'],
];

function classify(role, families) {
  const r = String(role || '').toLowerCase();
  // Exact family. Longest match wins: "inventory control clerk" must beat "inventory
  // clerk", otherwise the NOC is taken from the more general title.
  const exact = families
    .filter((f) => r.includes(f.title))
    .sort((a, b) => b.title.length - a.title.length)[0];
  if (exact) return { noc: exact.noc, teer: exact.teer, source: 'table', why: exact.title };

  for (const [re, noc, teer, why] of HEURISTIC) {
    if (re.test(r)) return { noc, teer, source: 'heuristic', why };
  }
  return { noc: null, teer: null, source: 'none', why: null };
}

function loadPending() {
  return fs.readFileSync(path.join(ROOT, 'data/pipeline.md'), 'utf8').split('\n')
    .filter((l) => l.startsWith('- [ ] '))
    .map((l) => {
      const p = l.replace(/^- \[ \]\s*/, '').split(' | ').map((s) => s.trim());
      return { url: p[0], company: p[1] || '?', role: p[2] || '?', location: p[3] || '' };
    })
    .filter((r) => /^https?:\/\//.test(r.url));
}

function main() {
  const families = loadFamilies();
  if (!families.length) {
    console.error('No "Title families" table found in modes/_profile.md.');
    console.error('Without it only the heuristic remains — a guess, not a fact. Check the TEER Gate section.');
    process.exit(1);
  }

  const rows = loadPending().map((r) => ({ ...r, ...classify(r.role, families) }));
  const keep = teerFilter ? rows.filter((r) => r.teer !== null && teerFilter.has(r.teer)) : rows;

  const byTeer = new Map();
  for (const r of rows) {
    const k = r.teer === null ? 'undetermined' : `TEER ${r.teer}`;
    if (!byTeer.has(k)) byTeer.set(k, { table: 0, heur: 0, none: 0, rows: [] });
    const b = byTeer.get(k);
    // Three outcomes, not two: "unclassified" is not a guess but the absence of one,
    // and merging them into one column overstates how much the summary can be trusted.
    b[{ table: 'table', heuristic: 'heur' }[r.source] || 'none'] += 1;
    b.rows.push(r);
  }

  if (asJson) { console.log(JSON.stringify({ total: rows.length, families: families.length, rows: keep }, null, 1)); return; }

  const L = [];
  L.push('# Queue by TEER');
  L.push('');
  L.push(`Pending total: ${rows.length} · families in the \`modes/_profile.md\` table: ${families.length}`);
  L.push('');
  L.push('| Group | Total | from table (fact) | by heuristic (guess) | unclassified |');
  L.push('|---|---|---|---|---|');
  const order = ['TEER 0', 'TEER 2', 'TEER 3', 'TEER 4', 'TEER 5', 'undetermined'];
  for (const k of order) {
    const b = byTeer.get(k);
    if (b) L.push(`| ${k} | ${b.rows.length} | ${b.table} | ${b.heur} | ${b.none} |`);
  }
  L.push('');
  L.push('**The heuristic is not grounds for a decision.** TEER is read off Job Bank as the NOC field;');
  L.push('on other boards, find the same title on Job Bank. An undetermined NOC is no reason');
  L.push('to skip a posting — it is a reason to name two candidate codes and the duty that decides.');
  L.push('');

  const show = teerFilter ? keep : rows.filter((r) => r.teer === 2 || r.teer === 3);
  L.push(`## ${teerFilter ? `TEER ${[...teerFilter].join(', ')}` : 'Counting toward Express Entry — TEER 2 and 3'} (${show.length})`);
  L.push('');
  const grouped = new Map();
  for (const r of show) {
    const k = `${r.noc || '?'} · TEER ${r.teer}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(r);
  }
  for (const [k, list] of [...grouped.entries()].sort()) {
    L.push(`### ${k} — ${list.length}`);
    L.push('');
    for (const r of list) {
      L.push(`- ${r.company} | ${r.role} | ${r.location} _(${r.source}${r.why ? `: ${r.why}` : ''})_`);
    }
    L.push('');
  }

  const out = L.join('\n');
  const dest = flag('out');
  if (dest) {
    const abs = path.resolve(ROOT, dest);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, out);
    console.log(`✅ ${dest} · ${rows.length} pending, shown ${show.length}`);
  } else {
    console.log(out);
  }
}

if (isMainModule(import.meta.url)) main();
