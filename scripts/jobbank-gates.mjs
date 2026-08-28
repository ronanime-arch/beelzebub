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

/** Every gate returns a state plus the field quote it rests on. */
function gates(p) {
  const g = [];
  const has = (name) => (p.sec[name] || []).join(' · ');

  // 1. TEER. Always available — Job Bank prints the NOC on aggregated pages too.
  if (p.teer === null) {
    g.push({ id: 'TEER', state: UNK, note: 'no NOC found on the page' });
  } else if (p.teer === 2 || p.teer === 3) {
    g.push({ id: 'TEER', state: PASS, note: `NOC ${p.noc} · TEER ${p.teer} — counts` });
  } else if (p.teer === 0 || p.teer === 1) {
    g.push({ id: 'TEER', state: FAIL, note: `NOC ${p.noc} · TEER ${p.teer} — needs CLB 7, above the profile's language level` });
  } else {
    g.push({ id: 'TEER', state: FAIL, note: `NOC ${p.noc} · TEER ${p.teer} — does not count toward Express Entry` });
  }

  // 2. French. A hard disqualifier when the profile does not have it.
  const lang = has('Languages');
  if (!lang) g.push({ id: 'Language', state: UNK, note: 'no Languages field' });
  else if (/french|français|bilingual/i.test(lang)) g.push({ id: 'Language', state: FAIL, note: `"${lang}" — French is not in the profile` });
  else g.push({ id: 'Language', state: PASS, note: lang });

  // 3. Driving. TWO sections are checked: a licence lands under licences or under transport.
  const drive = `${has('Certificates, licences, memberships, and courses')} ${has('Transportation/travel information')}`.trim();
  if (!drive) g.push({ id: 'Driving', state: UNK, note: 'no licence or transport section — which does not mean none is required' });
  else if (/driver'?s? licence|driving licence|class [1-5AGDZ]|own vehicle|own transportation|valid licence/i.test(drive)) {
    g.push({ id: 'Driving', state: FAIL, note: `"${drive}" — no driving licence in the profile` });
  } else g.push({ id: 'Driving', state: PASS, note: drive });

  // 4. Physical load. The Weight handling section is the most direct signal.
  const phys = `${has('Work conditions and physical capabilities')} ${has('Weight handling')}`.trim();
  if (!phys) g.push({ id: 'Physical', state: UNK, note: 'no field' });
  else if (/up to (23|25|30|45|50) ?kg|handling heavy|physically demanding|heavy loads/i.test(phys)) {
    g.push({ id: 'Physical', state: FAIL, note: `"${phys}"` });
  } else if (/standing for extended|bending|crouching|kneeling|combination of sitting/i.test(phys)) {
    g.push({ id: 'Physical', state: WATCH, note: `"${phys}"` });
  } else g.push({ id: 'Physical', state: PASS, note: phys });

  // 5. Supervision. Not a blocker, but the profile forbids passing stand-in duty off as it.
  const sup = has('Supervision');
  if (sup) {
    g.push({ id: 'Supervision', state: WATCH, note: `"${sup}" — no supervisor title in the profile; standing in for a manager is NOT the same claim` });
  }

  // 6. Experience.
  const exp = has('Experience');
  if (!exp) g.push({ id: 'Experience', state: UNK, note: 'no field' });
  else if (/5 years or more|4 years/i.test(exp)) g.push({ id: 'Experience', state: WATCH, note: `"${exp}" — the stated bar is high` });
  else g.push({ id: 'Experience', state: PASS, note: exp });

  // 7. Education. The profile holds a degree; this field often names specific fields of study.
  const edu = has('Education');
  if (!edu) g.push({ id: 'Education', state: UNK, note: 'no field' });
  else if (/bachelor|college|degree|diploma/i.test(edu)) {
    g.push({ id: 'Education', state: WATCH, note: `"${edu}" — a degree is on file; check it against the fields of study named here` });
  } else g.push({ id: 'Education', state: PASS, note: edu });

  // 8. Term. The only scheduling fact that bears on an Express Entry objective.
  if (!p.employment) g.push({ id: 'Term', state: UNK, note: 'not stated' });
  else if (/Term or contract|Casual|Seasonal/i.test(p.employment)) {
    g.push({ id: 'Term', state: WATCH, note: `${p.employment} — check whether it reaches the 12 months that count` });
  } else g.push({ id: 'Term', state: PASS, note: p.employment });

  // 9. Quebec — outside the search area under a federal Express Entry objective.
  if (p.location && /\b(QC|Quebec|Québec)\b/i.test(p.location)) {
    g.push({ id: 'Province', state: FAIL, note: `${p.location} — Quebec is out of scope` });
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
