#!/usr/bin/env node
/**
 * jobbank-gates.mjs — deterministic check of the hard gates in modes/_profile.md against
 * Job Bank's structured fields.
 *
 * WHY THIS IS POSSIBLE AT ALL: on Job Bank the NOC is embedded in the page as its own
 * field rather than inferred from prose. Determining the NOC is the most expensive part of
 * an evaluation and the one where an error changes everything — here it becomes reading a
 * field. A Job Bank posting is not free text but a filled-in form: language, education,
 * experience, supervision, licences, physical load, term, wage and the NOC median are all
 * discrete fields. Profile gates can be checked arithmetically, with no model involved.
 *
 * LIMITS that cannot be worked around:
 *
 *  1. Job Bank postings come in two shapes. **Native** ones carry an Overview block with
 *     fields. **Aggregated** ones (relayed from indeed.com and others) carry only free
 *     text — they have a NOC and nothing else. Measured over a sample of 21: 52% native.
 *     For aggregated postings the script says "no fields" rather than giving a green light.
 *  2. A missing field is NOT the absence of a requirement. No licence section means the
 *     gate is `unknown`, not `pass`. Three states, never two.
 *  3. The Tasks block is a dropdown list, not a description of the work. It says nothing
 *     about the real duties or about the posting's legitimacy. The script does not score
 *     it, and must not.
 *  4. The script does NOT produce an X/5 score. A number would manufacture false precision
 *     and start deciding for the reader. It answers a different question: which gates are
 *     settled by a fact, and which are still open.
 *
 * `hard-fail` is a recommendation, NOT a deletion. Writes nothing, never touches the queue,
 * rules nothing out (modes/_custom.md → "Nothing leaves the queue without his word").
 *
 * Usage:
 *   node scripts/jobbank-gates.mjs --url https://www.jobbank.gc.ca/jobsearch/jobposting/50094148
 *   node scripts/jobbank-gates.mjs --all --concurrency 4        # every Job Bank row in the queue
 *   node scripts/jobbank-gates.mjs --all --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const asJson = args.includes('--json');
const ALL = args.includes('--all');
const CONC = Number(flag('concurrency')) || 4;
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };

// Section boundaries. The "passive" headings — On site, Asset languages, Hybrid — must be
// listed here too: they are not checked as gates, but leaving them out means the Experience
// section never finds its end and drags their content into the gate's quote.
const SECTIONS = ['Languages', 'Education', 'Experience', 'Work setting', 'Tasks', 'Supervision',
  'Certificates, licences, memberships, and courses', 'Area of specialization',
  'Transportation/travel information', 'Work conditions and physical capabilities',
  'Weight handling', 'Personal suitability', 'Benefits', 'Security and safety',
  'Type of experience', 'Own tools/equipment', 'Additional information',
  'On site', 'Hybrid', 'Remote work', 'Asset languages', 'Responsibilities',
  'Experience and specialization', 'Green job', 'Screening questions', 'Other benefits',
  'Health benefits', 'Financial benefits', 'Support for newcomers and refugees',
  'Who can apply for this job?'];

function parse(html) {
  const lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'")
    .split('\n').map((s) => s.trim()).filter(Boolean);

  const sec = {};
  const idx = lines.map((l, i) => ({ l, i })).filter((x) => SECTIONS.includes(x.l));
  for (let k = 0; k < idx.length; k++) {
    const from = idx[k].i + 1;
    const to = k + 1 < idx.length ? idx[k + 1].i : Math.min(from + 25, lines.length);
    sec[idx[k].l] = lines.slice(from, to);
  }

  const noc = (html.match(/aa_jobbank_job_noccode[^>]*>\s*(\d{5})/i) || [])[1] || null;
  return {
    noc,
    teer: noc ? Number(noc[1]) : null,
    sec,
    native: Boolean(sec.Education || sec.Experience),
    wage: parseFloat((html.match(/property="minValue"[^>]*>([\d.]+)/) || [])[1] || '') || null,
    wageMax: parseFloat((html.match(/property="maxValue"[^>]*>([\d.]+)/) || [])[1] || '') || null,
    unit: (html.match(/property="unitText"[^>]*>([^<]+)/) || [])[1] || null,
    median: parseFloat((html.match(/([\d.]+)\s*\$\/hour/) || [])[1] || '') || null,
    until: (html.match(/property="validThrough"[^>]*>([\d-]+)/) || [])[1] || null,
    employment: (html.match(/(Permanent|Term or contract|Casual|Seasonal)\s+employment[^<]{0,25}/i) || [])[0] || null,
    location: (html.match(/property="addressLocality"[^>]*>([^<]+)/) || [])[1] || null,
    relay: /View the full job posting/i.test(html) || /indeed\.com/i.test(html),
  };
}

const PASS = 'pass'; const FAIL = 'fail'; const UNK = 'unknown'; const WATCH = 'watch';

// ─── YOUR FILTERS — read this before trusting a verdict ──────────────────────
//
// Everything personal lives here, and nothing else in this file decides anything.
// A gate runs ONLY when you give it a value: leave a field null or empty and that
// gate reports what the posting says without judging it.
//
// The defaults below judge almost nothing on purpose. A filter that fits its author
// and nobody else is worse than no filter, because a confident `hard-fail` on a
// posting you could have taken looks exactly like the tool working.
//
// Fill in what applies to you. If a gate can never apply — you drive, you speak
// French, you live in the province it excludes — delete its block outright.
const PROFILE = {
  // Express Entry counts TEER 0-3. Narrow this if your language level does not
  // clear TEER 0/1, which need CLB 7: then [2, 3] is the honest band.
  teerAllowed: [0, 1, 2, 3],

  // Languages a posting may demand that you do not have. Matched case-insensitively
  // against the Languages field, and `bilingual` is always treated as a hit.
  // e.g. ['french'] in Canada, or ['french', 'spanish']. Empty → the field is
  // reported, never failed.
  languagesNotSpoken: [],

  // Do you hold a licence valid where you are applying?
  //   false → a posting demanding one fails
  //   true  → it passes
  //   null  → reported as a WATCH, never failed  ← default
  hasDrivingLicence: null,

  // Can you do heavy weight handling (the field usually reads "up to 23 kg")?
  //   false → those postings fail · true → they pass · null → WATCH  ← default
  heavyLiftingOk: null,

  // Province or territory codes to rule out entirely, matched against the posting's
  // location. e.g. ['QC'] for a federal Express Entry objective, or ['BC', 'AB'] if
  // you will not move west. Empty → every province passes.
  provincesExcluded: [],

  // Have you actually held a supervisor title? Set false and a posting with a
  // Supervision section raises a WATCH — a reminder not to claim a title you have
  // not held. null → the section is reported without comment.  ← default
  hasSupervisorTitle: null,

  // Years of stated experience at or above which a posting is flagged — a WATCH,
  // never a failure. Set it too low and everything is flagged: postings routinely
  // ask for 2 years as boilerplate. e.g. 4, or 99 to switch the check off.
  experienceWatchYears: 4,
};

/** Years of experience stated in a Job Bank Experience field, or 0 when unreadable. */
function expYears(text) {
  const m = String(text).match(/(\d+)\s*year/i);
  return m ? Number(m[1]) : 0;
}

/** Every gate returns a state plus the field quote it rests on. */
function gates(p) {
  const g = [];
  const has = (name) => (p.sec[name] || []).join(' · ');

  // 1. TEER. Always available — Job Bank prints the NOC on aggregated pages too.
  if (p.teer === null) {
    g.push({ id: 'TEER', state: UNK, note: 'no NOC found on the page' });
  } else if (PROFILE.teerAllowed.includes(p.teer)) {
    g.push({ id: 'TEER', state: PASS, note: `NOC ${p.noc} · TEER ${p.teer} — inside your band` });
  } else if (p.teer >= 4) {
    g.push({ id: 'TEER', state: FAIL, note: `NOC ${p.noc} · TEER ${p.teer} — does not count toward Express Entry at all` });
  } else {
    g.push({ id: 'TEER', state: FAIL, note: `NOC ${p.noc} · TEER ${p.teer} — outside PROFILE.teerAllowed (TEER 0/1 need CLB 7)` });
  }

  // 2. Language. Fails only against PROFILE.languagesNotSpoken.
  const lang = has('Languages');
  const langRe = PROFILE.languagesNotSpoken.length
    ? new RegExp(`${PROFILE.languagesNotSpoken.join('|')}|bilingual`, 'i')
    : null;
  if (!lang) g.push({ id: 'Language', state: UNK, note: 'no Languages field' });
  else if (langRe && langRe.test(lang)) g.push({ id: 'Language', state: FAIL, note: `"${lang}" — listed in PROFILE.languagesNotSpoken` });
  else g.push({ id: 'Language', state: PASS, note: lang });

  // 3. Driving. TWO sections are checked: a licence lands under licences or under transport.
  const drive = `${has('Certificates, licences, memberships, and courses')} ${has('Transportation/travel information')}`.trim();
  const drivingAsked = /driver'?s? licence|driving licence|class [1-5AGDZ]|own vehicle|own transportation|valid licence/i.test(drive);
  if (!drive) g.push({ id: 'Driving', state: UNK, note: 'no licence or transport section — which does not mean none is required' });
  else if (drivingAsked && PROFILE.hasDrivingLicence === false) {
    g.push({ id: 'Driving', state: FAIL, note: `"${drive}" — PROFILE.hasDrivingLicence is false` });
  } else if (drivingAsked) {
    g.push({ id: 'Driving', state: WATCH, note: `"${drive}" — a licence is asked for` });
  } else g.push({ id: 'Driving', state: PASS, note: drive });

  // 4. Physical load. The Weight handling section is the most direct signal.
  const phys = `${has('Work conditions and physical capabilities')} ${has('Weight handling')}`.trim();
  const heavy = /up to (23|25|30|45|50) ?kg|handling heavy|physically demanding|heavy loads/i.test(phys);
  if (!phys) g.push({ id: 'Physical', state: UNK, note: 'no field' });
  else if (heavy && PROFILE.heavyLiftingOk === false) {
    g.push({ id: 'Physical', state: FAIL, note: `"${phys}" — PROFILE.heavyLiftingOk is false` });
  } else if (heavy) {
    g.push({ id: 'Physical', state: WATCH, note: `"${phys}"` });
  } else if (/standing for extended|bending|crouching|kneeling|combination of sitting/i.test(phys)) {
    g.push({ id: 'Physical', state: WATCH, note: `"${phys}"` });
  } else g.push({ id: 'Physical', state: PASS, note: phys });

  // 5. Supervision. Not a blocker, but the profile forbids passing stand-in duty off as it.
  const sup = has('Supervision');
  if (sup && PROFILE.hasSupervisorTitle === false) {
    g.push({ id: 'Supervision', state: WATCH, note: `"${sup}" — PROFILE.hasSupervisorTitle is false; standing in for a manager is NOT the same claim` });
  } else if (sup) {
    g.push({ id: 'Supervision', state: PASS, note: sup });
  }

  // 6. Experience.
  const exp = has('Experience');
  if (!exp) g.push({ id: 'Experience', state: UNK, note: 'no field' });
  else if (expYears(exp) >= PROFILE.experienceWatchYears) g.push({ id: 'Experience', state: WATCH, note: `"${exp}" — at or above PROFILE.experienceWatchYears` });
  else g.push({ id: 'Experience', state: PASS, note: exp });

  // 7. Education. The profile holds a degree; this field often names specific fields of study.
  const edu = has('Education');
  if (!edu) g.push({ id: 'Education', state: UNK, note: 'no field' });
  else if (/bachelor|college|degree|diploma/i.test(edu)) {
    g.push({ id: 'Education', state: WATCH, note: `"${edu}" — a credential is named; check it against what you hold` });
  } else g.push({ id: 'Education', state: PASS, note: edu });

  // 8. Term. The only scheduling fact that bears on an Express Entry objective.
  if (!p.employment) g.push({ id: 'Term', state: UNK, note: 'not stated' });
  else if (/Term or contract|Casual|Seasonal/i.test(p.employment)) {
    g.push({ id: 'Term', state: WATCH, note: `${p.employment} — check whether it reaches the 12 months that count` });
  } else g.push({ id: 'Term', state: PASS, note: p.employment });

  // 9. Province — fails only against PROFILE.provincesExcluded.
  if (p.location && PROFILE.provincesExcluded.length) {
    const provRe = new RegExp(`\\b(${PROFILE.provincesExcluded.join('|')})\\b`, 'i');
    if (provRe.test(p.location)) {
      g.push({ id: 'Province', state: FAIL, note: `${p.location} — in PROFILE.provincesExcluded` });
    }
  }

  // 10. Wage. A LEGITIMACY signal, not an earnings one: thresholds come from modes/_custom.md.
  if (p.wage && p.median && /hour/i.test(p.unit || 'hour')) {
    const r = p.wage / p.median;
    const s = r >= 1.5 ? FAIL : r >= 1.25 ? WATCH : PASS;
    g.push({
      id: 'Wage',
      state: s,
      note: `$${p.wage}/h against a $${p.median} median = ${r.toFixed(2)}x — ${
        s === FAIL ? 'UNVERIFIED, first question to HR: hourly or annual' : s === WATCH ? 'watch, one question' : 'ordinary for the market'}`,
      legitimacy: true,
    });
  }

  return g;
}

/**
 * The verdict is decided ONLY by a failed hard gate. An empty field does not decide it: an
 * administrative posting has no driving-licence section, and calling that "needs checking"
 * drowns the real findings in noise — the first run over the queue returned exactly zero
 * candidates for precisely that reason.
 * Open gates come back as a separate list: they accompany the verdict, they do not cancel it.
 */
function verdict(g, p) {
  const hard = g.filter((x) => x.state === FAIL && !x.legitimacy);
  const open = g.filter((x) => x.state === UNK).map((x) => x.id);
  const watch = g.filter((x) => x.state === WATCH).map((x) => x.id);
  if (hard.length) return { code: 'hard-fail', why: hard.map((x) => `${x.id}`).join(', '), open, watch };
  if (!p.native) {
    return { code: 'no fields', why: 'aggregated posting — only TEER was checked, the rest is on the origin board', open, watch };
  }
  return {
    code: 'candidate',
    why: `no hard gate fired${watch.length ? `; open questions: ${watch.join(', ')}` : ''}`,
    open,
    watch,
  };
}

async function one(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) return { url, error: `HTTP ${res.status}` };
  const p = parse(await res.text());
  const g = gates(p);
  return { url, noc: p.noc, teer: p.teer, native: p.native, relay: p.relay, until: p.until, gates: g, verdict: verdict(g, p) };
}

function pendingJobBank() {
  return fs.readFileSync(path.join(ROOT, 'data/pipeline.md'), 'utf8').split('\n')
    .filter((l) => l.startsWith('- [ ] ') && l.includes('jobbank.gc.ca'))
    .map((l) => (l.match(/https:\/\/\S+/) || [])[0]).filter(Boolean);
}

async function main() {
  const urls = ALL ? pendingJobBank() : (flag('url') ? [flag('url')] : []);
  if (!urls.length) { console.error('usage: --url <url> | --all [--concurrency N] [--json]'); process.exit(1); }

  const out = [];
  for (let i = 0; i < urls.length; i += CONC) {
    out.push(...await Promise.all(urls.slice(i, i + CONC).map((u) => one(u).catch((e) => ({ url: u, error: e.message })))));
    if (ALL && !asJson) process.stderr.write(`\r${Math.min(i + CONC, urls.length)}/${urls.length}`);
  }
  if (ALL && !asJson) process.stderr.write('\n');

  if (asJson) { console.log(JSON.stringify(out, null, 1)); return; }

  const ICON = { pass: '✓', fail: '✗', watch: '!', unknown: '?' };
  for (const r of out) {
    if (r.error) { console.log(`\n${r.url}\n  ERROR ${r.error} — a tool failure, not a verdict on the posting`); continue; }
    console.log(`\n${r.url}`);
    console.log(`  ${r.verdict.code.toUpperCase()} — ${r.verdict.why}${r.until ? ` · until ${r.until}` : ''}`);
    if (r.verdict.open?.length) console.log(`  no fields: ${r.verdict.open.join(', ')} — unchecked, not "passed"`);
    for (const x of r.gates) console.log(`    ${ICON[x.state]} ${x.id}: ${x.note}`);
  }
  if (ALL) {
    const by = {};
    for (const r of out) { const k = r.error ? 'error' : r.verdict.code; by[k] = (by[k] || 0) + 1; }
    console.log(`\n─── ${out.length} postings: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
    console.log('"hard-fail" is a recommendation, not a deletion. Nothing is ruled out of the queue.');
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}
