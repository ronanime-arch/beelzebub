#!/usr/bin/env node
/**
 * jobbank-local.mjs — Job Bank search within a radius of a postal code, checked against
 * what has already been seen and grouped by NOC/TEER.
 *
 * Why: assembling this slice by hand took six steps — eight result pages via curl, pulling
 * the cards out with a regex, prescreening all 182 in a row, then checking them against the
 * tracker and the queue one by one. The queries configured in `portals.yml` do not cover it:
 * those carry their own keywords and span all of Canada, while this is a radius from an
 * address plus the `fsrc=16` filter (only postings hosted on Job Bank itself).
 *
 * Two things that manual pass revealed, and which this script exists for:
 *
 *   1. `locationstring` in the URL is cosmetic — the filtering is done by `pst` (postal
 *      code) plus `d` (radius).
 *   2. Of the 182 found, nearly every one was new — but not all: one had already surfaced
 *      two weeks earlier and been closed out. Prescreening a posting that was already dealt
 *      with wastes network and risks re-litigating a decision that was already made, so the
 *      check against past decisions runs BEFORE the prescreen.
 *
 * Known: `fsrc=16` excludes postings relayed from indeed.com. They are invisible entirely —
 * lift it with `--all-sources`.
 *
 * READ AND REPORT ONLY. Writes to `output/`. Never touches `data/pipeline.md`,
 * `data/scan-history.tsv` or the tracker: filling the queue is a separate human decision.
 *
 * Usage:
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --radius 5
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --radius 10 --prescreen
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --radius 5 --no-remote
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --all-sources --any-term
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --prescreen --out output/x.md
 *   node scripts/jobbank-local.mjs --from-url "<url>" --prescreen --soft-all
 *
 * `--from-url` keeps every parameter verbatim and substitutes only `page` — for a query
 * assembled in the browser using filters these flags do not expose.
 *
 * `--radius` is not a free number: Job Bank steps it in multiples of 5, from 5 to 500 km. An
 * unsupported value is ignored SILENTLY rather than rejected, so the count comes back for some
 * other radius and looks legitimate — which is why this warns instead of trusting the input.
 *
 * `fskl` is the Work location filter, and a `+` before the value means "add to the results",
 * not "narrow them". Measured over a 5 km radius: without it 148 results, `fskl=15141` alone
 * 28, `fskl=+15141` exactly 176 = 148 + 28, with the 148 a strict subset. `15141` is Remote:
 * a radius search from a postal code drops remote postings, since they are not "nearby".
 * So it is added by default; `--no-remote` removes it.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import * as yaml from 'js-yaml';

import { classify } from './soft-requirements.mjs';
import { cachedPage } from './jobbank-prescreen.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_PAGES = 40; // safety net: 25 cards a page, 1000 postings covers any radius
const BODY_CACHE = path.join(ROOT, 'batch/jobbank-cache'); // posting body, so it is not fetched twice

// Signal weight sits on top of `classify()` and does NOT replace its verdict. The predicate
// itself and the ATS path are unchanged: there `preferred` is typed by a person into the text.
//
// On Job Bank the form prints it. Measured over 36 TEER 0/1 postings verdicted `pass`: in
// 28 of them the signal is exactly one, and it is `preferred`. The `on-the-job training` and
// `mentorship` fields, by contrast, come from the "Support for youths / newcomers /
// Indigenous people" blocks, which the employer ticks deliberately.
//
// Hence the split: `preferred` is boilerplate, everything else was set deliberately.
// The word is identical in the template and in free text; parsing cannot tell them apart,
// so this is a simplification, not a fact about any individual posting.
const TEMPLATE_SIGNALS = new Set(['preferred']);
const strongOf = (soft) => (soft?.signals || []).filter((x) => !TEMPLATE_SIGNALS.has(x));

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const FROM_URL = val('--from-url');
const POSTAL = (val('--postal') || '').replace(/\s+/g, '').toUpperCase();
const RADIUS = val('--radius', '5');
// Job Bank steps the radius in multiples of 5, from 5 to 500 km. Anything else is ignored
// SILENTLY — no error, just a result set for some other radius, which looks legitimate. Warn
// rather than reject: the accepted range may differ elsewhere, and guessing wrong would block
// a search that would have worked.
if (!/^\d+$/.test(String(RADIUS)) || Number(RADIUS) % 5 !== 0 || Number(RADIUS) < 5 || Number(RADIUS) > 500) {
  console.error(`⚠  --radius ${RADIUS}: Job Bank accepts multiples of 5 from 5 to 500 km.`);
  console.error('   Anything else is ignored silently, so the count may be for a different radius.');
}
const PRESCREEN = has('--prescreen');
const ALL_SOURCES = has('--all-sources');
const NO_REMOTE = has('--no-remote');
const ANY_TERM = has('--any-term');
const NO_SOFT = has('--no-soft');
// By default the predicate runs over TEER 2-3 only: the gate has already excluded the rest,
// and every check is a page download. `--soft-all` lifts that tie — it exists for the case
// where the TEER gate is off and the band stops being what decides.
const SOFT_ALL = has('--soft-all');
const CONCURRENCY = val('--concurrency', '5');

if (!POSTAL && !FROM_URL) {
  console.error('usage: node scripts/jobbank-local.mjs --postal <M5V3L9> [--radius 5] [--prescreen] [--all-sources] [--any-term] [--no-remote] [--out path]');
  console.error('   or: node scripts/jobbank-local.mjs --from-url "<full Job Bank search URL>" [--prescreen]');
  process.exit(1);
}

// `--from-url` keeps every parameter as-is and substitutes only `page`: a query assembled in
// the browser may carry filters these flags do not expose.
const BASE = FROM_URL ? new URL(FROM_URL) : null;
const label = () => (BASE
  ? `${BASE.searchParams.get('d') || '?'} km from ${(BASE.searchParams.get('pst') || '?').toUpperCase()} (--from-url)`
  : `${RADIUS} km from ${POSTAL}`);
const slug = () => (BASE
  ? `${(BASE.searchParams.get('pst') || 'url').toUpperCase()}-${BASE.searchParams.get('d') || 'x'}km`
  : `${POSTAL}-${RADIUS}km`);

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function searchUrl(page) {
  if (BASE) {
    const u = new URL(BASE);
    u.searchParams.set('page', String(page));
    return u.toString();
  }
  const p = new URLSearchParams({ pst: POSTAL, d: RADIUS, flg: 'E', page: String(page), sort: 'M' });
  if (!ANY_TERM) p.set('fper', 'F');       // full time
  if (!ALL_SOURCES) p.set('fsrc', '16');   // hosted on Job Bank only
  // Work location = Remote, unioned with the radius (`+`), not narrowing it. Without it the
  // results lose every remote posting: a postal-code search does not count them as "nearby".
  if (!NO_REMOTE) p.set('fskl', '+15141');
  return `https://www.jobbank.gc.ca/jobsearch/jobsearch?${p}`;
}

const clean = (s) => (s ? s.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim() : '');

/** Cards from a results page. Split on `<article `, not on `</article>`: a card is longer
 *  than any reasonable window, and a lazy match cut it off mid-word. */
function parseCards(html) {
  const out = [];
  for (const blk of html.split('<article ').slice(1)) {
    const id = (blk.match(/jobposting\/(\d+)/) || [])[1];
    if (!id) continue;
    out.push({
      id,
      url: `https://www.jobbank.gc.ca/jobsearch/jobposting/${id}`,
      title: clean((blk.match(/<span class="noctitle">([\s\S]*?)<\/span>/) || [])[1]),
      employer: clean((blk.match(/<li class="business">([\s\S]*?)<\/li>/) || [])[1]),
      location: clean((blk.match(/<li class="location">([\s\S]*?)<\/li>/) || [])[1]).replace(/^Location\s*/, ''),
      posted: clean((blk.match(/<li class="date">([\s\S]*?)<\/li>/) || [])[1]),
    });
  }
  return out;
}

async function fetchAllPages() {
  const seen = new Map();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetch(searchUrl(page), { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`page ${page}: HTTP ${res.status}`);
    const html = await res.text();
    if (total == null) {
      const m = html.match(/>\s*([\d,]+)\s*<\/span>\s*results/i) || html.match(/([\d,]+)\s+results/i);
      if (m) total = parseInt(m[1].replace(/,/g, ''), 10);
    }
    const cards = parseCards(html);
    const before = seen.size;
    for (const c of cards) if (!seen.has(c.id)) seen.set(c.id, c);
    process.stderr.write(`  page ${page}: +${seen.size - before} (total ${seen.size})\r`);
    // An empty page, or no new cards at all — the results are exhausted.
    if (!cards.length || seen.size === before) break;
    if (total != null && seen.size >= total) break;
  }
  process.stderr.write('\n');
  return { postings: [...seen.values()], reported: total };
}

/** Everywhere a posting could already have surfaced. One disk pass, then lookups by id. */
function knownIndex() {
  const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  const dir = (p, re) => {
    try {
      return fs.readdirSync(path.join(ROOT, p), { withFileTypes: true })
        .flatMap((e) => (e.isDirectory()
          ? dir(path.join(p, e.name), re)
          : (re.test(e.name) ? [read(path.join(ROOT, p, e.name))] : [])));
    } catch { return []; }
  };
  return {
    // Dealt with: a decision on this posting already exists. No prescreen is run.
    hard: {
      tracker: read(path.join(ROOT, 'data/applications.md')),
      report: dir('reports', /\.md$/).join('\n'),
      'scan-history': read(path.join(ROOT, 'data/scan-history.tsv')),
    },
    // Seen before, but no decision was made. The prescreen runs, and a note is attached.
    // This script's own reports belong here too: without that separation the VERY FIRST run
    // makes every later one empty — "0 new", because the previous run wrote them itself.
    soft: {
      queue: read(path.join(ROOT, 'data/pipeline.md')),
      'earlier report': dir('output', /prescreen|queue-screened|screened-out|jobbank-local/i).join('\n'),
    },
  };
}

/** Archetype NOCs — from config/profile.yml, the single source. Never copied in here. */
function archetypeNocs() {
  try {
    const cfg = yaml.load(fs.readFileSync(path.join(ROOT, 'config/profile.yml'), 'utf8'));
    const arch = cfg?.target_roles?.archetypes || [];
    const set = new Set();
    for (const a of arch) for (const n of a.noc || []) set.add(String(n));
    return set;
  } catch {
    return new Set();
  }
}

/** Posting text for the predicate. Cached on disk: a Job Bank page does not change while the
 *  script gets run repeatedly. Empty text -> `unreadable`, never a rejection. */
async function bodyText(p) {
  fs.mkdirSync(BODY_CACHE, { recursive: true });
  const f = path.join(BODY_CACHE, `${p.id}.txt`);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  // The prescreen just fetched this same page for the NOC. Take it from that cache instead
  // of downloading the same URL twice in one run.
  const html = cachedPage(p.url) ?? await (async () => {
    const res = await fetch(p.url, { headers: { 'User-Agent': UA } });
    return res.ok ? res.text() : null;
  })();
  if (html === null) return '';
  const t = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
  const i = t.indexOf('Job details');
  const body = (i >= 0 ? t.slice(i) : t).slice(0, 20000);
  fs.writeFileSync(f, body, 'utf-8');
  return body;
}

/** The same predicate as for ATS (`soft-requirements.mjs`), over Job Bank text.
 *  A caveat to hold in mind when reading the output: the Tasks and Personal suitability lists
 *  on Job Bank are dropdown boilerplate, not the employer's own writing. The `required`
 *  trigger fires on prose there too. */
async function softScreen(list) {
  let n = 0;
  for (const p of list) {
    const text = await bodyText(p);
    p.soft = text.trim() ? classify(text) : { verdict: 'unreadable', reason: 'page could not be read' };
    p.strong = strongOf(p.soft);
    if (++n % 25 === 0 || n === list.length) process.stderr.write(`  predicate ${n}/${list.length}\r`);
  }
  process.stderr.write('\n');
}

function prescreen(urls) {
  if (!urls.length) return {};
  const args = [path.join(ROOT, 'scripts/jobbank-prescreen.mjs')];
  for (const u of urls) args.push('--url', u);
  args.push('--json', '--concurrency', String(CONCURRENCY));
  const raw = execFileSync(process.execPath, args, { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
  const byUrl = {};
  for (const r of JSON.parse(raw).results || []) byUrl[r.url] = r;
  return byUrl;
}

function line(p) {
  const s = p.screen;
  const head = `- **${p.employer || '?'}** — ${p.title || '?'}`;
  const seen = p.seenIn?.length ? ` _(seen in: ${p.seenIn.join(', ')})_` : '';
  if (!s) return `${head}${seen}\n  ${p.location} · posted ${p.posted}\n  ${p.url}`;
  const wage = s.wage ? `${s.wage}/${(s.unit || '').toLowerCase()}` : 'no rate published';
  const flags = s.flags?.length ? `\n  flags: ${s.flags.join(' · ')}` : '';
  const until = s.until ? ` · until ${s.until}` : '';
  const src = s.source && s.source !== 'Job Bank' ? ` · source ${s.source}` : '';
  let soft = '';
  if (p.soft) {
    const sig = p.soft.signals?.length ? ` (${p.soft.signals.join(', ')})` : '';
    const weight = p.soft.verdict !== 'pass' ? ''
      : p.strong?.length ? ' **weighty**'
      : ' _boilerplate_';
    soft = ` · predicate: \`${p.soft.verdict}\`${weight}${sig}`;
  }
  return `${head}${seen}\n  NOC ${s.noc || '?'} · TEER ${s.teer ?? '?'} · ${s.city || p.location} · ${wage} · ${s.employment || '—'}${until}${src} · prescreen: \`${s.verdict}\`${soft}${flags}\n  ${p.url}`;
}

async function main() {
  console.error(`⚙  Job Bank: ${label()}${BASE ? '' : (ALL_SOURCES ? '' : ' · hosted on Job Bank only')}${BASE ? '' : (ANY_TERM ? '' : ' · full time')}`);
  const { postings, reported } = await fetchAllPages();
  console.error(`📥 collected ${postings.length}${reported != null ? ` (the page claims ${reported})` : ''}`);

  const idx = knownIndex();
  const hit = (blobs, id) => Object.entries(blobs).filter(([, b]) => b.includes(id)).map(([k]) => k);
  for (const p of postings) {
    p.doneIn = hit(idx.hard, p.id);
    p.seenIn = hit(idx.soft, p.id);
  }
  const fresh = postings.filter((p) => !p.doneIn.length);
  const known = postings.filter((p) => p.doneIn.length);
  const shown = fresh.filter((p) => p.seenIn.length);
  console.error(`   to review: ${fresh.length} (of which already seen: ${shown.length}) · dealt with: ${known.length}`);

  if (PRESCREEN && fresh.length) {
    console.error(`⚙  prescreening the new ones (${fresh.length}, concurrency ${CONCURRENCY})...`);
    const byUrl = prescreen(fresh.map((p) => p.url));
    for (const p of fresh) p.screen = byUrl[p.url] || null;

    // Filters compose: first the hard TEER gate (the NOC is printed on the page), then the
    // text predicate. Running the predicate over TEER 4/5 is pointless — they are already
    // outside the counting band, and every check is a page download.
    if (!NO_SOFT) {
      const band = SOFT_ALL
        ? fresh
        : fresh.filter((p) => p.screen && (p.screen.teer === 2 || p.screen.teer === 3));
      if (band.length) {
        console.error(`⚙  soft-requirements predicate over ${SOFT_ALL ? 'everything' : 'TEER 2-3'} (${band.length})...`);
        await softScreen(band);
      }
    }
  }

  const ARCH = archetypeNocs();
  const date = today();
  const L = [];
  L.push(`# Job Bank — ${label()} (${date})`);
  L.push('');
  L.push(BASE
    ? `Query: \`${BASE.search.replace(/&?page=\d+/, '')}\` — parameters kept verbatim.`
    : `Filters: English${ANY_TERM ? '' : ' · Full time'}${ALL_SOURCES ? '' : ' · Posted on Job Bank'}${NO_REMOTE ? '' : ' · plus remote (fskl=+15141)'} · sorted by Best match.`);
  L.push(`Collected **${postings.length}**${reported != null ? ` (the results claim ${reported})` : ''} · to review **${fresh.length}** · already dealt with ${known.length}.`);
  const jbOnly = BASE ? BASE.searchParams.get('fsrc') === '16' : !ALL_SOURCES;
  if (jbOnly) L.push('');
  if (jbOnly) L.push('> `fsrc=16` excludes postings relayed from indeed.com — they are absent from these results entirely.');
  L.push('');
  L.push('**A report, not a selection.** Nothing was added to the queue and nothing ruled out.');
  L.push('');

  if (PRESCREEN) {
    const byTeer = {};
    for (const p of fresh) { const k = p.screen?.teer ?? '?'; byTeer[k] = (byTeer[k] || 0) + 1; }
    L.push('| TEER | n | counts toward PR |');
    L.push('|---|---|---|');
    for (const k of ['0', '1', '2', '3', '4', '5', '?']) {
      if (!byTeer[k]) continue;
      const ok = k === '2' || k === '3' ? 'yes' : (k === '0' || k === '1') ? 'no — needs CLB 7' : k === '?' ? '—' : 'no';
      L.push(`| ${k} | ${byTeer[k]} | ${ok} |`);
    }
    L.push('');

    const inBand = fresh.filter((p) => p.screen && (p.screen.teer === 2 || p.screen.teer === 3));
    if (!NO_SOFT && fresh.some((p) => p.soft)) {
      const pool = SOFT_ALL ? fresh : inBand;
      const c = (v) => pool.filter((p) => p.soft?.verdict === v).length;
      L.push(`The \`soft-requirements.mjs\` predicate — the same one used for ATS — was run over ${SOFT_ALL ? 'all results' : 'TEER 2-3'}:`);
      L.push(`\`pass\` ${c('pass')} · \`reject\` ${c('reject')} · \`no-signal\` ${c('no-signal')} · \`unreadable\` ${c('unreadable')}.`);
      L.push('');
      const passes = pool.filter((x) => x.soft?.verdict === 'pass');
      const strong = passes.filter((x) => x.strong?.length);
      L.push(`Of the \`pass\` rows, **${strong.length}** carry a weighty signal; ${passes.length - strong.length} carry only boilerplate \`preferred\`.`);
      const tally = {};
      for (const x of strong) for (const g of x.strong) tally[g] = (tally[g] || 0) + 1;
      if (Object.keys(tally).length) {
        L.push(`Weighty: ${Object.entries(tally).sort((m, n) => n[1] - m[1]).map(([k, v]) => `\`${k}\` ×${v}`).join(' · ')}.`);
      }
      L.push('');
      L.push('> The Tasks and Personal suitability lists on Job Bank are dropdown boilerplate, not');
      L.push('> the employer\'s own writing. The `required` trigger fires on ordinary prose there,');
      L.push('> so `reject` is weaker here than on ATS boards. Measured: `no-signal` came out 0 of');
      L.push('> 70 on Job Bank, against 40 of 432 on ATS. The template almost always inserts a word');
      L.push('> from the signal set, so `pass` says less here.');
      L.push('>');
      L.push('> Hence rows are marked **weighty** or _boilerplate_: `preferred` comes from the form,');
      L.push('> while `on-the-job training` and `mentorship` come from the support blocks an employer');
      L.push('> ticks deliberately. The word is identical in both cases and parsing cannot separate');
      L.push('> them — a simplification, not a fact about any one posting. `classify()`\'s verdict is unchanged.');
      L.push('');
    }
    const arch = inBand.filter((p) => ARCH.has(p.screen.noc));
    const rest = inBand.filter((p) => !ARCH.has(p.screen.noc));

    L.push(`## Archetypes — NOCs from \`config/profile.yml\` (${arch.length})`);
    L.push('');
    const groups = {};
    for (const p of arch) (groups[p.screen.noc] ||= []).push(p);
    for (const [noc, list] of Object.entries(groups).sort()) {
      L.push(`### NOC ${noc} (${list.length})`, '');
      for (const p of list.sort((m, n) => (n.strong?.length ? 1 : 0) - (m.strong?.length ? 1 : 0))) L.push(line(p));
      L.push('');
    }
    if (!arch.length) L.push('_None._', '');

    L.push(`## Everything else in TEER 2-3 (${rest.length})`);
    L.push('');
    L.push('These count toward Express Entry, but the profile was not built around these codes.');
    L.push('');
    for (const p of rest.sort((a, b) => (a.screen.noc || '').localeCompare(b.screen.noc || ''))) L.push(line(p));
    L.push('');

    const out = fresh.filter((p) => !p.screen || !(p.screen.teer === 2 || p.screen.teer === 3));
    L.push(`## Outside the TEER 2-3 band (${out.length})`);
    L.push('');
    L.push('TEER 0/1 fall out on language (CEC requires CLB 7); TEER 4/5 do not count at all.');
    L.push('');
    for (const p of out.sort((a, b) => ((a.screen?.teer ?? 9) - (b.screen?.teer ?? 9)))) L.push(line(p));
    L.push('');
  } else {
    L.push(`## New (${fresh.length})`);
    L.push('');
    L.push('NOC and TEER were not read — run with `--prescreen`.');
    L.push('');
    for (const p of fresh) L.push(line(p));
    L.push('');
  }

  L.push(`## Already dealt with (${known.length})`);
  L.push('');
  L.push('Present in the tracker, in reports or in `scan-history.tsv` — a decision already exists.');
  L.push('No prescreen was run. **This is not a rejection**: check how it actually ended before');
  L.push('working the posting again.');
  L.push('');
  for (const p of known) L.push(`${line(p)}\n  found in: ${p.doneIn.join(', ')}`);
  L.push('');

  const file = val('--out', `output/jobbank-local-${slug()}-${date}.md`);
  const abs = path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, L.join('\n'), 'utf-8');
  console.log(`collected ${postings.length} · to review ${fresh.length} · already dealt with ${known.length}`);
  console.log(`-> ${path.relative(ROOT, abs)}`);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error(`❌ ${e.message}`); process.exit(1); });
}
