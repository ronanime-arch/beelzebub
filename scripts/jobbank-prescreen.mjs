#!/usr/bin/env node
/**
 * jobbank-prescreen.mjs — zero-token hard-gate prescreen for Job Bank postings.
 *
 * Rationale (measured, not assumed): of the first five Job Bank evaluations run
 * through a model worker, three SKIPs were decided by facts that Job Bank already
 * serves in plain HTML — a sub-floor wage, a `Languages: Bilingual` requirement,
 * and a years-of-experience bar. Rediscovering those with a ~68k-token worker is
 * pure waste. This reads them for free.
 *
 * Retuned 2026-08-03 for the permanent-residence objective. The decisive change:
 * Job Bank publishes the NOC as a discrete field
 * (`<span class="aa_jobbank_job_noccode">14400</span>`), so the TEER — the second
 * digit — is readable for free. TEER 4/5 postings no longer count toward Express
 * Entry, and at a national search volume they are the bulk of the results. Killing
 * them here, before a model ever sees them, is where the token budget is saved.
 * The wage floor was removed in the same pass: pay is no longer a filter.
 *
 * Two extraction branches, because Job Bank has two kinds of page:
 *   - Native postings carry an "Overview" block with Languages / Education /
 *     Experience as discrete fields.
 *   - Aggregated postings (Talent.com, CareerBeacon, indeed.com ...) carry only a
 *     free-text description, so requirements are matched by pattern instead.
 * Both carry RDFa wage markup (`minValue` / `maxValue` / `unitText`).
 *
 * This is a REPORT, never a gate. It does not write to pipeline.md, the tracker,
 * or scan-history. `verdict: fail` means "a stated requirement contradicts the
 * profile" — the user decides what to do with it. Anything unreadable is
 * `verdict: unknown` and must still be evaluated normally. Exit code always 0.
 *
 * Usage:
 *   node scripts/jobbank-prescreen.mjs [--url URL]... [--concurrency N] [--json] [--refresh]
 *                                      [--teer 2,3] [--max-experience N]
 *
 * Pages are cached in batch/jobbank-pages/ for 24 hours; --refresh re-downloads.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const ci = args.indexOf('--concurrency');
const CONCURRENCY = ci >= 0 ? Math.max(1, Number(args[ci + 1]) || 4) : 4;
const TIMEOUT_MS = 60_000;

/**
 * Page cache. One posting page carries everything three tools want: the NOC read here,
 * the requirement text `jobbank-local.mjs --soft-all` runs the predicate over, and the
 * `validThrough` date. Without a cache each of them fetched it separately and every rerun
 * fetched it again — four runs over one 182-posting search on 2026-08-21/22 came to about
 * 700 downloads where 182 were needed, which is also what made rechecking a small script
 * change expensive.
 *
 * TTL is a day: postings change rarely, and `--refresh` forces a reload when it matters
 * (liveness, a re-read after the employer edits). A cache write failure is never fatal —
 * the page is already in hand.
 */
const PAGE_CACHE = path.join(root, 'batch/jobbank-pages');
const PAGE_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH = args.includes('--refresh');

export function pageCachePath(url) {
  const id = String(url).match(/jobposting\/(\d+)/)?.[1];
  return id ? path.join(PAGE_CACHE, `${id}.html`) : null;
}

/** Cached page HTML, or null when nothing fresh is stored. */
export function cachedPage(url, { maxAgeMs = PAGE_TTL_MS } = {}) {
  const f = pageCachePath(url);
  if (!f || !fs.existsSync(f)) return null;
  if (Date.now() - fs.statSync(f).mtimeMs > maxAgeMs) return null;
  return fs.readFileSync(f, 'utf8');
}

async function fetchPage(url, signal) {
  if (!REFRESH) {
    const hit = cachedPage(url);
    if (hit !== null) return { ok: true, html: hit, status: 200, cached: true };
  }
  const res = await fetch(url, { headers: UA, signal });
  if (!res.ok) return { ok: false, html: '', status: res.status, cached: false };
  const html = await res.text();
  const f = pageCachePath(url);
  if (f) {
    try {
      fs.mkdirSync(PAGE_CACHE, { recursive: true });
      fs.writeFileSync(f, html, 'utf8');
    } catch { /* the cache is a speed-up, not a requirement */ }
  }
  return { ok: true, html, status: res.status, cached: false };
}

// Profile-derived thresholds. Kept here rather than read from config/profile.yml
// so the numbers this screen enforces are visible at the point of enforcement.
//
// WAGE_FLOOR is gone (was 19). Pay stopped being a filter on 2026-08-03: a TEER
// 2/3 role paying less than the old warehouse work is still the better job,
// because only the former counts toward PR. The wage is still reported as a
// fact, and the unit-plausibility check still runs — that one is a legitimacy
// signal (an annual figure misfiled into the hourly field), not a pay filter.
// ─── Your thresholds ────────────────────────────────────────────────────────
// Both are yours to set, and both default to judging as little as possible.
//
// TEER: Express Entry counts TEER 0-3, so that is the default. Narrow it with
// --teer if your language level does not clear TEER 0/1, which need CLB 7 —
// then `--teer 2,3` is the honest band. TEER 4/5 never counts, whatever you pass.
//
// Experience: the number of years demanded before a posting reads as a real bar
// rather than boilerplate. Set it too low and everything fails: coordinator and
// supervisor postings routinely ask for 2 years, and failing all of them leaves
// nothing to evaluate.
const teerArg = args.indexOf('--teer');
const TEER_ALLOWED = new Set(
  teerArg !== -1 && args[teerArg + 1]
    ? args[teerArg + 1].split(',').map((n) => Number(n.trim())).filter((n) => !Number.isNaN(n))
    : [0, 1, 2, 3],
);
const expArg = args.indexOf('--max-experience');
const EXPERIENCE_YEARS_MAX = expArg !== -1 && args[expArg + 1] ? Number(args[expArg + 1]) : 3;

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' };

const urlFlags = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--url' && args[i + 1]) urlFlags.push(args[++i]);

let targets;
if (urlFlags.length) {
  targets = urlFlags.map(url => ({ url, label: '(--url)' }));
} else {
  const pipeline = fs.readFileSync(path.join(root, 'data', 'pipeline.md'), 'utf8');
  targets = [];
  for (const line of pipeline.split(/\r?\n/)) {
    if (!/^\s*-\s*\[\s*\]/.test(line)) continue;        // pending only
    const m = line.match(/https?:\/\/[^\s|]*jobbank\.gc\.ca\/[^\s|]*/i);
    if (!m) continue;
    const label = line.split('|').slice(1, 3).map(s => s.trim()).filter(Boolean).join(' — ');
    targets.push({ url: m[0], label: label || '(no label)' });
  }
}

const attr = (html, prop, name) => {
  const re = new RegExp(`property=["']${prop}["'][^>]*${name}=["']([^"']*)["']`, 'i');
  return html.match(re)?.[1] ?? null;
};
const inner = (html, prop) => {
  const re = new RegExp(`property=["']${prop}["'][^>]*>([^<]*)<`, 'i');
  return html.match(re)?.[1]?.trim() || null;
};

/** Value of a discrete Overview field, e.g. field(lines,'Languages') → 'Bilingual'. */
const field = (lines, name) => {
  const i = lines.indexOf(name);
  return i >= 0 && lines[i + 1] ? lines[i + 1] : null;
};

/** Leading year count in an experience phrase; months and "will train" → 0. */
export function years(phrase) {
  if (!phrase) return null;
  if (/experience an asset|will train|no experience/i.test(phrase)) return 0;
  if (/^\s*\d+\s*months?/i.test(phrase)) return 0;
  const m = phrase.match(/(\d+)\s*(?:\+|or more)?\s*years?/i);
  return m ? Number(m[1]) : null;
}

// A company advertising its own age is not stating a requirement. Measured
// 2026-08-14 on the pending queue: Viacore ("with over 50 years of experience
// delivering ...") and Fastik ("with over 20 years of experience delivering ...")
// both landed in the fail bucket on their own marketing copy. The discriminator
// is the words immediately before the number, not the number itself — capping
// implausible years would also have silently reclassified Martinrea's real
// "5-10 years of Supervisory/ management experience".
const COMPANY_TENURE = /\b(?:with|for|has|have|having|boasting|celebrating)\s+(?:over|more than|nearly|almost)?\s*$/i;

// `to` and a dash both open a range; take the floor, which is what the employer
// will actually accept. "5-10 years" is a 5-year bar, not a 10-year one.
const FREE_TEXT_EXPERIENCE = /(\d+)\s*(?:\+|or more)?\s*(?:(?:to|[-–—])\s*\d+\s*)?years?[^.]{0,40}?experience/gi;

/**
 * First years-of-experience phrase in free text that reads as a requirement.
 * Returns null when the only matches are the employer describing itself.
 */
export function freeTextExperience(flat) {
  const re = new RegExp(FREE_TEXT_EXPERIENCE.source, FREE_TEXT_EXPERIENCE.flags);
  let m;
  while ((m = re.exec(String(flat ?? ''))) !== null) {
    if (COMPANY_TENURE.test(String(flat).slice(Math.max(0, m.index - 24), m.index))) continue;
    return { years: Number(m[1]), phrase: m[0].trim() };
  }
  return null;
}

async function probe(t) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchPage(t.url, ctrl.signal);
    if (!res.ok) return { ...t, verdict: 'unknown', reasons: [`HTTP ${res.status}`], flags: [] };
    const html = res.html;

    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, '\n')
      .replace(/&nbsp;/g, ' ')
      .split('\n').map(s => s.trim()).filter(Boolean);

    // Everything past "Report a problem" is Job Bank chrome: the median-wage
    // explainer and a "Similar job postings" sidebar listing OTHER employers'
    // roles. Matching over it invents requirements — a warehouse posting picks up
    // "forklift" from three neighbouring forklift-operator ads. Cut it off.
    const end = text.findIndex(s => /^(Report a problem with this job posting|Job market information|Similar job postings)/i.test(s));
    const body = end > 0 ? text.slice(0, end) : text;
    const flat = body.join(' ');

    // Number(null) is 0, not NaN — a single-rate posting (minValue only) would
    // otherwise read as a $0.00 ceiling and fail the wage gate. Keep it NaN.
    // Annual rates arrive comma-grouped (content="43,680"), which Number() also
    // rejects; strip the separators before converting.
    const num = v => (v === null || v === '' ? NaN : Number(String(v).replace(/,/g, '')));
    const min = num(attr(html, 'minValue', 'content'));
    const max = num(attr(html, 'maxValue', 'content'));
    const unit = attr(html, 'unitText', 'content') || inner(html, 'unitText');
    const employment = (html.match(/property=["']employmentType["'][^>]*>([\s\S]*?)<\/span>\s*<\/li>/i)?.[1] || '')
      .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const city = inner(html, 'addressLocality');
    const postal = flat.match(/\b([A-Z]\d[A-Z])\s?(\d[A-Z]\d)\b/)?.[0] || null;
    const until = html.match(/property=["']validThrough["'][^>]*>\s*(\d{4}-\d{2}-\d{2})/i)?.[1] || null;
    const source = text[text.indexOf('Source') + 1] || null;

    const languages = field(body, 'Languages');
    const education = field(body, 'Education');
    const experience = field(body, 'Experience');

    const reasons = [];   // hard: a stated requirement contradicts the profile
    const flags = [];     // soft: worth a human look, never decisive alone

    // --- NOC / TEER: the first gate, and the cheapest -----------------------
    // Read from the discrete span in the RAW HTML, never from `flat`. The text
    // body carries "NOC 14400" strings in the market-information sidebar for
    // OTHER occupations; matching there would attribute a neighbouring ad's code
    // to this posting — the same class of bug the `Similar job postings` cutoff
    // above exists to prevent.
    const noc = html.match(/class=["']aa_jobbank_job_noccode["'][^>]*>\s*(\d{5})\s*</i)?.[1] || null;
    const teer = noc ? Number(noc[1]) : null;   // second digit IS the TEER level
    if (noc === null) {
      flags.push('NOC not published on the page — determine it from the duties');
    } else if (!TEER_ALLOWED.has(teer)) {
      reasons.push(`NOC ${noc} → TEER ${teer} — does not count toward Express Entry`);
    }

    // --- wage (reported, never gated) ---------------------------------------
    // Job Bank quotes some postings annually. Convert to an hourly equivalent at
    // full-time hours so the figure is comparable, and keep the original unit
    // visible so a quoted rate is never silently reinterpreted.
    const PER_HOUR = { HOUR: 1, WEEK: 1 / 40, MONTH: 12 / 2080, YEAR: 1 / 2080 };
    const u = (unit || '').toUpperCase().replace(/LY$/, '');
    const factor = PER_HOUR[u] ?? (/hour/i.test(flat.slice(0, 6000)) ? 1 : null);
    let wage = null;
    if (Number.isFinite(min)) {
      const top = Number.isFinite(max) ? max : min;
      const money = n => `$${n.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      wage = (min === top ? money(min) : `${money(min)}-${money(top)}`) + (u && u !== 'HOUR' ? `/${u.toLowerCase()}` : '');
      if (factor === null) {
        // Legitimacy signal, not a pay signal: usually an annual figure typed
        // into the hourly field. Kept after the floor was removed.
        flags.push(`wage ${wage} — unit not stated, verify hourly vs annual`);
      } else {
        const eqTop = top * factor;
        if (u && u !== 'HOUR') wage += ` (≈ $${eqTop.toFixed(2)}/h)`;
        // Implausibly high for any TEER 2/3 posting → almost always a misfiled
        // annual or monthly figure. Flag it; never let it read as a strength.
        if (eqTop > 60) flags.push(`wage ${wage} — implausible for this band, verify the unit`);
      }
    } else {
      flags.push('no wage published');
    }

    // --- experience: structured field first, free text as fallback ----------
    let expYears = years(experience);
    let expSrc = experience;
    if (expYears === null) {
      const m = freeTextExperience(flat);
      if (m) { expYears = m.years; expSrc = m.phrase; }
    }
    if (expYears !== null && expYears >= EXPERIENCE_YEARS_MAX) reasons.push(`experience: ${expSrc}`);
    else if (expYears) flags.push(`experience: ${expSrc}`);

    // --- language -----------------------------------------------------------
    if (/bilingual|french/i.test(languages || '')) reasons.push(`languages: ${languages}`);
    else if (/bilingual|fluent in french/i.test(flat)) flags.push('bilingual/French mentioned in description');

    // --- driving: hard disqualifier per profile (no licence, transit only) ---
    // Only an explicit licence or vehicle-ownership demand is disqualifying.
    // Job Bank's "Transportation/travel information: Own transportation" is a
    // softer field and is routinely printed next to "Public transportation is
    // available" — treating it as a licence requirement produces false rejects.
    //
    // The apostrophe class must stay wide: Job Bank mis-transcodes typographic
    // punctuation, so "driver's" reaches us as "driver?s" (also "What you?ll do").
    // A narrow ['’] class silently misses the user's hardest constraint.
    const APOS = `['’‘\`?]?`;
    const licenceRe = new RegExp(`valid (?:driver|driving)${APOS}s? licen|class [agdz]z? licen|\\b[ad]z licen|own vehicle|must have a car`, 'i');
    const licenceHit = flat.match(licenceRe);
    if (licenceHit) {
      // "Valid driver's license is an asset" is not a bar; a bare demand is.
      const ctx = flat.slice(licenceHit.index, licenceHit.index + 120);
      if (/\b(is an asset|an asset|preferred|nice to have|would be a plus)\b/i.test(ctx))
        flags.push(`driver licence mentioned as an asset, not required: "${ctx.slice(0, 60).trim()}…"`);
      else reasons.push('requires a driver licence / own vehicle');
    } else if (/own transportation/i.test(flat))
      flags.push(/public transportation is available/i.test(flat)
        ? 'says "own transportation", but also "public transportation is available"'
        : '"own transportation" listed — no transit note');

    // --- certificates and equipment tickets ---------------------------------
    // Whether a ticket is demanded or merely liked changes the answer, so read
    // the surrounding words rather than the bare keyword. Kept as flags, never a
    // hard reason: the screen knows what the posting asks for, not what the user
    // already holds — that call is the user's.
    // Retuned 2026-08-03: the forklift / Smart Serve / food-handler tickets
    // belonged to the TEER 4/5 search. TEER 2/3 postings gate on systems and
    // credentials instead, so those are what this now reads.
    for (const [label, re] of [
      ['post-secondary credential', /college diploma|university degree|bachelor|post-?secondary (?:diploma|degree|education)/i],
      ['WMS/ERP', /\bwms\b|warehouse management system|\berp\b|\bsap\b|oracle|netsuite|dynamics 365/i],
      ['Excel', /\bexcel\b|spreadsheet|pivot table|vlookup/i],
      ['ITIL', /\bitil\b/i],
      ['CompTIA A+', /comptia|\ba\+\s*certif|network\+|security\+/i],
      ['Microsoft/Azure cert', /\bmcsa\b|\bmcse\b|microsoft certified|azure (?:administrator|fundamentals|certif)/i],
      ['supply-chain designation', /\bcitt\b|\bapics\b|\bcscp\b|\bcpim\b|p\.?log\b|cscmp/i],
      ['WHMIS', /whmis/i],
    ]) {
      const hit = flat.match(re);
      if (!hit) continue;
      const ctx = flat.slice(Math.max(0, hit.index - 90), hit.index + 90);
      const required = /\b(valid certification|certifications? for|required|must have|must possess|licen)\b/i.test(ctx);
      const optional = /\b(preferred|an asset|nice to have|will train|willing to train)\b/i.test(ctx);
      flags.push(required && !optional
        ? `⚑ ${label} certification appears REQUIRED — "${ctx.replace(/\s+/g, ' ').trim().slice(0, 80)}…"`
        : `${label} mentioned${optional ? ' (preferred/asset only)' : ''}`);
    }

    if (/part[- ]time/i.test(employment)) flags.push('part time');
    if (/night|overnight|graveyard/i.test(flat)) flags.push('night shift mentioned');

    const verdict = reasons.length ? 'fail' : flags.length ? 'check' : 'pass';
    return { ...t, verdict, noc, teer, wage, unit, employment, city, postal, until, source, languages, education, experience, reasons, flags };
  } catch (err) {
    return { ...t, verdict: 'unknown', reasons: [err.name === 'AbortError' ? `timeout after ${TIMEOUT_MS} ms` : err.message], flags: [] };
  } finally {
    clearTimeout(timer);
  }
}

// Everything below is the CLI. Guarded so `import`ing this file for its parsers
// (tests do) never fires 100+ fetches at module load.
if (isMainModule(import.meta.url)) {
const results = [];
let cursor = 0;
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
    while (cursor < targets.length) {
      const t = targets[cursor++];
      results.push(await probe(t));
    }
  })
);

results.sort((a, b) => ({ fail: 0, check: 1, pass: 2, unknown: 3 })[a.verdict] - ({ fail: 0, check: 1, pass: 2, unknown: 3 })[b.verdict]);

if (asJson) {
  const by = v => results.filter(r => r.verdict === v).length;
  // Frequency table of the TEER 2/3 NOCs actually hiring right now — the reason
  // to run this across a national sweep rather than one posting at a time.
  const nocCounts = {};
  for (const r of results) {
    if (!r.noc || !TEER_ALLOWED.has(r.teer)) continue;
    nocCounts[r.noc] = (nocCounts[r.noc] || 0) + 1;
  }
  console.log(JSON.stringify({
    today: new Date().toISOString().slice(0, 10),
    thresholds: { teer_allowed: [...TEER_ALLOWED], experience_years_max: EXPERIENCE_YEARS_MAX },
    total: results.length, fail: by('fail'), check: by('check'), pass: by('pass'), unknown: by('unknown'),
    in_band_noc_counts: Object.fromEntries(Object.entries(nocCounts).sort((a, b) => b[1] - a[1])),
    results,
  }, null, 2));
} else {
  const icon = { fail: '⛔', check: '⚠️ ', pass: '✅', unknown: '❓' };
  for (const r of results) {
    const band = r.noc ? `${r.noc}/T${r.teer}` : 'NOC ?';
    console.log(`${icon[r.verdict]} ${r.verdict.padEnd(7)} ${band.padEnd(11)} ${(r.wage || '—').padEnd(15)} ${(r.city || '').padEnd(12)} ${r.label.slice(0, 44)}`);
    for (const x of r.reasons) console.log(`      ⛔ ${x}`);
    for (const x of r.flags) console.log(`      ·  ${x}`);
  }
  const by = v => results.filter(r => r.verdict === v).length;
  const nocCounts = {};
  for (const r of results) {
    if (!r.noc || !TEER_ALLOWED.has(r.teer)) continue;
    nocCounts[r.noc] = (nocCounts[r.noc] || 0) + 1;
  }
  console.log(`\n── ${results.length} postings · TEER ${[...TEER_ALLOWED].join('/')} only · experience bar ${EXPERIENCE_YEARS_MAX}y ──`);
  console.log(`⛔ fail ${by('fail')}   ⚠️  check ${by('check')}   ✅ pass ${by('pass')}   ❓ unknown ${by('unknown')}`);
  const ranked = Object.entries(nocCounts).sort((a, b) => b[1] - a[1]);
  if (ranked.length) {
    console.log(`\nIn-band NOCs seen: ${ranked.map(([n, c]) => `${n} ×${c}`).join('  ')}`);
  }
  console.log(`\n"fail" = a stated requirement contradicts the profile. It is a recommendation, not a deletion:`);
  console.log(`nothing was written to pipeline.md, the tracker, or scan history.`);
}
}
