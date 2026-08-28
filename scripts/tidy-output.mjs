#!/usr/bin/env node
/**
 * tidy-output.mjs — file the contents of output/ into folders so the root holds only
 * what was just generated.
 *
 * Usage:
 *   node scripts/tidy-output.mjs            # dry run — prints the plan, changes nothing
 *   node scripts/tidy-output.mjs --apply    # move the files and rewrite data/pdf-index.tsv
 *
 * WHY
 * `generate-pdf.mjs` writes a PDF and its HTML source into output/ on every run, so the
 * folder grows by two files per application and finding the resume that was just built
 * stops being possible. Sorting by hand is worse: measured 2026-08-17 over 113 files, the
 * sent-versus-unsent split cannot be read off the filenames at all — it lives in the
 * status column of data/applications.md.
 *
 * LAYOUT
 *   output/Sent/        sent — CV, cover letter and their drafts, by tracker status
 *   output/Unsent/      generated but never sent (SKIP / Evaluated rows)
 *   output/html/        HTML and JSON build sources; the dashboard regenerates from these
 *   output/EI/          Service Canada job-search logs
 *   output/Scans/       prescreen queues and ATS sweeps
 *   output/Workday/     autofill resume, field sheet, console snippet
 *   output/Notes/       handoffs, call scripts, one-off checks
 *
 * data/pdf-index.tsv is rewritten to match, otherwise the dashboard loses every file it
 * knows about.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Statuses that mean the application left the building. `Rejected` belongs here: a company
 * cannot reject what was never sent, and leaving it out stranded three CVs in the root on
 * 2026-08-17.
 */
const SENT_STATUSES = new Set(['Applied', 'Responded', 'Interview', 'Offer', 'Hired', 'Rejected']);

/**
 * First match wins. Anything not matched here falls through to the sent/unsent split.
 *
 * The last rule is deliberately general rather than a list of known filenames: notes are
 * one-offs by nature (a rate verification, a visit write-up, a call script) and naming
 * each one turns the script into a museum. Any markdown that is not an application
 * document is a note.
 */
// Folder names live here, in one place, so they can be renamed to taste without
// touching the rules below. Renaming an entry does NOT migrate an existing folder:
// move it by hand first, or the next run starts a second folder beside it and the
// output ends up split across both.
const FOLDERS = {
  sent: 'Sent',
  unsent: 'Unsent',
  ei: 'EI',
  scans: 'Scans',
  workday: 'Workday',
  html: 'html',
  notes: 'Notes',
};

const RULES = [
  [/^ei-job-search-log-/i, FOLDERS.ei],
  [/^(prescreen|ats-)/i, FOLDERS.scans],
  [/^(workday-|cv-autofill-)/i, FOLDERS.workday],
  [/\.(html|json)$/i, FOLDERS.html],
  [/^(?!cover-letter-|cover-|email-|cv-).*\.md$/i, FOLDERS.notes],
];

/** Placeholders that occupy a company cell without naming anyone. `?` is the tracker's
 *  locale-invariant marker for an unknown end employer behind an agency. */
const NO_COMPANY = new Set(['', '?', '—', '-', 'n/a']);

const STOPWORDS = new Set(['of', 'and', 'the', 'for', 'a', 'de']);

function slugify(s) {
  return s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * `imtt` for `Institute of Machine Tool Technology`. Filenames abbreviate long company
 * names and the tracker never records the abbreviation, so it has to be derived. Under
 * four letters an acronym collides with ordinary substrings, so it is dropped.
 */
function acronym(slug) {
  const letters = slug.split('-').filter((w) => w && !STOPWORDS.has(w)).map((w) => w[0]).join('');
  return letters.length >= 4 ? letters : null;
}

/**
 * Column positions, read from the tracker header, so a tracker without the optional `Via`
 * column still works.
 */
function trackerColumns(lines) {
  const header = lines.find((l) => l.startsWith('|') && /\|\s*Status\s*\|/i.test(l));
  if (!header) return { company: -1, via: -1 };
  const cells = header.split('|').map((c) => c.trim().toLowerCase());
  return { num: cells.indexOf('#'), company: cells.indexOf('company'), via: cells.indexOf('via') };
}

/**
 * Tracker numbers that ever reached a sent state, from the append-only transition ledger.
 *
 * The status column holds only the CURRENT state, and `Discarded` overwrites the fact that
 * an application went out: Global Elite (#198) reads Applied → Responded → Applied →
 * Discarded in the ledger, so its CV and letter were filed as never sent while the
 * application itself stays in the EI job-search log. Every other Discarded row is
 * Evaluated → Discarded and really was never sent — the current status alone cannot tell
 * the two apart, and only the ledger can.
 */
function everSentNums() {
  const p = join(ROOT, 'data/status-log.tsv');
  if (!existsSync(p)) return new Set();
  const out = new Set();
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const [num, , from, to] = line.split('\t');
    if (!num) continue;
    if (SENT_STATUSES.has(from) || SENT_STATUSES.has(to)) out.add(num.trim());
  }
  return out;
}

/**
 * Slugs of applications that were sent, longest first so `cora-group` wins over `cora`.
 *
 * The status column says whether a row was sent; these slugs are what ties that row to a
 * file, whose name carries the company and nothing else. The report link is the cleanest
 * source of the company but exists only for evaluated rows — the eight applications sent
 * on 2026-08-21 went out without an evaluation report, so every one of their CVs was filed
 * as unsent. Hence Company and Via are read as well; an agency row names the end employer
 * `?` and its file is usually named after the agency instead.
 */
function sentSlugs() {
  const lines = readFileSync(join(ROOT, 'data/applications.md'), 'utf8').split('\n');
  const cols = trackerColumns(lines);
  const everSent = everSentNums();
  const out = [];
  for (const line of lines) {
    if (!line.startsWith('|') || line.includes('---')) continue;
    const cells = line.split('|').map((c) => c.trim());
    const num = cols.num >= 0 ? (cells[cols.num] ?? '').trim() : '';
    if (!cells.some((c) => SENT_STATUSES.has(c)) && !everSent.has(num)) continue;
    const link = cells.find((c) => /reports\//.test(c)) ?? '';
    const m = link.match(/reports\/\d{3}-([a-z0-9-]+?)-\d{4}-\d{2}-\d{2}\.md/i);
    if (m) out.push(m[1].toLowerCase());
    for (const i of [cols.company, cols.via]) {
      if (i < 0) continue;
      const raw = (cells[i] ?? '').trim();
      if (NO_COMPANY.has(raw.toLowerCase())) continue;
      const slug = slugify(raw);
      if (!slug) continue;
      out.push(slug);
      const short = acronym(slug);
      if (short) out.push(short);
    }
  }
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

/**
 * Filenames and report slugs are written by different hands and rarely match whole.
 * `cv-...-cora-2026-08-14.pdf` belongs to report slug `cora-group`; `...-vishay-...` to
 * `vishay-precision-group`. So match in both directions: the slug inside the filename, or
 * every word of the filename's company part inside the slug.
 */
const GENERIC = new Set([
  'canada', 'group', 'inc', 'ltd', 'corp', 'company', 'services', 'service', 'solutions',
  'international', 'systems', 'global', 'lighting', 'foods', 'food', 'transport', 'logistics',
  // Trade words that appear in a company name AND in a role name. Reading Company/Via off
  // the tracker pulled these in: `grocery` from "DAANA PAANI THE INDIAN GROCERY STORE"
  // claimed `al-premium-food-mart-grocery-clerk-cover.pdf`, an unsent posting.
  'grocery', 'store', 'market', 'retail', 'trading', 'motors', 'auto', 'bakery',
  'restaurant', 'centre', 'center', 'childcare', 'staffing', 'holdings', 'industries',
  'enterprises', 'technologies', 'consultants', 'warehouse', 'office',
]);

/**
 * Name words to strip out of a filename, read from `config/profile.yml` rather than
 * assumed. `candidate` is the placeholder `build-cv-html.mjs` falls back to when the
 * payload carries no name (`cv-candidate-sgi-lighting-2026-08-04.pdf`).
 */
const NAME_WORDS = (() => {
  const p = join(ROOT, 'config/profile.yml');
  const raw = existsSync(p)
    ? (readFileSync(p, 'utf8').match(/^\s*full_name:\s*["']?(.+?)["']?\s*$/m) ?? [])[1] ?? ''
    : '';
  return new Set([...slugify(raw).split('-').filter(Boolean), 'candidate']);
})();

/**
 * The company slug inside a generated filename. Matching against it instead of the whole
 * name keeps a word from the ROLE half of an older hand-named file
 * (`...-grocery-clerk-cover.pdf`) from matching a company.
 *
 * Peel it off instead of pattern-matching the whole filename. The old regex hardcoded
 * `{kind}-{word}-{word}-{company}-{date}`, i.e. a candidate name of exactly two words, and
 * silently mis-split everything else: `cover-letter-sgi-lighting-2026-08-04.md` came back
 * as `lighting` (GENERIC, so it matched nothing) and
 * `cover-sj-international-user-support-2026-08-02.pdf` as `user-support`. Both were
 * unclassifiable by any slug and survived only because this script never demotes a file.
 * The date suffix is the one reliable anchor; the kind prefix and the name are optional.
 */
function companyPart(file) {
  const stem = file.toLowerCase().replace(/\.[a-z0-9]+$/, '');
  const dated = stem.match(/^(.*?)-\d{4}-\d{2}-\d{2}$/);
  if (!dated) return null;
  const words = dated[1].replace(/^(?:cover-letter|cover|email|cv)-/, '').split('-').filter(Boolean);
  while (words.length > 1 && NAME_WORDS.has(words[0])) words.shift();
  return words.join('-') || null;
}

const distinctiveWords = (slug) => slug.split('-').filter((w) => w.length > 3 && !GENERIC.has(w));

function matchesSentSlug(file, slugs) {
  const low = companyPart(file) ?? file.toLowerCase();
  const fileWords = new Set(low.split(/[^a-z0-9]+/).filter(Boolean));

  if (slugs.some((s) => low.includes(s))) return true;

  // Fall back to distinctive words only — `jenco-canada` must not claim every file
  // whose name happens to contain "canada". The word must match a WHOLE word of the
  // filename: substring matching here let `tool` (from "Institute of Machine Tool
  // Technology", Applied) claim `iscar-tools`, an unsent posting. Same false-positive
  // shape the GENERIC list was added to patch, one level down.
  if (slugs.some((s) => distinctiveWords(s).some((w) => fileWords.has(w)))) return true;

  // Concatenated filenames have no word boundary to match on — `peelregion` for
  // "Region of Peel". Substring is the only way in, so require the slug's words to
  // cover most of the filename's company part instead of any one of them.
  return slugs.some((s) => {
    // At least one distinctive word has to be there — `global` alone must not carry a
    // match — but the coverage itself counts every word of the slug, generic included.
    // `globalelite` is covered 11/11 by "Global Elite" and would fail on `elite` alone.
    if (!distinctiveWords(s).some((w) => low.includes(w))) return false;
    const covered = s.split('-').filter((w) => w.length > 2 && low.includes(w));
    const letters = low.replace(/[^a-z0-9]/g, '').length;
    return letters > 0 && covered.reduce((n, w) => n + w.length, 0) / letters >= 0.6;
  });
}

function buildPlan(outDir, slugs) {
  const plan = [];
  for (const f of readdirSync(outDir)) {
    if (statSync(join(outDir, f)).isDirectory()) continue;
    if (f === '.gitkeep') continue;

    const rule = RULES.find(([re]) => re.test(f));
    if (rule) { plan.push([f, rule[1]]); continue; }

    if (!/\.(pdf|md|txt|docx?)$/i.test(f)) continue;
    plan.push([f, matchesSentSlug(f, slugs) ? FOLDERS.sent : FOLDERS.unsent]);
  }
  return plan;
}

/**
 * Files already filed under Unsent/ whose tracker row has since flipped to a sent
 * status. The root-only pass above never descends into subfolders, so without this a CV
 * filed as unsent stays unsent forever — the application is sent, the folder still says
 * otherwise. Only this one direction is automated: Sent → Unsent would mean a row
 * moved backwards out of a sent status, which does not happen on its own.
 */
function planPromotions(outDir, slugs) {
  const dir = join(outDir, FOLDERS.unsent);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => {
    if (f === '.gitkeep' || statSync(join(dir, f)).isDirectory()) return false;
    return matchesSentSlug(f, slugs);
  });
}

/**
 * Handoffs are written into data/ and belong in data/handoffs/. Nothing else in data/ is
 * touched — it holds the tracker, the pipeline and the scan history.
 */
function planHandoffs() {
  const dataDir = join(ROOT, 'data');
  return readdirSync(dataDir)
    .filter((f) => /^handoff-.*\.md$/i.test(f) && !statSync(join(dataDir, f)).isDirectory());
}

function main() {
  const apply = process.argv.includes('--apply');
  const outDir = join(ROOT, 'output');
  if (!existsSync(outDir)) { console.error('output/ not found'); process.exit(1); }

  const slugs = sentSlugs();
  const plan = buildPlan(outDir, slugs);

  const handoffs = planHandoffs();
  const promotions = planPromotions(outDir, slugs);
  const byDir = plan.reduce((acc, [f, d]) => { (acc[d] ??= []).push(f); return acc; }, {});
  if (!plan.length && !handoffs.length && !promotions.length) {
    console.log('✅ Nothing to file — the roots of output/ and data/ are clean.');
    return;
  }
  if (promotions.length) {
    console.log(`\n${FOLDERS.unsent}/ -> ${FOLDERS.sent}/  (${promotions.length}) — application went out`);
    for (const f of promotions) console.log('   ' + f);
  }
  if (handoffs.length) {
    console.log(`\ndata/handoffs/  (${handoffs.length})`);
    for (const f of handoffs) console.log('   ' + f);
  }
  for (const dir of Object.keys(byDir).sort()) {
    console.log(`\noutput/${dir}/  (${byDir[dir].length})`);
    for (const f of byDir[dir]) console.log('   ' + f);
  }

  if (!apply) {
    const n = plan.length + handoffs.length + promotions.length;
    console.log(`\nDry run: ${n} file(s). Run it with --apply`);
    return;
  }

  const handoffDir = join(ROOT, 'data/handoffs');
  let movedHandoffs = 0;
  for (const f of handoffs) {
    mkdirSync(handoffDir, { recursive: true });
    const target = join(handoffDir, f);
    if (existsSync(target)) continue;
    renameSync(join(ROOT, 'data', f), target);
    movedHandoffs++;
  }

  const idxPath = join(ROOT, 'data/pdf-index.tsv');
  let idx = existsSync(idxPath) ? readFileSync(idxPath, 'utf8') : null;
  let moved = 0;
  const clashes = [];

  for (const [f, dir] of plan) {
    const dest = join(outDir, dir);
    mkdirSync(dest, { recursive: true });
    const target = join(dest, f);
    if (existsSync(target)) { clashes.push(`${dir}/${f}`); continue; }
    renameSync(join(outDir, f), target);
    if (idx !== null) idx = idx.split(`output/${f}`).join(`output/${dir}/${f}`);
    moved++;
  }

  let promoted = 0;
  for (const f of promotions) {
    const dest = join(outDir, FOLDERS.sent);
    mkdirSync(dest, { recursive: true });
    const target = join(dest, f);
    if (existsSync(target)) { clashes.push(`${FOLDERS.sent}/${f}`); continue; }
    renameSync(join(outDir, FOLDERS.unsent, f), target);
    if (idx !== null) idx = idx.split(`output/${FOLDERS.unsent}/${f}`).join(`output/${FOLDERS.sent}/${f}`);
    promoted++;
  }
  if (idx !== null) writeFileSync(idxPath, idx, 'utf8');

  const extras = [
    movedHandoffs ? `handoffs: ${movedHandoffs}` : null,
    promoted ? `promoted to ${FOLDERS.sent}: ${promoted}` : null,
  ].filter(Boolean);
  console.log(`\n✅ Filed: ${moved + movedHandoffs + promoted}${extras.length ? ` (${extras.join(', ')})` : ''}. data/pdf-index.tsv updated.`);
  if (clashes.length) {
    console.log(`⚠️  Skipped, a file of that name is already in the folder: ${clashes.join(', ')}`);
  }
}

main();
