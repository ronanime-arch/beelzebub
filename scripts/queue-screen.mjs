#!/usr/bin/env node
/**
 * queue-screen.mjs — runs the ENTIRE current `data/pipeline.md` queue through whichever
 * filter belongs to it, and returns a working list instead of six hundred lines.
 *
 * Why: the queue reached 589 unscreened rows, because ATS sweeps appended everything they
 * found — before the JD was downloaded, and therefore before the `soft-requirements.mjs`
 * predicate could run. Nobody can read that by eye. The filling order is fixed by
 * `scripts/scan-ats-screened.mjs`; this script deals with what has already piled up.
 *
 * The filter depends on the source, because sources give different things:
 *   ATS boards (Greenhouse/Lever/Ashby/Workday/iCIMS) publish no occupation code → a text
 *     predicate: `required`/`must have` weighed against training/asset/preferred signals.
 *     Reads from `batch/ats-jd-cache/`, touches no network.
 *   Job Bank prints the NOC on every page → a real TEER 2-3 gate via
 *     `scripts/jobbank-prescreen.mjs`. Needs the network, so it runs only under --jobbank.
 *
 * READ AND REPORT ONLY. Rules nothing out, never touches `data/pipeline.md`, never writes
 * to `scan-history.tsv`. A row leaves the queue only on a person's word (modes/_custom.md →
 * "Nothing leaves the queue without his word"). `reject` and `fail` are filter
 * recommendations, not deletions: both are listed by name in the report.
 *
 * Usage:
 *   node scripts/queue-screen.mjs                      # ATS only, offline, fast
 *   node scripts/queue-screen.mjs --jobbank            # + networked Job Bank prescreen
 *   node scripts/queue-screen.mjs --jobbank --concurrency 5
 *   node scripts/queue-screen.mjs --out output/x.md
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

import { classify, bucket, BUCKET_NAMES } from './soft-requirements.mjs';
import { cacheFile } from './fetch-ats-jds.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PIPELINE = path.join(ROOT, 'data/pipeline.md');

const argv = process.argv.slice(2);
const WITH_JB = argv.includes('--jobbank');
const ci = argv.indexOf('--concurrency');
const CONCURRENCY = ci >= 0 ? Math.max(1, Number(argv[ci + 1]) || 4) : 4;
const oi = argv.indexOf('--out');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Unscreened queue rows, with the fields after the URL parsed out. */
export function pending() {
  const out = [];
  for (const line of fs.readFileSync(PIPELINE, 'utf8').split('\n')) {
    const m = line.match(/^-\s+\[\s\]\s+(\S+)(.*)$/);
    if (!m) continue;
    const parts = m[2].split('|').map((s) => s.trim()).filter(Boolean);
    out.push({
      url: m[1],
      company: parts[0] || '',
      title: parts[1] || '',
      location: parts[2] || '',
      jobbank: /jobbank\.gc\.ca/i.test(m[1]),
    });
  }
  return out;
}

/** Predicate over the JD cache. No text → `unreadable`, never a rejection. */
function screenAts(row) {
  const f = cacheFile(row.url);
  if (!fs.existsSync(f)) return { verdict: 'unreadable', reason: 'no cache — run fetch-ats-jds.mjs' };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return { verdict: 'unreadable', reason: `cache unreadable: ${e.message}` };
  }
  if (!j.ok || !j.text || !j.text.trim()) return { verdict: 'unreadable', reason: j.error || 'empty text' };
  return classify(j.text);
}

/** Job Bank prescreen in one call — it reads the pending rows from pipeline.md itself. */
function screenJobBank() {
  const raw = execFileSync(
    process.execPath,
    [path.join(ROOT, 'scripts/jobbank-prescreen.mjs'), '--json', '--concurrency', String(CONCURRENCY)],
    { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }
  );
  const j = JSON.parse(raw);
  const byUrl = {};
  for (const r of j.results || []) byUrl[r.url] = r;
  return byUrl;
}

function atsLine(r) {
  const s = r.screen;
  const sig = s.signals?.length ? ` → \`${s.signals.join(' · ')}\`` : '';
  return `- **${r.company}** — ${r.title}\n  ${r.location || 'N/A'} · ${BUCKET_NAMES[bucket(r)]}${sig}\n  ${r.url}`;
}

function jbLine(r) {
  const p = r.jb || {};
  const wage = p.wage ? `${p.wage}/${(p.unit || '').toLowerCase()}` : 'no rate published';
  const flags = p.flags?.length ? `\n  flags: ${p.flags.join(' · ')}` : '';
  const until = p.until ? ` · until ${p.until}` : '';
  return `- **${r.company}** — ${r.title}\n  NOC ${p.noc || '?'} · TEER ${p.teer ?? '?'} · ${p.city || r.location || 'N/A'} · ${wage}${until}${flags}\n  ${r.url}`;
}

function main() {
  const rows = pending();
  const ats = rows.filter((r) => !r.jobbank);
  const jb = rows.filter((r) => r.jobbank);

  for (const r of ats) r.screen = screenAts(r);

  let jbMap = null;
  if (WITH_JB && jb.length) {
    process.stderr.write(`⚙  Job Bank prescreen: ${jb.length} pages (concurrency ${CONCURRENCY})...\n`);
    jbMap = screenJobBank();
    for (const r of jb) r.jb = jbMap[r.url] || null;
  }

  const date = today();
  const g = (v) => ats.filter((r) => r.screen.verdict === v);
  const out = [];
  out.push(`# Queue — screened by filter (${date})`);
  out.push('');
  out.push(`Unscreened rows in \`data/pipeline.md\`: **${rows.length}** (ATS ${ats.length} · Job Bank ${jb.length}).`);
  out.push('');
  out.push('**A report, not a selection.** No row has been ruled out. `reject` and `fail` are filter');
  out.push('recommendations; they stay in the queue and are listed here by name.');
  out.push('');
  out.push('| Source | Filter | Verdict | n |');
  out.push('|---|---|---|---|');
  for (const v of ['pass', 'unreadable', 'no-signal', 'reject']) {
    out.push(`| ATS | soft-requirements | \`${v}\` | ${g(v).length} |`);
  }
  if (jbMap) {
    const jg = (v) => jb.filter((r) => r.jb?.verdict === v).length;
    for (const v of ['pass', 'check', 'unknown', 'fail']) {
      out.push(`| Job Bank | prescreen (TEER 2-3) | \`${v}\` | ${jg(v)} |`);
    }
    const inBand = jb.filter((r) => r.jb && (r.jb.teer === 2 || r.jb.teer === 3)).length;
    out.push('');
    out.push(`Job Bank inside the counting TEER 2-3 band: **${inBand}** of ${jb.length}.`);
  } else if (jb.length) {
    out.push('');
    out.push(`> ${jb.length} Job Bank rows unscreened — the prescreen needs the network. Run with \`--jobbank\`.`);
  }
  out.push('');

  // The working list comes first: it is what the script exists for.
  const passes = g('pass');
  out.push(`## ATS — working list: \`pass\` (${passes.length})`);
  out.push('');
  out.push('No `required`/`must have` trigger, and a training / asset / preferred signal present.');
  out.push('');
  const byBucket = {};
  for (const r of passes) (byBucket[BUCKET_NAMES[bucket(r)]] ||= []).push(r);
  for (const [b, list] of Object.entries(byBucket).sort((a, c) => c[1].length - a[1].length)) {
    out.push(`### ${b} (${list.length})`);
    out.push('');
    for (const r of list) out.push(atsLine(r));
    out.push('');
  }

  if (jbMap) {
    const inBand = jb.filter((r) => r.jb && (r.jb.teer === 2 || r.jb.teer === 3));
    out.push(`## Job Bank — working list: TEER 2-3 (${inBand.length})`);
    out.push('');
    for (const r of inBand) out.push(jbLine(r));
    out.push('');
  }

  for (const [v, note] of [
    ['unreadable', 'A tool failure, not a verdict on the posting. These stay in the queue like any other row.'],
    ['no-signal', 'Neither a trigger nor a signal. The predicate says nothing about these.'],
    ['reject', 'A trigger survived the carve-out cut. Caveat: `required` also occurs in ordinary prose ("reports as required"), not only as a bar set for the candidate.'],
  ]) {
    const list = g(v);
    if (!list.length) continue;
    out.push(`## ATS — \`${v}\` (${list.length})`);
    out.push('');
    out.push(note);
    out.push('');
    for (const r of list) out.push(atsLine(r));
    out.push('');
  }

  if (jbMap) {
    const rest = jb.filter((r) => !r.jb || !(r.jb.teer === 2 || r.jb.teer === 3));
    if (rest.length) {
      out.push(`## Job Bank — outside the TEER 2-3 band (${rest.length})`);
      out.push('');
      for (const r of rest) out.push(jbLine(r));
      out.push('');
    }
  }

  const file = oi >= 0 ? argv[oi + 1] : `output/queue-screened-${date}.md`;
  const abs = path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, out.join('\n'), 'utf-8');
  console.log(`ATS: pass ${g('pass').length} · reject ${g('reject').length} · no-signal ${g('no-signal').length} · unreadable ${g('unreadable').length}`);
  if (jbMap) {
    const inBand = jb.filter((r) => r.jb && (r.jb.teer === 2 || r.jb.teer === 3)).length;
    console.log(`Job Bank: TEER 2-3 ${inBand} of ${jb.length}`);
  }
  console.log(`-> ${path.relative(ROOT, abs)}`);
}

if (isMainModule(import.meta.url)) main();
