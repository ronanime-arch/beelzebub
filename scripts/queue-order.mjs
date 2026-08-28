#!/usr/bin/env node
// Orders a prescreen result by the Queue Order rule in modes/_custom.md:
// distance from home (nearest first) -> expiry (soonest first) -> rate (highest).
//
//   node scripts/queue-order.mjs <prescreen.json> [--top 5] [--include-fail]
//
// Ordering only. Nothing is dropped for distance or rate; `fail` rows are held
// back by default because the prescreen already labels them, and --include-fail
// puts them back in the same single ordering.
//
// Distance is great-circle x the road factor from templates/relocation-costs.yml.
// A city missing from CITIES below falls back to its province marker and sorts
// after everything with a real coordinate, flagged `~` -- never silently guessed.

import { readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IS_CLI = isMainModule(import.meta.url);
const args = process.argv.slice(2);
const SRC = args.find((a) => !a.startsWith('--'));
const TOP = args.includes('--top') ? parseInt(args[args.indexOf('--top') + 1], 10) : 5;
// "show me the next 3" -- same sort, same fields, just further down the list.
// The order is deterministic from one prescreen file, so an offset is stable
// only while the same file is passed in; re-running the prescreen resets it.
const SKIP = args.includes('--skip') ? parseInt(args[args.indexOf('--skip') + 1], 10) : 0;
const INCLUDE_FAIL = args.includes('--include-fail');

if (IS_CLI && !SRC) {
  console.error('usage: node scripts/queue-order.mjs <prescreen.json> [--top N] [--skip N] [--md path] [--include-fail]');
  process.exit(1);
}

// Origin and road factor come from the cost table so there is one home address.
const yml = readFileSync(join(ROOT, 'templates/relocation-costs.yml'), 'utf8');
const ORIGIN = {
  lat: parseFloat(yml.match(/^origin:[\s\S]*?lat:\s*([-\d.]+)/m)[1]),
  lon: parseFloat(yml.match(/^origin:[\s\S]*?lon:\s*([-\d.]+)/m)[1]),
};
const ROAD_FACTOR = parseFloat(yml.match(/^road_distance_factor:\s*([\d.]+)/m)[1]);

// Coordinates used to sort by distance from home. This table covers southern Ontario
// because that is where it was written — REPLACE IT WITH YOUR OWN AREA.
//
// Format is `'city name in lower case': [latitude, longitude]`, e.g.
//   const CITIES = {
//     calgary: [51.0447, -114.0719], airdrie: [51.2917, -114.0144],
//   };
// Any decimal degrees will do; four places is roughly 10 m, far more than enough.
//
// A city missing from this table is NOT dropped: it sorts to the end, marked
// "distance unknown". That is deliberate — an unknown distance is not a reason to
// bury a posting, only a reason not to claim you know where it is.
const CITIES = {
  // ON
  mississauga: [43.5890, -79.6441], toronto: [43.6532, -79.3832], 'north york': [43.7615, -79.4111],
  etobicoke: [43.6205, -79.5132], scarborough: [43.7764, -79.2318], oakville: [43.4675, -79.6877],
  brampton: [43.7315, -79.7624], milton: [43.5183, -79.8774], vaughan: [43.8361, -79.4983],
  markham: [43.8561, -79.3370], burlington: [43.3255, -79.7990], oshawa: [43.8971, -78.8658],
  hamilton: [43.2557, -79.8711], ancaster: [43.2187, -79.9877], cambridge: [43.3616, -80.3144],
  guelph: [43.5448, -80.2482], kitchener: [43.4516, -80.4925], grimsby: [43.2001, -79.5606],
  'niagara falls': [43.0896, -79.0849], 'st. catharines': [43.1594, -79.2469], sarnia: [42.9745, -82.4066],
  chatham: [42.4048, -82.1910], windsor: [42.3149, -83.0364], london: [42.9849, -81.2453],
  barrie: [44.3894, -79.6903], kingston: [44.2312, -76.4860], napanee: [44.2501, -76.9492],
  elginburg: [44.3167, -76.5500], ottawa: [45.4215, -75.6972], stittsville: [45.2620, -75.9160],
  petawawa: [45.8968, -77.2814], sudbury: [46.4917, -80.9930], 'thunder bay': [48.3809, -89.2477],
  // MB / SK
  winnipeg: [49.8951, -97.1384], stonewall: [50.1333, -97.3333], lundar: [50.6833, -98.0500],
  saskatoon: [52.1332, -106.6700], regina: [50.4452, -104.6189], yorkton: [51.2139, -102.4628],
  'moose jaw': [50.3934, -105.5519], 'prince albert': [53.2033, -105.7531], kindersley: [51.4667, -109.1667],
  // AB
  calgary: [51.0447, -114.0719], edmonton: [53.5461, -113.4938], 'red deer': [52.2681, -113.8112],
  lethbridge: [49.6935, -112.8418], taber: [49.7869, -112.1503], canmore: [51.0884, -115.3479],
  'three hills': [51.7069, -113.2717], brooks: [50.5642, -111.8989],
  // BC
  vancouver: [49.2827, -123.1207], surrey: [49.1913, -122.8490], delta: [49.0847, -123.0587],
  coquitlam: [49.2838, -122.7932], langley: [49.1044, -122.6604], richmond: [49.1666, -123.1336],
  abbotsford: [49.0504, -122.3045], victoria: [48.4284, -123.3656], kelowna: [49.8880, -119.4960],
  'west kelowna': [49.8625, -119.5833], revelstoke: [50.9981, -118.1957], fernie: [49.5041, -115.0631],
  'fort st. john': [56.2465, -120.8476], parksville: [49.3192, -124.3125], sechelt: [49.4742, -123.7539],
  'halfmoon bay': [49.5133, -123.9133], 'salmon arm': [50.7001, -119.2838],
  // Atlantic / North
  halifax: [44.6488, -63.5752], dartmouth: [44.6710, -63.5770], moncton: [46.0878, -64.7782],
  dieppe: [46.0989, -64.6875], oromocto: [45.8339, -66.4786], sackville: [45.8975, -64.3689],
  'saint john': [45.2733, -66.0633], "st. john's": [47.5615, -52.7126], inuvik: [68.3607, -133.7230],
};

export function haversine([lat1, lon1], [lat2, lon2]) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function distanceKm(city) {
  const key = String(city ?? '').trim().toLowerCase();
  const coord = CITIES[key];
  if (!coord) return { km: null, exact: false };
  return { km: Math.round(haversine([ORIGIN.lat, ORIGIN.lon], coord) * ROAD_FACTOR), exact: true };
}

// The floor of the advertised range, converted to hourly. The floor rather than
// the ceiling because it is the part the employer commits to.
export function hourly(wage, unit) {
  const nums = String(wage ?? '').match(/[\d,.]+/g);
  if (!nums) return null;
  const low = parseFloat(nums[0].replace(/,/g, ''));
  if (!Number.isFinite(low)) return null;
  const u = String(unit ?? '').toUpperCase();
  if (u.startsWith('YEAR') || u === 'ANNUAL') return low / 2080;
  if (u.startsWith('MONTH')) return (low * 12) / 2080;
  if (u.startsWith('WEEK')) return low / 30;
  return low;
}

/**
 * The Queue Order rule as one function: distance -> expiry -> rate.
 * A posting whose city is not in CITIES keeps `exactKm: false` and sorts last,
 * never at a guessed position.
 */
export function orderQueue(rows) {
  return rows
    .map((r) => {
      const d = distanceKm(r.city);
      return { ...r, km: d.km, exactKm: d.exact, rate: hourly(r.wage, r.unit) };
    })
    .sort((a, b) => {
      if (a.exactKm !== b.exactKm) return a.exactKm ? -1 : 1; // unknown city last, never guessed
      if (a.exactKm && a.km !== b.km) return a.km - b.km;
      const ea = a.until ?? '9999-12-31';
      const eb = b.until ?? '9999-12-31';
      if (ea !== eb) return ea < eb ? -1 : 1;
      return (b.rate ?? -1) - (a.rate ?? -1);
    });
}

export function card(r, i, offset = 0) {
  i += offset;
  const place = [r.city || '(city not published)', r.postal].filter(Boolean).join(', ');
  const km = r.exactKm ? `${r.km} km` : '~ distance unknown';
  return [
    `${i + 1}. ${r.label}`,
    `   NOC ${r.noc ?? '?'} · TEER ${r.teer ?? '?'} · ${place} · ${km}`,
    `   ${r.wage ?? 'no rate stated'}${r.unit ? ` ${r.unit}` : ''} · ${r.employment ?? '—'} · until ${r.until ?? 'not stated'}`,
    `   flags: ${(r.flags ?? []).join(' · ') || '(none)'}`,
    `   ${r.url}`,
  ].join('\n');
}

// --- CLI ---------------------------------------------------------------------
if (!IS_CLI) { /* imported for its ordering functions */ } else {

// PowerShell's `>` writes UTF-8 with a BOM, which JSON.parse rejects.
const data = JSON.parse(readFileSync(SRC, 'utf8').replace(/^﻿/, ''));
const rows = (data.results ?? data).filter((r) => INCLUDE_FAIL || r.verdict !== 'fail');
const ordered = orderQueue(rows);

const counts = {};
for (const r of data.results ?? data) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
console.log(`prescreen: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
// --md writes the whole queue to a file: the sorted list, then the prescreen's
// `fail` rows in their own section. `fail` is a recommendation, never a deletion,
// so nothing is left out. The `Why:` line is a chat field -- it needs the JD
// read, which this script does not do -- so the file carries the raw fields only.
const mdArg = args.indexOf('--md');
if (mdArg !== -1) {
  const dest = args[mdArg + 1];
  const failed = (data.results ?? data).filter((r) => r.verdict === 'fail');
  const body = [
    `# Job Bank queue — ${new Date().toISOString().slice(0, 10)}`,
    '',
    `Source: \`${SRC}\`. Order: distance from home → expiry date → rate.`,
    'Distance is great-circle × the route factor from `templates/relocation-costs.yml`.',
    'Cities absent from the coordinate table sort last, marked "distance unknown" — never guessed.',
    '',
    `Total in the prescreen: **${(data.results ?? data).length}** · ordered below: **${ordered.length}** · \`fail\`: **${failed.length}**`,
    '',
    'No `Why:` line here — that requires reading the posting itself and is written in chat.',
    '',
    `## In queue order — ${ordered.length}`,
    '',
    ordered.map((r, i) => card(r, i)).join('\n\n'),
    '',
    `## fail — ${failed.length}`,
    '',
    'A prescreen recommendation, not a deletion. Listed in full.',
    '',
    failed
      .map((r) => `- **${r.label}** · NOC ${r.noc ?? '?'} · TEER ${r.teer ?? '?'} · ${r.city || '(no city stated)'} · ${(r.reasons ?? []).join('; ') || '—'} · ${r.url}`)
      .join('\n'),
    '',
  ].join('\n');
  writeFileSync(dest, body);
  console.log(`-> ${dest} (${ordered.length} ordered + ${failed.length} fail)`);
  process.exit(0);
}

const shown = ordered.slice(SKIP, SKIP + TOP);
const rest = ordered.length - SKIP - shown.length;
console.log(`ordered: ${ordered.length}${INCLUDE_FAIL ? '' : ' (fail held back)'} · showing ${SKIP + 1}-${SKIP + shown.length}, ${rest} left\n`);
console.log(shown.map((r, i) => card(r, i, SKIP)).join('\n\n'));

}
