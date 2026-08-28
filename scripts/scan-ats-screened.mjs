#!/usr/bin/env node
/**
 * scan-ats-screened.mjs — an ATS sweep with the agreed filter placed BEFORE the queue.
 *
 * Why: `scan-ats-full.mjs` appends its matches to `data/pipeline.md` inside the sweep
 * itself, before a single JD has been downloaded. The `soft-requirements.mjs` predicate
 * works over the posting's text, and that text only appears at the `fetch-ats-jds.mjs`
 * step, which runs AFTER. There is no place between them for the filter to stand: the
 * order of steps fills the queue before anything exists to filter on.
 * Measured: a sweep returned 227 postings, the predicate kept 71. The other 156 settled
 * into the queue as noise.
 *
 * This wrapper changes the order: the sweep runs under --dry-run (writing to no queue),
 * the JDs are fetched immediately, the predicate runs, and only what it keeps reaches
 * `data/pipeline.md`.
 *
 * What reaches the queue:
 *   pass       — no trigger, and a training/asset/preferred signal is present
 *
 * What does NOT reach it, and is not lost either:
 *   reject     — `required` / `must have` survived the carve-out cut
 *   no-signal  — no trigger, but no signal either
 *   unreadable — the JD would not download. Still NOT a verdict on the posting, but also
 *                not a reason to occupy a queue slot: nothing can check such a posting,
 *                neither a gate nor the predicate, and there is plenty to read by eye
 *                already. The failure is sometimes on our side: an iCIMS page can open
 *                and read fine for a human while its JSON-LD describes the company rather
 *                than the posting, so the parser lands in unreadable.
 *   Both groups are written to output/ats-screened-out-{date}.md with the link and the
 *   trigger that fired. Any of them can be put back in the queue by hand — that decision
 *   belongs to a person, not to the script.
 *
 * `data/scan-history.tsv` receives ONLY what went into the queue. The screened-out set is
 * deliberately kept out of it: writing to history dedup-blocks a URL from every future scan
 * forever. The price of that choice is that the next sweep finds the screened-out postings
 * again. It is a small price — JDs are cached by URL hash, so the re-check comes from
 * `batch/ats-jd-cache/` with no network.
 *
 * Usage:
 *   node scripts/scan-ats-screened.mjs --since 7
 *   node scripts/scan-ats-screened.mjs --since 7 --ats greenhouse,lever
 *   node scripts/scan-ats-screened.mjs --since 3 --dry-run   # writes nothing, reports only
 *
 * Any flag other than --dry-run and --concurrency is passed through to scan-ats-full.mjs.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { localToday } from '../lib/local-today.mjs';

import { appendToPipeline, appendToScanHistory } from '../scan.mjs';
import { classify } from './soft-requirements.mjs';
import { one, cacheFile } from './fetch-ats-jds.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE_DIR = path.join(ROOT, 'batch/ats-jd-cache');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const ci = argv.indexOf('--concurrency');
const CONCURRENCY = ci >= 0 ? Math.max(1, Number(argv[ci + 1]) || 4) : 4;

// Everything except our own flags passes straight through to scan-ats-full.mjs.
const passthrough = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dry-run') continue;
  if (argv[i] === '--concurrency') { i++; continue; }
  passthrough.push(argv[i]);
}


/** Runs the sweep under --dry-run --json and returns the parsed payload. */
function runSweep() {
  return new Promise((resolve, reject) => {
    const args = ['scan-ats-full.mjs', '--dry-run', '--json', ...passthrough];
    console.error(`⚙  sweep: node ${args.join(' ')}`);
    const p = spawn(process.execPath, args, { cwd: ROOT });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    // Under --json, stdout carries ONLY the payload; all progress goes to stderr.
    p.stderr.on('data', (c) => process.stderr.write(c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`scan-ats-full.mjs exited with code ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error(`could not parse the sweep JSON: ${e.message}`));
      }
    });
  });
}

/** Fetches JDs for a list of postings into the shared cache. Returns counters. */
async function fetchAll(offers) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const jobs = offers.map((o) => ({
    url: o.url,
    company: o.company || '',
    role: o.title || '',
    location: o.location || '',
  }));
  const tally = { ok: 0, fail: 0, cached: 0 };
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const n = cursor;
        let r;
        try {
          r = await one(job);
        } catch {
          r = 'fail';
        }
        tally[r] = (tally[r] || 0) + 1;
        if (n % 25 === 0 || n === jobs.length) {
          process.stderr.write(`  JD ${n}/${jobs.length}\r`);
        }
      }
    })
  );
  return tally;
}

/** Reads the cache and runs the predicate. Returns the posting with a screen field. */
function screen(offer) {
  const f = cacheFile(offer.url);
  if (!fs.existsSync(f)) return { ...offer, screen: { verdict: 'unreadable', reason: 'no cache file' } };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return { ...offer, screen: { verdict: 'unreadable', reason: `cache unreadable: ${e.message}` } };
  }
  if (!j.ok || !j.text || !j.text.trim()) {
    return { ...offer, screen: { verdict: 'unreadable', reason: j.error || 'empty text' } };
  }
  return { ...offer, screen: classify(j.text) };
}

function writeScreenedOut(rows, date) {
  const out = [
    `# ATS — screened out by the predicate (${date})`,
    '',
    'Did not reach `data/pipeline.md`. **This is not a rejection of the posting**, but the result',
    'of the text predicate in `scripts/soft-requirements.mjs`: word matching, no scoring, no TEER.',
    'Any row here can be put back in the queue by hand — that decision belongs to a person.',
    '',
    'Known limitation: `required` also fires on ordinary prose ("reports as required",',
    '"required requisitions"), not only on a bar set for the candidate. Some of this is the word in another sense.',
    '',
  ];
  const groups = { reject: [], 'no-signal': [] };
  for (const r of rows) (groups[r.screen.verdict] ||= []).push(r);
  for (const [verdict, list] of Object.entries(groups)) {
    if (!list.length) continue;
    out.push(`## ${verdict.toUpperCase()} (${list.length})`, '');
    for (const r of list) {
      out.push(`### ${r.company} — ${r.title}`);
      out.push('');
      out.push(`- Location: ${r.location || 'N/A'} · source: ${r.source}`);
      out.push(`- URL: ${r.url}`);
      if (r.screen.signals?.length) out.push(`- Signals: ${r.screen.signals.join(' · ')}`);
      for (const t of (r.screen.triggers || []).slice(0, 3)) {
        out.push(`- Trigger \`${t.label}\`: …${t.quote}…`);
      }
      out.push('');
    }
  }
  const file = path.join(ROOT, 'output', `ats-screened-out-${date}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.join('\n'), 'utf-8');
  return file;
}

async function main() {
  const date = localToday();
  const sweep = await runSweep();
  const offers = sweep.offers || [];
  console.error(`\n📥 sweep returned ${offers.length} matches (companies scanned: ${sweep.companiesScanned})`);
  if (!offers.length) {
    console.log('Nothing new — the queue is untouched.');
    return;
  }

  console.error(`⬇  fetching JDs (concurrency ${CONCURRENCY})...`);
  const tally = await fetchAll(offers);
  console.error(`\n   ${tally.ok || 0} fetched, ${tally.cached || 0} already cached, ${tally.fail || 0} would not serve`);

  const screened = offers.map(screen);
  const keep = screened.filter((r) => r.screen.verdict === 'pass');
  const out = screened.filter((r) => r.screen.verdict !== 'pass');
  const count = (v) => screened.filter((r) => r.screen.verdict === v).length;

  console.error('');
  console.error(`  pass:       ${count('pass')}`);
  console.error(`  unreadable: ${count('unreadable')}  (to the sidecar — nothing can check them)`);
  console.error(`  reject:     ${count('reject')}`);
  console.error(`  no-signal:  ${count('no-signal')}`);

  if (DRY) {
    console.log(`\n--dry-run: ${keep.length} would reach the queue, ${out.length} would be screened out. Nothing written.`);
    return;
  }

  if (keep.length) {
    // The screen field is not passed on: appendToPipeline writes a queue row in scan.mjs
    // format, and an extra key has no business being in it.
    const plain = keep.map(({ screen: _drop, ...o }) => o);
    await appendToPipeline(plain);
    await appendToScanHistory(plain, date);
  }
  const file = out.length ? writeScreenedOut(out, date) : null;

  console.log(`\n✅ added to data/pipeline.md: ${keep.length} of ${offers.length}`);
  if (file) console.log(`📄 screened out (${out.length}) saved to: ${path.relative(ROOT, file)}`);
  console.log('   The screened-out set was NOT written to scan-history.tsv — it stays findable by future scans.');
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  });
}
