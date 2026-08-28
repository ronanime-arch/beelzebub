#!/usr/bin/env node
/**
 * queue-geo.mjs — geographic slice of the data/pipeline.md queue, without hand-grepping.
 *
 * Why this exists — three mistakes made while filtering by hand:
 *
 *   1. FALSE HIT. The city list in the grep held `Maple` (for Maple, ON) and pulled in
 *      `Maple Ridge (BC)` — the other end of the country. Here cities match on whole
 *      word boundaries, and the province is verified separately.
 *   2. MISS. A posting covering two nearby cities never made the slice, because its
 *      queue row reads `2 Locations`. Such rows are expanded from the JD cache —
 *      otherwise the nearby jobs are exactly the ones lost.
 *   3. FALSE PROVINCE. A row whose location read `Ontario` turned out to be Ontario,
 *      CALIFORNIA. A province name in the location field does not prove the country —
 *      a US marker is checked for.
 *
 * Read-only. Writes to output/ with --out. Deletes nothing, changes no queue row,
 * rules nothing out: a slice picks what to work on, it never rejects the rest
 * (modes/_custom.md → «Nothing leaves the queue without his word»).
 *
 * Usage:
 *   node scripts/queue-geo.mjs --region gta
 *   node scripts/queue-geo.mjs --region golden-horseshoe --out output/queue-gta.md
 *   node scripts/queue-geo.mjs --region gta --json
 *   node scripts/queue-geo.mjs --city Mississauga --city Brampton
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const flags = (n) => args.reduce((a, v, i) => (v === `--${n}` && args[i + 1] ? [...a, args[i + 1]] : a), []);
const asJson = args.includes('--json');

const REGIONS = {
  gta: ['Toronto', 'North York', 'Scarborough', 'Etobicoke', 'East York', 'York',
    'Mississauga', 'Brampton', 'Caledon', 'Vaughan', 'Woodbridge', 'Concord', 'Maple',
    'Markham', 'Richmond Hill', 'Thornhill', 'Aurora', 'Newmarket', 'King City',
    'Pickering', 'Ajax', 'Whitby', 'Oshawa', 'Bolton', 'Malton', 'Rexdale', 'Agincourt',
    'Meadowvale', 'Streetsville', 'Port Credit'],
  'golden-horseshoe': ['Oakville', 'Burlington', 'Milton', 'Halton Hills', 'Georgetown',
    'Hamilton', 'Stoney Creek', 'Dundas', 'Ancaster', 'Grimsby', 'St. Catharines',
    'Niagara Falls', 'Welland', 'Brantford', 'Cambridge', 'Kitchener', 'Waterloo', 'Guelph',
    'Barrie', 'Bradford', 'Innisfil'],
};

// Cities whose name is shared with a city in another province or country. A match only
// counts alongside an Ontario marker — otherwise Maple Ridge (BC) and Ontario, CA pass.
const AMBIGUOUS = new Set(['Maple', 'York', 'Waterloo', 'Cambridge', 'London', 'Windsor', 'Ontario']);
const US_MARKER = /\b(CA|USA|United States|[A-Z]{2}\s*\d{5}|California|Texas|Illinois|Ohio|Michigan|New York)\b/;
const ON_MARKER = /\b(ON|Ont\.?|Ontario)\b/;

function cacheFile(url) {
  return path.join(ROOT, 'batch/ats-jd-cache', `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)}.json`);
}

/** Location is unreadable from the queue row and must be expanded from the JD cache. */
function isOpaque(loc) {
  return !loc || /^\d+\s+Locations?$/i.test(loc) || /Mobile Location/i.test(loc)
    || /^(Remote|Canada|Various|Multiple)$/i.test(loc.trim());
}

function citiesIn(text, wanted) {
  const found = [];
  for (const c of wanted) {
    // Whole word boundaries: `Maple` must not match inside `Maple Ridge`.
    const re = new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b(?!\\s+(Ridge|Bay|Falls\\s+City))`, 'i');
    if (re.test(text)) found.push(c);
  }
  return found;
}

function parsePipeline() {
  const p = path.join(ROOT, 'data/pipeline.md');
  return fs.readFileSync(p, 'utf8').split('\n')
    .filter((l) => l.startsWith('- [ ] '))
    .map((l) => {
      const parts = l.replace(/^- \[ \]\s*/, '').split(' | ').map((s) => s.trim());
      return { url: parts[0], company: parts[1] || '?', role: parts[2] || '?', location: parts[3] || '', raw: l };
    })
    .filter((r) => /^https?:\/\//.test(r.url));
}

function main() {
  const region = flag('region');
  const explicit = flags('city');
  const wanted = explicit.length ? explicit : (REGIONS[region] || []);
  if (!wanted.length) {
    console.error(`usage: node scripts/queue-geo.mjs --region <${Object.keys(REGIONS).join('|')}> | --city <Name> [--city ...]`);
    console.error('       --json · --out <path>');
    process.exit(1);
  }

  const rows = parsePipeline();
  const hits = [];
  const opaqueUnresolved = [];

  for (const r of rows) {
    let text = r.location;
    let via = 'queue row';

    if (isOpaque(r.location)) {
      const f = cacheFile(r.url);
      if (fs.existsSync(f)) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          if (j.ok && j.text) { text = `${j.location || ''} ${j.text}`; via = 'expanded from JD cache'; }
          else { opaqueUnresolved.push({ ...r, why: j.error || 'cache holds no text' }); continue; }
        } catch { opaqueUnresolved.push({ ...r, why: 'cache unreadable' }); continue; }
      } else {
        opaqueUnresolved.push({ ...r, why: 'no cache — run fetch-ats-jds.mjs' });
        continue;
      }
    }

    const found = citiesIn(text, wanted);
    if (!found.length) continue;

    // Province. An Ontario marker is required when the city is ambiguous, or when the
    // text carries a US signal.
    const us = US_MARKER.test(text);
    const on = ON_MARKER.test(text);
    const ambiguousOnly = found.every((c) => AMBIGUOUS.has(c));
    if (us && !on) continue;
    if (ambiguousOnly && !on) continue;

    hits.push({ ...r, cities: found, via, note: us && on ? 'text also carries a US marker — check' : null });
  }

  if (asJson) {
    console.log(JSON.stringify({ region: region || 'custom', wanted, hits, opaqueUnresolved }, null, 1));
    return;
  }

  const L = [];
  L.push(`# Queue — geographic slice${region ? `: ${region}` : ''}`);
  L.push('');
  L.push(`Pending total: ${rows.length} · in slice: ${hits.length} · unresolved locations: ${opaqueUnresolved.length}`);
  L.push('');
  L.push('A slice picks what to work on. It **rejects nothing** — everything else stays in the queue.');
  L.push('');
  for (const h of hits) {
    L.push(`- **${h.company}** | ${h.role} | ${h.cities.join(', ')}${h.via === 'queue row' ? '' : ` _(${h.via})_`}${h.note ? ` ⚠️ ${h.note}` : ''}`);
    L.push(`  ${h.url}`);
  }
  if (opaqueUnresolved.length) {
    L.push('');
    L.push('## Location unreadable — this does NOT mean "not a fit"');
    L.push('');
    L.push('A tool failure, not a verdict on the posting. These rows stay in the queue.');
    L.push('');
    for (const o of opaqueUnresolved) L.push(`- ${o.company} | ${o.role} | \`${o.location || '—'}\` — ${o.why}`);
  }
  const out = L.join('\n');

  const dest = flag('out');
  if (dest) {
    fs.mkdirSync(path.dirname(path.resolve(ROOT, dest)), { recursive: true });
    fs.writeFileSync(path.resolve(ROOT, dest), out);
    console.log(`✅ ${dest} · in slice ${hits.length}, unresolved ${opaqueUnresolved.length}`);
  } else {
    console.log(out);
  }
}

if (isMainModule(import.meta.url)) main();
