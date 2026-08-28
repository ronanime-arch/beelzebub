#!/usr/bin/env node
/**
 * ei-check.mjs — local reference for Employment Insurance rules, quoting the source.
 *
 * Why: EI rules must never be recalled approximately — the cost of being wrong is
 * money and the status of a claim. Checking online does not work either:
 * canada.ca answers an automated request with 403, and web.archive.org is not
 * reachable from this environment. So the rules were pulled VERBATIM, once, from
 * laws-lois.justice.gc.ca (the legislation itself, not a summary page) and live in
 * `scripts/data/ei-rules.json`. Same approach as wage-check.mjs: cache the official
 * table instead of making a web request per question.
 *
 * Output discipline — three rules, and they are the point of the tool:
 *   1. Every answer prints with the verbatim quote, the section number, the link
 *      and the date it was taken. No quote, no entry in the database.
 *   2. The tool REPORTS a rule. It never calculates a benefit, never decides what
 *      to declare, and never draws a conclusion about a specific claim.
 *   3. What is not in the database is reported as "not covered, call the line".
 *      A plausible guess is worse than silence here.
 *
 * A separate `claim_specific` category holds questions that DO NOT FOLLOW from the
 * published rules at all (why a reporting cycle shifted, the date of the next
 * report, amounts from a ROE). It exists so the tool never answers those with a
 * rule: that is the one failure mode that makes a reference harmful.
 *
 * Usage:
 *   node scripts/ei-check.mjs reporting         # search by topic
 *   node scripts/ei-check.mjs "job search log"
 *   node scripts/ei-check.mjs --list            # every rule
 *   node scripts/ei-check.mjs --list --json
 *
 * Exit codes: 0 — found; 2 — no match (meaning "I have no rule for this", never
 * "no such rule exists"); 1 — the database could not be read.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const DATA = path.join(import.meta.dirname, 'data', 'ei-rules.json');
const STALE_MONTHS = 12;

function load() {
  if (!existsSync(DATA)) {
    console.error(`❌ Rule database missing: ${DATA}`);
    process.exit(1);
  }
  try {
    return JSON.parse(readFileSync(DATA, 'utf-8'));
  } catch (err) {
    console.error(`❌ Malformed JSON in ${DATA}: ${err.message}`);
    process.exit(1);
  }
}

/** Months elapsed since the snapshot date. Returns null if the date does not parse. */
function monthsSince(asOf) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf ?? '')) return null;
  const then = new Date(`${asOf}T00:00:00Z`);
  if (isNaN(then)) return null;
  return (Date.now() - then.getTime()) / (1000 * 60 * 60 * 24 * 30.44);
}

function staleWarning(asOf) {
  const m = monthsSince(asOf);
  if (m === null) return `⚠️  Snapshot date did not parse (${asOf}) — treat the database as unverified.`;
  if (m > STALE_MONTHS) {
    return `⚠️  Snapshot taken ${asOf}, ~${Math.round(m)} months ago. Rules may have changed — re-verify at laws-lois.justice.gc.ca.`;
  }
  return null;
}

/** Matches on topics, id and question text. Case-insensitive substring, deliberately loose. */
function search(rules, query) {
  const q = query.toLowerCase().trim();
  return rules.filter((r) =>
    r.id.toLowerCase().includes(q) ||
    (r.topics ?? []).some((t) => t.toLowerCase().includes(q) || q.includes(t.toLowerCase())) ||
    (r.question ?? '').toLowerCase().includes(q)
  );
}

function printRule(r) {
  const flag = r.verified ? '' : '  ⛔ NOT VERIFIED AGAINST THE SOURCE';
  console.log(`\n── ${r.question}${flag}`);
  console.log(`\n${r.answer}`);
  if (r.verbatim) console.log(`\n  Verbatim: "${r.verbatim}"`);
  console.log(`\n  Source: ${r.cite}${r.url ? `\n  ${r.url}` : ''}\n  Taken: ${r.as_of}`);
}

function printTail(db) {
  console.log('\n── Does not follow from the rules (call the line / check the portal / read the ROE):');
  for (const c of db.claim_specific) console.log(`  · ${c}`);
  console.log('\n── Not covered by this database:');
  for (const c of db.not_covered) console.log(`  · ${c}`);
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const wantList = argv.includes('--list');
const query = argv.filter((a) => !a.startsWith('--')).join(' ');

const db = load();
const warn = staleWarning(db.as_of);

if (json) {
  const matched = wantList || !query ? db.rules : search(db.rules, query);
  console.log(JSON.stringify({
    as_of: db.as_of,
    stale: warn !== null,
    query: query || null,
    matched,
    claim_specific: db.claim_specific,
    not_covered: db.not_covered,
  }, null, 2));
  process.exit(matched.length ? 0 : 2);
}

if (warn) console.log(warn);

if (wantList || !query) {
  console.log(`\nEI — local reference, ${db.rules.length} rules, taken ${db.as_of}`);
  console.log(`${db.scope}\n`);
  for (const r of db.rules) {
    const flag = r.verified ? '' : ' ⛔';
    console.log(`  ${r.id.padEnd(32)} ${r.cite}${flag}`);
  }
  printTail(db);
  console.log('\nDetail: node scripts/ei-check.mjs <topic>');
  process.exit(0);
}

const hits = search(db.rules, query);

if (!hits.length) {
  console.log(`\n❌ No rule in the database matches "${query}".`);
  console.log('   That means "I have no quote for this", not "no such rule exists".');
  printTail(db);
  console.log('\nEvery rule: node scripts/ei-check.mjs --list');
  process.exit(2);
}

for (const r of hits) printRule(r);
console.log(`\n${'─'.repeat(60)}`);
console.log('A reference to published rules — not a calculation, and not a decision about your claim.');
process.exit(0);
