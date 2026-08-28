#!/usr/bin/env node
/**
 * pipeline-audit.mjs — finds rows in data/pipeline.md that should have been closed long
 * ago: the application went out, or the report exists, and the row is still `- [ ]`.
 *
 * Why: a posting sat in the queue as unscreened while its application had already been
 * sent a week earlier and its report existed. The cause is structural — `set-status.mjs`
 * updates the tracker and does NOT touch `data/pipeline.md`; nothing links the two files.
 * Such a row resurfaces in the next triage as a new posting and drags a second evaluation
 * of the same work behind it.
 *
 * REPORT ONLY. Writes nothing, rules nothing out, never touches the queue — it prints
 * what to check and leaves the decision to a person. A row leaves the queue only on their
 * word (modes/_custom.md → "Nothing leaves the queue without his word").
 *
 * Company and role are matched fuzzily, so every finding is a QUESTION, not a conclusion:
 * one employer can post two genuinely different roles under similar titles (a req/posting
 * ID is what tells them apart). Check by eye before closing anything.
 *
 * Usage:
 *   node scripts/pipeline-audit.mjs
 *   node scripts/pipeline-audit.mjs --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { parseTrackerRow, resolveColumns } from '../tracker-parse.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const asJson = process.argv.includes('--json');

// Statuses meaning work on the posting has started or finished. A queue row alongside any
// of them is a leftover. `Evaluated` is NOT included: the report is written but the decision
// to apply has not been made, so the row is legitimately waiting its turn.
const CLOSED_STATES = new Set(['Applied', 'Responded', 'Interview', 'Offer', 'Hired', 'Rejected', 'Discarded', 'SKIP']);

const normCompany = (s) => String(s || '').toLowerCase()
  .replace(/\b(inc|ltd|llc|llp|corp|corporation|company|co|group|canada|gmbh|limited)\b/g, '')
  .replace(/[^a-z0-9]/g, '');

const normRole = (s) => String(s || '').toLowerCase()
  .replace(/\((?:[^)]*)\)/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

/** Role match: one contains the other, or they share 2+ significant words. */
function roleMatch(a, b) {
  const x = normRole(a); const y = normRole(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const stop = new Set(['and', 'the', 'of', 'for', 'to', 'a', 'i', 'ii', 'senior', 'junior']);
  const wa = new Set(x.split(' ').filter((w) => w.length > 2 && !stop.has(w)));
  const wb = x === y ? wa : new Set(y.split(' ').filter((w) => w.length > 2 && !stop.has(w)));
  const shared = [...wa].filter((w) => wb.has(w));
  return shared.length >= 2;
}

function loadTracker() {
  const p = path.join(ROOT, 'data/applications.md');
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  const colmap = resolveColumns(lines);
  const rows = [];
  for (const line of lines) {
    const r = parseTrackerRow(line, colmap);
    if (r && r.company) rows.push(r);
  }
  return rows;
}

function loadPending() {
  const p = path.join(ROOT, 'data/pipeline.md');
  return fs.readFileSync(p, 'utf8').split('\n')
    .map((l, i) => ({ l, i: i + 1 }))
    .filter((x) => x.l.startsWith('- [ ] '))
    .map(({ l, i }) => {
      const parts = l.replace(/^- \[ \]\s*/, '').split(' | ').map((s) => s.trim());
      return { line: i, url: parts[0], company: parts[1] || '', role: parts[2] || '', raw: l };
    })
    .filter((r) => /^https?:\/\//.test(r.url));
}

function reportsIndex() {
  const dir = path.join(ROOT, 'reports');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => {
    const head = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 1200);
    const url = (head.match(/^\*\*URL:\*\*\s*(\S+)/m) || [])[1] || null;
    return { file: f, url };
  });
}

/**
 * A Job Bank page prints TWO numbers, and the one labelled as an identifier is the wrong
 * one. The "Source" block holds `<span>#3646872</span>` — seven digits, no class, no
 * attribute; that is Job Bank's internal posting number, and `/jobsearch/jobposting/3646872`
 * built from it answers 302 to `jobpostingexpired`. The working number is eight digits and
 * comes from the URL (`50073213`); it appears nine times on the page and is labelled
 * NOWHERE.
 *
 * That is how seven-digit numbers ended up in the notes of five tracker rows: the
 * instructions ask for a "req/posting ID", and whoever reads the page takes the thing that
 * looks labelled. `REQ_NUMBER_RE` in `merge-tracker.mjs` accepts both shapes, so the error
 * never surfaces further down the pipeline.
 *
 * The check: a seven-digit `Job id` is not a Job Bank posting number. When the page is
 * cached in `batch/jobbank-pages/`, its filename gives the right number, printed alongside.
 */
function jobIdFindings(tracker) {
  const pagesDir = path.join(ROOT, 'batch/jobbank-pages');
  const pages = fs.existsSync(pagesDir) ? fs.readdirSync(pagesDir).filter((f) => f.endsWith('.html')) : [];
  const out = [];

  for (const t of tracker) {
    const m = String(t.notes || '').match(/\bjob id (\d{7})\b/i);
    if (!m) continue;
    const wrong = m[1];
    let correct = null;

    // The row's report carries `**URL:**` — the cheapest source of the right number.
    const rep = String(t.report || '').match(/reports\/([^\)\s]+\.md)/);
    if (rep) {
      const p = path.join(ROOT, 'reports', path.basename(rep[1]));
      if (fs.existsSync(p)) correct = (fs.readFileSync(p, 'utf8').match(/jobposting\/(\d+)/) || [])[1] || null;
    }

    // Otherwise the cached page: it holds the seven-digit one, the filename the eight-digit.
    if (!correct) {
      for (const f of pages) {
        if (fs.readFileSync(path.join(pagesDir, f), 'utf8').includes(`#${wrong}`)) { correct = f.replace(/\.html$/, ''); break; }
      }
    }
    out.push({ num: t.num, company: t.company, wrong, correct });
  }
  return out;
}

function main() {
  const tracker = loadTracker();
  const pending = loadPending();
  const reports = reportsIndex();
  const jobIds = jobIdFindings(tracker);

  const findings = [];

  for (const row of pending) {
    // 1. A report with the same URL — the strongest signal, an exact string match.
    const byUrl = reports.find((r) => r.url && r.url === row.url);

    // 2. A tracker row matched on company+role sitting in a "closed" status.
    const nc = normCompany(row.company);
    const hit = nc && tracker.find((t) => normCompany(t.company) === nc
      && roleMatch(t.role, row.role) && CLOSED_STATES.has(t.status));

    if (!byUrl && !hit) continue;

    findings.push({
      line: row.line,
      company: row.company,
      role: row.role,
      url: row.url,
      report: byUrl ? byUrl.file : null,
      tracker: hit ? { num: hit.num, status: hit.status, role: hit.role } : null,
      confidence: byUrl ? 'exact — report URL matches' : 'fuzzy — by company and role name',
    });
  }

  if (asJson) { console.log(JSON.stringify({ pending: pending.length, findings, jobIds }, null, 1)); return; }

  if (jobIds.length) {
    console.log(`Broken Job id in the tracker (${jobIds.length}) — seven digits is the "Source" block number,`);
    console.log('which does not open; the working number is eight digits, from the posting URL.\n');
    for (const j of jobIds) {
      console.log(`  #${j.num} ${j.company}: Job id ${j.wrong}` + (j.correct ? ` → ${j.correct}` : '  (page not in batch/jobbank-pages/, number cannot be recovered)'));
    }
    console.log('');
  }

  console.log(`Queue: ${pending.length} pending · needing a check: ${findings.length}\n`);
  if (!findings.length) { console.log('No leftovers found.'); return; }

  console.log('Queue rows that have already been worked on. This is a QUESTION, not a conclusion —');
  console.log('one employer can post two genuinely different roles under similar titles.\n');

  for (const f of findings) {
    console.log(`pipeline.md:${f.line}  ${f.company} | ${f.role}`);
    if (f.report) console.log(`   report:  ${f.report}  (URL matches exactly)`);
    if (f.tracker) console.log(`   tracker: #${f.tracker.num} "${f.tracker.role}" — ${f.tracker.status}`);
    console.log(`   ${f.confidence}`);
    console.log(`   ${f.url}`);
    console.log('');
  }
  console.log('If the row really is done, mark it by hand:');
  console.log('  - [x] ... | evaluated: {report}   or   | applied {date} — evaluated: {report}');
  console.log('The script changes nothing on its own.');
}

if (isMainModule(import.meta.url)) main();
