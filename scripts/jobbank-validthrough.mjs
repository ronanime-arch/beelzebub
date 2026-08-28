#!/usr/bin/env node
/**
 * jobbank-validthrough.mjs — zero-token liveness check for Job Bank postings.
 *
 * Job Bank serves postings as plain server-rendered HTML carrying an RDFa
 * expiry date:  <p property="validThrough">YYYY-MM-DD</p>  (rendered under the
 * "Advertised until" heading). That date is a far stronger liveness signal than
 * apply-button detection: Job Bank's apply control is JS-driven and carries no
 * "apply" text, so check-liveness.mjs returns `no_apply_control` → uncertain on
 * essentially every Job Bank URL.
 *
 * Reads pending Job Bank URLs from data/pipeline.md and reports, per posting,
 * whether it is still advertised. Uses plain fetch — no Playwright, no browser,
 * no model tokens.
 *
 * Usage:
 *   node scripts/jobbank-validthrough.mjs [--concurrency N] [--json]           # pending Job Bank URLs in the pipeline
 *   node scripts/jobbank-validthrough.mjs 49493446 50095979                    # named postings, queue or not
 *   node scripts/jobbank-validthrough.mjs --from-report output/prescreen-x.md   # every Job Bank URL in a file
 *
 * Exit code is always 0: this is a report, not a gate. A posting we could not
 * read is reported as `unknown` and must never be treated as dead.
 */

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const ci = args.indexOf('--concurrency');
const CONCURRENCY = ci >= 0 ? Math.max(1, Number(args[ci + 1]) || 4) : 4;
const TIMEOUT_MS = 60_000;

const today = new Date().toISOString().slice(0, 10);

const POSTING = (id) => `https://www.jobbank.gc.ca/jobsearch/jobposting/${id}`;

/**
 * Explicit targets: posting numbers, full URLs, or `--from-report <file>` to take every
 * Job Bank URL out of a report or prescreen file. Without any of these the pipeline is
 * read as before.
 *
 * Added 2026-08-22: the seven CVs generated on 2026-08-21 were never in the pipeline (they
 * came from a postal-code search, not the queue), so the one tool that answers "is this
 * posting still up" could not be pointed at them, and their expiry dates had to be checked
 * by hand on the day one of them was four days from closing.
 */
function explicitTargets() {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--from-report') {
      const file = args[++i];
      if (!file) continue;
      const text = fs.readFileSync(path.resolve(root, file), 'utf8');
      for (const m of text.matchAll(/https?:\/\/[^\s)|"']*jobbank\.gc\.ca\/[^\s)|"']*/gi)) {
        out.push({ url: m[0], label: path.basename(file) });
      }
      continue;
    }
    if (a === '--concurrency') { i++; continue; }
    if (a.startsWith('--')) continue;
    if (/^\d{6,}$/.test(a)) { out.push({ url: POSTING(a), label: `#${a}` }); continue; }
    if (/jobbank\.gc\.ca\//i.test(a)) out.push({ url: a, label: '(url)' });
  }
  // Same posting named twice (a number and its URL, or two reports) is checked once.
  return [...new Map(out.map((t) => [t.url.replace(/\/+$/, ''), t])).values()];
}

const targets = explicitTargets();
if (!targets.length) {
  const pipeline = fs.readFileSync(path.join(root, 'data', 'pipeline.md'), 'utf8');
  for (const line of pipeline.split(/\r?\n/)) {
    if (!/^\s*-\s*\[\s*\]/.test(line)) continue;          // pending only
    const m = line.match(/https?:\/\/[^\s|]*jobbank\.gc\.ca\/[^\s|]*/i);
    if (!m) continue;
    const label = line.split('|').slice(1, 3).map(s => s.trim()).filter(Boolean).join(' — ');
    targets.push({ url: m[0], label: label || '(no label)' });
  }
}

async function probe(t) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(t.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' },
      signal: ctrl.signal,
    });
    const body = await res.text();

    if (res.status === 404 || res.status === 410) {
      return { ...t, state: 'expired', detail: `HTTP ${res.status}` };
    }
    if (!res.ok) return { ...t, state: 'unknown', detail: `HTTP ${res.status}` };

    const m = body.match(/property=["']validThrough["'][^>]*>\s*(\d{4}-\d{2}-\d{2})/i);
    if (m) {
      const until = m[1];
      return { ...t, state: until >= today ? 'active' : 'expired', until, detail: `advertised until ${until}` };
    }

    if (/no longer available|has been removed|posting has expired/i.test(body)) {
      return { ...t, state: 'expired', detail: 'removal notice in page' };
    }

    // Job Bank also republishes postings it aggregates from other boards
    // ("Title posted on indeed.com ... Posted on July 28, 2026"). It does not own
    // their run time, so those pages carry no "Advertised until" / validThrough at
    // all. That is a normal page, NOT an unreadable one and NOT a dead job — the
    // authoritative status lives on the source board.
    const text = body.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    const src = text.match(/title posted on ([a-z0-9.-]+\.[a-z]{2,})/i);
    const posted = text.match(/posted on ([A-Z][a-z]+ \d{1,2}, \d{4})/i);
    if (src || posted) {
      return {
        ...t,
        state: 'no-expiry',
        source: src ? src[1] : null,
        posted: posted ? posted[1] : null,
        detail: `aggregated${src ? ' from ' + src[1] : ''}${posted ? ', posted ' + posted[1] : ''} — no expiry published`,
      };
    }

    return { ...t, state: 'unknown', detail: 'page read, but neither validThrough nor a posted date found' };
  } catch (err) {
    return { ...t, state: 'unknown', detail: err.name === 'AbortError' ? `timeout after ${TIMEOUT_MS} ms` : err.message };
  } finally {
    clearTimeout(timer);
  }
}

const results = [];
let cursor = 0;
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
    while (cursor < targets.length) {
      const t = targets[cursor++];
      const r = await probe(t);
      results.push(r);
      if (!asJson) {
        const icon = { active: '✅', expired: '❌', 'no-expiry': '➖', unknown: '⚠️ ' }[r.state];
        const when = r.until || r.posted || '';
        process.stdout.write(`${icon} ${r.state.padEnd(9)} ${when.padEnd(15)} ${r.label.slice(0, 58)}\n`);
      }
    }
  })
);

const by = s => results.filter(r => r.state === s);
if (asJson) {
  console.log(JSON.stringify({ today, total: results.length, active: by('active').length, expired: by('expired').length, unknown: by('unknown').length, results }, null, 2));
} else {
  console.log(`\n── ${results.length} Job Bank postings · today ${today} ──`);
  console.log(`✅ active ${by('active').length}   ❌ expired ${by('expired').length}   ➖ no-expiry ${by('no-expiry').length}   ⚠️  unknown ${by('unknown').length}`);
  if (by('no-expiry').length) {
    console.log(`\n➖ aggregated from other boards — Job Bank publishes no run time for these.`);
    console.log(`   Not dead, not unreadable: check the source board before discarding.`);
    for (const r of by('no-expiry')) console.log(`   ${(r.source || '?').padEnd(14)} ${(r.posted || '').padEnd(16)} ${r.label.slice(0, 52)}`);
  }
  const soon = by('active').filter(r => r.until && r.until <= new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10));
  if (soon.length) {
    console.log(`\n⏳ expiring within 3 days (${soon.length}) — evaluate these first:`);
    for (const r of soon.sort((a, b) => a.until.localeCompare(b.until))) console.log(`   ${r.until}  ${r.label.slice(0, 70)}`);
  }
  if (by('unknown').length) console.log(`\nNote: "unknown" means we could not read the page. That is never evidence the job is gone — leave those pending.`);
}
