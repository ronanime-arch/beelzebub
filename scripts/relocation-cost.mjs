#!/usr/bin/env node
/**
 * relocation-cost.mjs — what it costs to take a job in another city.
 *
 * Scoped to this candidate's real move: a backpack and one large suitcase by
 * train, no household goods and no movers. The ticket is therefore a minor
 * line and the first month of housing is the dominant cost — the reverse of a
 * normal relocation estimate, and the reason a generic moving calculator is
 * useless here.
 *
 * Every input lives in templates/relocation-costs.yml with a source next to it.
 * A figure that has not been researched stays null there and is reported as
 * missing rather than guessed: a made-up rent would swamp the whole estimate.
 *
 * Zero tokens, zero network. Distance is great-circle times a route factor.
 *
 * Usage:
 *   node scripts/relocation-cost.mjs Winnipeg
 *   node scripts/relocation-cost.mjs Winnipeg Halifax "Salmon Arm"
 *   node scripts/relocation-cost.mjs --all          # every city in the table
 *   node scripts/relocation-cost.mjs --json Winnipeg
 */

import fs from 'node:fs';
import path from 'node:path';
import * as yaml from 'js-yaml';

const ROOT = path.resolve(import.meta.dirname, '..');
const TABLE = path.join(ROOT, 'templates', 'relocation-costs.yml');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const all = args.includes('--all');
const names = args.filter(a => !a.startsWith('--'));

if (!all && names.length === 0) {
  console.error('Usage: node scripts/relocation-cost.mjs <city> [city...] | --all  [--json]');
  process.exit(2);
}

const table = yaml.load(fs.readFileSync(TABLE, 'utf8'));
const { origin, road_distance_factor: factor, travel, housing, cities, constraints } = table;

const R = 6371;
const rad = d => (d * Math.PI) / 180;
function greatCircleKm(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function depositRule(province) {
  return housing.deposit_rules.find(r => r.province === province) || null;
}

// Below this there is no intercity ticket to buy — it is a taxi or a van for an
// afternoon, and quoting a rail minimum for a 28 km hop would put a fare on a
// move that has none.
const LOCAL_MOVE_MAX_KM = 200;

function estimate(city) {
  const km = Math.round(greatCircleKm(origin, city) * factor);
  const local = km < LOCAL_MOVE_MAX_KM;
  const fareLow = local ? travel.local.low : Math.max(travel.rail.minimum_low, Math.round(km * travel.rail.per_km_low));
  const fareHigh = local ? travel.local.high : Math.max(travel.rail.minimum_high, Math.round(km * travel.rail.per_km_high));

  const rent = city.rent_1br_median ?? null;
  const rule = depositRule(city.province);
  // No researched deposit rule means the first month only. Reporting a guessed
  // rule would move the total by a whole month's rent in either direction.
  const monthsUpFront = rule ? 1 + rule.months_up_front : 1;
  const housingCost = rent == null ? null : Math.round(rent * monthsUpFront);

  return {
    city: city.name,
    province: city.province,
    distance_km: km,
    fare_low: fareLow,
    fare_high: fareHigh,
    rent_1br_median: rent,
    rent_source: city.rent_source ?? null,
    deposit_rule: rule ? rule.label : null,
    months_up_front: monthsUpFront,
    move_in_cost: housingCost,
    local,
    // A rent carrying an ESTIMATE source is still usable — the whole table is
    // approximate — but the row is marked so a weak figure never passes for a
    // researched one.
    estimated: /^ESTIMATE/i.test(city.rent_source || ''),
    total_low: housingCost == null ? null : housingCost + (fareLow ?? 0),
    total_high: housingCost == null ? null : housingCost + (fareHigh ?? 0),
    missing: rent == null ? ['rent_1br_median'] : [],
  };
}

const wanted = all
  ? cities
  : names.map(n => {
    const hit = cities.find(c => c.name.toLowerCase() === n.toLowerCase());
    if (!hit) { console.error(`Not in templates/relocation-costs.yml: ${n}`); process.exit(1); }
    return hit;
  });

const rows = wanted.map(estimate).sort((a, b) => a.distance_km - b.distance_km);

// js-yaml parses an unquoted `2026-08-13` into a Date, which stringifies as a
// full local timestamp — noise in a table whose whole point is the date.
const asOf = table.as_of instanceof Date ? table.as_of.toISOString().slice(0, 10) : String(table.as_of);

if (asJson) {
  console.log(JSON.stringify({ as_of: asOf, origin: origin.name, constraints, rows }, null, 1));
  process.exit(0);
}

const money = n => (n == null ? '—' : `$${n.toLocaleString('en-CA')}`);
const pad = (s, n) => String(s).padEnd(n);

console.log(`\nRelocation from ${origin.name}, ${origin.province} — table as_of ${asOf}`);
console.log('Backpack + one suitcase by rail. No movers, no freight.\n');
console.log(`${pad('City', 16)}${pad('km', 7)}${pad('Fare', 15)}${pad('Rent 1br', 11)}${pad('Move-in', 11)}Total`);
console.log('-'.repeat(76));
for (const r of rows) {
  const fare = `${money(r.fare_low)}-${money(r.fare_high)}`.replace(/\$/g, '') + (r.local ? ' loc' : '');
  const mark = r.estimated ? '~' : '';
  const total = r.total_low == null ? '— (rent unknown)' : `${mark}${money(r.total_low)}-${money(r.total_high)}`;
  console.log(
    pad(r.city, 16) + pad(r.distance_km, 7) + pad(fare, 15)
    + pad(mark + money(r.rent_1br_median), 11) + pad(mark + money(r.move_in_cost), 11) + total,
  );
}

const missing = rows.filter(r => r.missing.length);
if (missing.length) {
  console.log(`\nRent not researched for ${missing.length} of ${rows.length}: ${missing.map(r => r.city).join(', ')}.`);
  console.log('Those rows show the fare only. Fill rent_1br_median in templates/relocation-costs.yml with a source.');
}

const estimated = rows.filter(r => r.estimated);
if (estimated.length) {
  console.log(`\n~ marks a rent figure derived rather than published: ${estimated.map(r => r.city).join(', ')}.`);
  console.log('Usable for ordering destinations, weaker than the rest. Sources are in the table.');
}

const noRule = rows.filter(r => !r.deposit_rule);
if (noRule.length) {
  const provinces = [...new Set(noRule.map(r => r.province))].join(', ');
  console.log(`\nDeposit rules not researched for: ${provinces}. Those move-in figures are the first month alone,`);
  console.log('so the real number is higher wherever a deposit is lawful.');
}

if (constraints?.no_us_transit) {
  console.log(`\n⚠  ${constraints.note}`);
}
console.log('\nFares are an order of magnitude, not a quote — price the actual date on viarail.ca.\n');
