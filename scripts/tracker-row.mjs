#!/usr/bin/env node
/**
 * tracker-row.mjs — builds the merge-tracker.mjs TSV row from a finished report.
 *
 * Why: a tracker row is 9 columns plus a URL, and nearly all of it already sits in the
 * report's `## Machine Summary` block. Retyping it means paying output tokens to move
 * text that is already on disk. This script moves the mechanical part; only the blocker
 * and the deciding factor are left to write by hand.
 *
 * Note format comes from modes/_custom.md → Output Preferences:
 *   NOC/TEER first · city · address · rate · schedule · benefits · blocker.
 *   Addresses, company names and req IDs stay in Latin script — they get pasted
 *   into a map. No distances and no travel times.
 *
 * Writes ONLY to batch/tracker-additions/. Never touches data/applications.md — the
 * merge is merge-tracker.mjs's job, a separate step, under its own lock.
 *
 * Usage:
 *   node scripts/tracker-row.mjs --report 190
 *   node scripts/tracker-row.mjs --report 190 --status Applied --stdout
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };

const NUM = flag('report');
const STATUS = flag('status') || 'Evaluated';
const TO_STDOUT = args.includes('--stdout');

/** Flat YAML from Machine Summary. Nested keys (risk_summary) are not needed — skipped. */
function parseSummary(md) {
  const m = md.match(/## Machine Summary\s*```yaml\s*([\s\S]*?)```/);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim().replace(/^"(.*)"$/, '$1');
    if (v === '' || v === 'null') v = null;
    out[kv[1]] = v;
  }
  return out;
}

function field(md, label) {
  const m = md.match(new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+)$`, 'm'));
  return m ? m[1].trim() : null;
}

function main() {
  if (!NUM) { console.error('usage: node scripts/tracker-row.mjs --report N [--status S] [--stdout]'); process.exit(1); }

  const dir = path.join(ROOT, 'reports');
  const file = fs.readdirSync(dir).find((f) => new RegExp(`^0*${NUM}-`).test(f));
  if (!file) { console.error(`No report #${NUM} in reports/.`); process.exit(1); }

  const md = fs.readFileSync(path.join(dir, file), 'utf8');
  const s = parseSummary(md);
  if (!s) { console.error(`${file} has no ## Machine Summary block.`); process.exit(1); }

  const url = field(md, 'URL') || '';
  const date = s.date || field(md, 'Date') || '';
  const pdf = /\*\*PDF:\*\*\s*✅/.test(md) ? '✅' : '❌';
  const score = s.score && s.score !== '{X.X}' ? `${s.score}/5` : 'N/A';

  // The note. Assembled only from facts in the report; judgments are left as
  // placeholders, because they are the part the report was written for.
  const bits = [];
  bits.push(`NOC ${s.noc} · TEER ${s.teer}${s.noc_inferred === 'true' ? ' (inferred)' : ''}`);
  if (s.location) bits.push(s.location);
  if (s.advertised_comp) bits.push(s.advertised_comp);
  if (s.employment_term) bits.push(s.employment_term);
  if (s.advertised_until) bits.push(`until ${s.advertised_until}`);
  if (s.wage_check && /watch|unverified/.test(s.wage_check)) {
    bits.push(`rate ${s.wage_check.match(/([\d.]+x)/)?.[1] || '?'} of median — ask whether hourly or annual`);
  }
  bits.push('{BLOCKER AND DECIDING FACTOR — write this in by hand}');

  const slug = file.replace(/\.md$/, '');
  const row = [
    NUM, date, s.company, s.role, STATUS, score, pdf,
    `[${NUM}](reports/${slug}.md)`, bits.join(' · '), url,
  ].join('\t');

  if (TO_STDOUT) { console.log(row); return; }

  const outDir = path.join(ROOT, 'batch/tracker-additions');
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, `${NUM}-${String(s.company).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}.tsv`);
  if (fs.existsSync(dest)) {
    console.error(`${path.relative(ROOT, dest)} already exists — not overwriting. Delete it or merge by hand.`);
    process.exit(1);
  }
  fs.writeFileSync(dest, `${row}\n`);
  console.log(`✅ ${path.relative(ROOT, dest)}`);
  console.log('   Write in the blocker, then: node merge-tracker.mjs');
}

if (isMainModule(import.meta.url)) main();
