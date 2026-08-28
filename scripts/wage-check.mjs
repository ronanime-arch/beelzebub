#!/usr/bin/env node
/**
 * wage-check.mjs — zero-token advertised-rate plausibility check.
 *
 * Why this exists: `modes/_custom.md` ("Sanity-Check the Advertised Rate Before
 * Scoring It") requires every posting's rate to be tested against the market band
 * for that occupation and region, because a wrong unit — an annual or monthly
 * figure typed into Job Bank's hourly field — is one of its most common defects,
 * and because an implausible rate is a LEGITIMACY signal, not a compensation
 * signal. Doing that check by hand meant a web search per posting. This does it
 * from a cached copy of Job Bank's own published wage tables, for free.
 *
 * The cache is `scripts/data/noc-wages.json`, refreshed with plain `fetch` from
 * jobbank.gc.ca — no browser, no Playwright, no model tokens, in either mode.
 *
 * Bands are Job Bank's published Low / Median / High per community-area, which is
 * exactly what `modes/_custom.md` wants compared against: they are the same source
 * an LMIA prevailing-wage argument leans on.
 *
 * IMPORTANT: this is a REPORT, never a gate, and never a pay filter. Pay stopped
 * being a scoring axis on 2026-08-03 (`modes/_profile.md` → "Your Comp Targets").
 * A rate below the band is NOT a finding here — low pay is never a blocker. Only
 * an implausibly HIGH rate is reported, and only as something to verify.
 *
 * Usage:
 *   node scripts/wage-check.mjs --noc 62010 --region kamloops --rate 38.40
 *   node scripts/wage-check.mjs --noc 13201 --region alberta --rate 36 --json
 *   node scripts/wage-check.mjs --list                 # what is cached
 *   node scripts/wage-check.mjs --list --noc 62010     # every region for one NOC
 *   node scripts/wage-check.mjs --refresh              # re-fetch from Job Bank
 *   node scripts/wage-check.mjs --refresh --noc 22221  # refresh one occupation
 *
 * Exit code: 0 always, except a lookup that matched nothing (2) or a refresh that
 * fetched nothing (1). A miss is "I have no band for this", never "the rate is bad".
 */

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const DATA_DIR = path.join(root, 'scripts', 'data');
const DATA_FILE = path.join(DATA_DIR, 'noc-wages.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';
const TIMEOUT_MS = 60_000;

/**
 * Job Bank market-report occupation IDs, one per NOC unit group we target.
 *
 * These are NOT the NOC codes — Job Bank keys its wage pages by an internal
 * occupation id, and each id resolves to one job title inside the unit group
 * (the wage table it serves covers the whole unit group). Verified 2026-08-04 by
 * opening each page. To add a NOC: find any Job Bank wage page for a title in
 * that unit group and take the number out of
 * /marketreport/wages-occupation/{ID}/{JURISDICTION}.
 */
const OCCUPATIONS = {
  '13201': { id: '26171', title: 'Supply chain coordinator - production', teer: 3, archetype: 'Supply Chain Coordination (primary)' },
  '12013': { id: '26151', title: 'Supply chain supervisor',               teer: 2, archetype: 'Supply Chain Supervision (primary)' },
  '22221': { id: '3772',  title: 'User support technician',               teer: 2, archetype: 'IT Support / Service Desk L1 (primary)' },
  '62010': { id: '16400', title: 'Sales supervisor - retail',             teer: 2, archetype: 'Retail Operations Supervision (secondary)' },
  '13110': { id: '24789', title: 'Administrative assistant',              teer: 3, archetype: 'Office Administration (secondary)' },
  '13112': { id: '25791', title: 'Medical administrative assistant',      teer: 3, archetype: 'adjacent to 13110 — usually wants a medical-secretary program' },
  '22311': { id: '26101', title: 'Security systems technician',           teer: 2, archetype: 'adjacent to 22221 — field install work; check the driving requirement first' },
  '92012': { id: '9642',  title: 'Food and beverage processing supervisor', teer: 2, archetype: 'adjacent to 12013 — production-floor supervision; NOT 62020 food service' },
};

/**
 * Jurisdictions to sweep. Each provincial page already carries every economic
 * region inside that province, so one fetch per province yields regional
 * granularity for free. Quebec is included only because the national page links
 * it; the search excludes Quebec (`modes/_profile.md` → Location Policy).
 */
const JURISDICTIONS = ['ca', 'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'ON', 'PE', 'SK', 'NT', 'NU', 'YT'];

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const asJson = has('--json');

// ── plausibility thresholds ────────────────────────────────────────────────────
// Straight out of modes/_custom.md: "If the advertised rate exceeds the market
// band for that role by roughly 1.5x or more, treat it as UNVERIFIED."
const FLAG_MEDIAN_MULTIPLE = 1.5;   // >= 1.5x the median  → unverified
const WATCH_MEDIAN_MULTIPLE = 1.25; // >= 1.25x the median → worth a question
const STALE_MONTHS = 18;            // Job Bank refreshes these roughly annually

// ── cache io ───────────────────────────────────────────────────────────────────

function loadCache() {
  if (!fs.existsSync(DATA_FILE)) return null;
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { return null; }
}

function saveCache(cache) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(cache, null, 2) + '\n', 'utf8');
}

// ── refresh: scrape Job Bank's published wage table ────────────────────────────

const decode = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&[a-z]+;/gi, ' ');

const stripTags = (s) => decode(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/**
 * Parse `<table id="wage-occ-report-prov">`. Each row is one community/area:
 * the name sits in the leading <th>, and Low / Median / High are the <td>s whose
 * `headers` attribute ends in header_min / header_avg / header_max.
 */
function parseWageTable(html) {
  // Provincial/territorial pages use `wage-occ-report-prov`; the national page
  // (jurisdiction `ca`) uses `wage-occ-report-nat`. Same column layout.
  const tableMatch = html.match(/<table[^>]*id=["']wage-occ-report-(?:prov|nat)["'][\s\S]*?<\/table>/i);
  if (!tableMatch) return [];
  const body = tableMatch[0].replace(/[\s\S]*?<tbody>/i, '');

  const rows = [];
  for (const rowMatch of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const row = rowMatch[1];

    const thMatch = row.match(/<th[^>]*>([\s\S]*?)<\/th>/i);
    if (!thMatch) continue;
    const region = stripTags(thMatch[1]);
    if (!region) continue;

    const cell = (suffix) => {
      const m = row.match(new RegExp(`<td[^>]*headers=["'][^"']*header_${suffix}["'][^>]*>([\\s\\S]*?)</td>`, 'i'));
      if (!m) return null;
      const num = stripTags(m[1]).match(/(\d+(?:\.\d+)?)/);
      return num ? Number(num[1]) : null;
    };

    const low = cell('min'), median = cell('avg'), high = cell('max');
    // Job Bank prints "N/A" where a region's sample is too small to publish.
    if (low === null && median === null && high === null) {
      rows.push({ region, low: null, median: null, high: null, published: false });
      continue;
    }
    rows.push({ region, low, median, high, published: true });
  }
  return rows;
}

async function fetchWagePage(occId, jurisdiction) {
  const url = `https://www.jobbank.gc.ca/marketreport/wages-occupation/${occId}/${jurisdiction}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctrl.signal });
    if (!res.ok) return { url, error: `HTTP ${res.status}` };
    const html = await res.text();
    const updated = stripTags((html.match(/These wages were updated on ([^<.]+)/i) || [])[1] || '');
    return { url, rows: parseWageTable(html), updated: updated || null };
  } catch (e) {
    return { url, error: String(e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function refresh() {
  const only = val('--noc');
  const nocs = only ? [only] : Object.keys(OCCUPATIONS);
  const cache = loadCache() || { as_of: null, source: 'jobbank.gc.ca /marketreport/wages-occupation', occupations: {} };

  let fetched = 0, failed = 0;
  for (const noc of nocs) {
    const occ = OCCUPATIONS[noc];
    if (!occ) {
      console.error(`⚠️  NOC ${noc} is not registered. Add it to OCCUPATIONS with its Job Bank occupation id.`);
      failed++;
      continue;
    }
    const entry = { ...occ, noc, regions: {}, jobbank_updated: null, sources: [] };

    // Sequential on purpose: 13 pages per occupation is small, and Job Bank
    // throttles bursts. Economy over speed (see MEMORY.md).
    for (const j of JURISDICTIONS) {
      const r = await fetchWagePage(occ.id, j);
      if (r.error) { console.error(`   ✗ ${noc} ${j}: ${r.error}`); failed++; continue; }
      if (!r.rows.length) { console.error(`   ✗ ${noc} ${j}: wage table not found`); failed++; continue; }
      for (const row of r.rows) {
        const key = normKey(row.region);
        // A province page and the national page both print "Canada"; keep the
        // first, they agree.
        if (!entry.regions[key]) entry.regions[key] = { name: row.region, ...row, jurisdiction: j };
      }
      entry.jobbank_updated = entry.jobbank_updated || r.updated;
      entry.sources.push(r.url);
      fetched++;
      if (!asJson) process.stdout.write(`\r   ${noc} ${occ.title} — ${entry.sources.length}/${JURISDICTIONS.length} pages, ${Object.keys(entry.regions).length} areas`);
    }
    if (!asJson) process.stdout.write('\n');
    cache.occupations[noc] = entry;
  }

  cache.as_of = new Date().toISOString().slice(0, 10);
  saveCache(cache);

  const areas = Object.values(cache.occupations).reduce((n, o) => n + Object.keys(o.regions).length, 0);
  if (asJson) console.log(JSON.stringify({ ok: fetched > 0, fetched, failed, occupations: Object.keys(cache.occupations).length, areas, file: path.relative(root, DATA_FILE) }, null, 2));
  else console.log(`\n✅ ${fetched} pages fetched, ${failed} failed · ${Object.keys(cache.occupations).length} occupations · ${areas} community-areas cached\n📄 ${path.relative(root, DATA_FILE)}`);

  return fetched > 0 ? 0 : 1;
}

// ── lookup ─────────────────────────────────────────────────────────────────────

const normKey = (s) => String(s).toLowerCase()
  .replace(/[–—]/g, '-')
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '');

/** Rank cached areas against a free-text region: exact key, then substring. */
function findRegions(occEntry, query) {
  const q = normKey(query);
  const entries = Object.entries(occEntry.regions);
  const exact = entries.filter(([k]) => k === q);
  if (exact.length) return exact;
  const partial = entries.filter(([k, v]) => k.includes(q) || q.includes(k) || normKey(v.name).includes(q));
  return partial.sort((a, b) => a[0].length - b[0].length);
}

function verdictFor(rate, band) {
  if (!band.published || band.median == null) {
    return { verdict: 'no-band', note: 'Job Bank does not publish a wage for this occupation in this area (sample too small). Fall back to the provincial or national row.' };
  }
  const mult = rate / band.median;
  const aboveHigh = band.high != null && rate > band.high;

  // Deliberately asymmetric. A rate under the band is not reported as a finding:
  // pay is not a filter (modes/_profile.md → Your Comp Targets).
  if (mult >= FLAG_MEDIAN_MULTIPLE || aboveHigh) {
    return {
      verdict: 'unverified',
      note: [
        `${mult.toFixed(2)}x the published median`,
        aboveHigh ? `and above the published High of $${band.high.toFixed(2)}` : null,
        '→ treat the figure as UNVERIFIED, not as a compensation strength.',
        'Likeliest cause is an annual or monthly figure typed into the hourly field;',
        'check it as rate x weekly hours x 52 and see whether that lands on a plausible salary.',
        'Make "is this figure hourly or annual?" the first HR verification question.',
      ].filter(Boolean).join(' '),
    };
  }
  if (mult >= WATCH_MEDIAN_MULTIPLE) {
    return { verdict: 'watch', note: `${mult.toFixed(2)}x the published median — inside the band but on the high side. Worth one question, not a legitimacy finding on its own.` };
  }
  return { verdict: 'plausible', note: `${mult.toFixed(2)}x the published median — an ordinary market rate for this occupation and area.` };
}

function annualCheck(rate, hours = 40) {
  return { weekly_hours: hours, implied_annual: Math.round(rate * hours * 52) };
}

function monthsSince(iso) {
  if (!iso) return null;
  const then = new Date(iso), now = new Date();
  return (now.getFullYear() - then.getFullYear()) * 12 + (now.getMonth() - then.getMonth());
}

function staleness(cache) {
  const m = monthsSince(cache.as_of);
  if (m == null) return null;
  return m >= STALE_MONTHS
    ? `⚠️  Cache is ${m} months old (as_of ${cache.as_of}). Re-run with --refresh.`
    : null;
}

function doList(cache) {
  const only = val('--noc');
  const out = [];
  for (const [noc, occ] of Object.entries(cache.occupations)) {
    if (only && noc !== only) continue;
    if (only) {
      for (const [, band] of Object.entries(occ.regions)) {
        out.push({ noc, teer: occ.teer, region: band.name, low: band.low, median: band.median, high: band.high });
      }
    } else {
      out.push({ noc, teer: occ.teer, title: occ.title, archetype: occ.archetype, areas: Object.keys(occ.regions).length, jobbank_updated: occ.jobbank_updated });
    }
  }
  if (asJson) { console.log(JSON.stringify({ as_of: cache.as_of, rows: out }, null, 2)); return 0; }

  console.log(`\n📊 Cached Job Bank wage bands — as_of ${cache.as_of}\n`);
  if (only) {
    const w = Math.max(...out.map(r => r.region.length), 20);
    console.log(`${'Community/Area'.padEnd(w)}  ${'Low'.padStart(8)} ${'Median'.padStart(8)} ${'High'.padStart(8)}`);
    console.log('─'.repeat(w + 28));
    for (const r of out) {
      const f = (n) => n == null ? '   —   ' : `$${n.toFixed(2)}`.padStart(8);
      console.log(`${r.region.padEnd(w)}  ${f(r.low)} ${f(r.median)} ${f(r.high)}`);
    }
  } else {
    for (const r of out) console.log(`  NOC ${r.noc} · TEER ${r.teer} · ${r.title}\n      ${r.areas} community-areas · Job Bank updated ${r.jobbank_updated || 'n/a'}\n      ${r.archetype}`);
  }
  const s = staleness(cache);
  if (s) console.log(`\n${s}`);
  console.log();
  return 0;
}

function doCheck(cache) {
  const noc = val('--noc');
  const region = val('--region') || 'canada';
  const rate = Number(val('--rate'));
  const hours = Number(val('--hours')) || 40;

  const occ = cache.occupations[noc];
  if (!occ) {
    const msg = `No cached bands for NOC ${noc}. Known: ${Object.keys(cache.occupations).join(', ')}. Add it to OCCUPATIONS and run --refresh.`;
    if (asJson) console.log(JSON.stringify({ error: msg }, null, 2)); else console.error(`❌ ${msg}`);
    return 2;
  }

  const matches = findRegions(occ, region);
  if (!matches.length) {
    const msg = `No cached area matching "${region}" for NOC ${noc}. Try --list --noc ${noc} to see the areas.`;
    if (asJson) console.log(JSON.stringify({ error: msg }, null, 2)); else console.error(`❌ ${msg}`);
    return 2;
  }

  const [, band] = matches[0];
  const v = Number.isFinite(rate) ? verdictFor(rate, band) : { verdict: 'no-rate', note: 'No --rate given; band reported only.' };
  const result = {
    noc, teer: occ.teer, occupation: occ.title, archetype: occ.archetype,
    area: band.name, jurisdiction: band.jurisdiction,
    band: { low: band.low, median: band.median, high: band.high, published: band.published },
    advertised_rate: Number.isFinite(rate) ? rate : null,
    multiple_of_median: Number.isFinite(rate) && band.median ? Number((rate / band.median).toFixed(2)) : null,
    verdict: v.verdict, note: v.note,
    unit_misfiling_check: Number.isFinite(rate) ? annualCheck(rate, hours) : null,
    also_matched: matches.slice(1, 4).map(([, b]) => b.name),
    as_of: cache.as_of, source: occ.sources?.[0] || null,
  };

  if (asJson) { console.log(JSON.stringify(result, null, 2)); return 0; }

  const icon = { plausible: '✅', watch: '⚠️ ', unverified: '⛔', 'no-band': '❓', 'no-rate': 'ℹ️ ' }[v.verdict];
  const f = (n) => n == null ? '—' : `$${n.toFixed(2)}`;
  console.log(`\n${icon} NOC ${noc} · TEER ${occ.teer} · ${occ.title}`);
  console.log(`   Area:       ${band.name}`);
  console.log(`   Band:       low ${f(band.low)} · median ${f(band.median)} · high ${f(band.high)}   (Job Bank, as_of ${cache.as_of})`);
  if (Number.isFinite(rate)) {
    console.log(`   Advertised: $${rate.toFixed(2)}/h${result.multiple_of_median ? `  →  ${result.multiple_of_median}x median` : ''}`);
    console.log(`   Unit check: $${rate.toFixed(2)} x ${hours} h x 52 = $${result.unit_misfiling_check.implied_annual.toLocaleString('en-CA')}/year`);
  }
  console.log(`   Verdict:    ${v.verdict.toUpperCase()} — ${v.note}`);
  if (result.also_matched.length) console.log(`   Also matched: ${result.also_matched.join(' · ')}`);
  const s = staleness(cache);
  if (s) console.log(`\n   ${s}`);
  console.log();
  return 0;
}

// ── main ───────────────────────────────────────────────────────────────────────

if (has('--refresh')) {
  process.exit(await refresh());
}

const cache = loadCache();
if (!cache) {
  console.error('❌ No cached wage data. Run:  node scripts/wage-check.mjs --refresh');
  process.exit(1);
}

if (has('--list')) process.exit(doList(cache));
if (val('--noc')) process.exit(doCheck(cache));

console.log(`
Usage:
  node scripts/wage-check.mjs --noc 62010 --region kamloops --rate 38.40
  node scripts/wage-check.mjs --noc 13201 --region alberta --rate 36 --json
  node scripts/wage-check.mjs --list                 # cached occupations
  node scripts/wage-check.mjs --list --noc 62010     # every area for one NOC
  node scripts/wage-check.mjs --refresh              # re-fetch from Job Bank
  node scripts/wage-check.mjs --refresh --noc 22221  # refresh one occupation

Optional: --hours N (default 40) for the annual-misfiling check · --json

Cached: ${Object.keys(cache.occupations).join(', ')} · as_of ${cache.as_of}
${staleness(cache) || ''}
`);
