#!/usr/bin/env node
/**
 * report-scaffold.mjs — assembles the skeleton of an evaluation report, so that verbatim
 * posting text never has to pass through a model on the way out.
 *
 * Why this exists (measured): two evaluation reports came to 22 and 23 KB, and that is
 * output tokens — the expensive side. A large part of that volume is not judgment but the
 * carrying-over of text that is ALREADY on disk: the left column of the "JD requirement →
 * CV line" table is verbatim from the posting, the right is verbatim from cv.md, and half
 * the Machine Summary fields already exist in jobbank-prescreen.mjs output. A model has no
 * "refer to what I read" operation — everything that lands in a file is generated again,
 * character by character. So a quote from the posting is billed twice: in and out.
 *
 * This script does the mechanical half for free. The model then writes only the judgments
 * (Strong/Partial/Gap), the prose of blocks C-G, and the score.
 *
 * THIS IS A SKELETON, NOT A REPORT. Writes only to output/. Never touches reports/,
 * data/applications.md or data/pipeline.md. Word overlap is not an assessment of fit: the
 * script does not know the honesty rules in modes/_profile.md, and will happily pair a
 * requirement with a CV line that must not be claimed. Every row is checked by a person or
 * a model.
 *
 * Usage:
 *   node scripts/report-scaffold.mjs --report 191 --url https://...
 *   node scripts/report-scaffold.mjs --report 191 --url https://... --out output/x.md
 *   node scripts/report-scaffold.mjs --url https://...            # no --report, to stdout
 *
 * JD sources, in the order they are tried:
 *   1. batch/ats-jd-cache/{sha1(url)[0:12]}.json  — the fetch-ats-jds.mjs cache
 *   2. jobbank.gc.ca                              — direct fetch, structured blocks
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : args[i + 1];
};

const URL_ARG = flag('url');
const REPORT_NUM = flag('report');
const OUT_ARG = flag('out');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };

// ── Shared ───────────────────────────────────────────────────────────

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'are', 'was', 'were',
  'will', 'would', 'can', 'able', 'ability', 'you', 'your', 'our', 'their', 'they', 'them',
  'all', 'any', 'other', 'such', 'been', 'into', 'when', 'where', 'which', 'while', 'work',
  'working', 'role', 'position', 'job', 'team', 'company', 'must', 'should', 'may', 'per',
  'including', 'include', 'includes', 'well', 'also', 'each', 'both', 'more', 'most', 'than',
  'within', 'across', 'using', 'used', 'use', 'new', 'other', 'etc', 'via', 'not', 'but',
]);

/**
 * Crude stemmer: counts≈counting≈counted, organize≈organized≈organizing.
 * The trailing `e` MUST be stripped, and stripped last: without that `organize` (from the
 * posting) and `organized` (from cv.md) diverge — the first pass yields `organiz` only for
 * the latter, and a strong match is lost. This is exactly why the first version found no
 * rows at all.
 */
function stem(w) {
  return w.replace(/(ing|ed|es|s)$/, '').replace(/e$/, '');
}

function tokens(text) {
  return [...new Set(
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !STOP.has(w))
      .map(stem),
  )];
}

/** Stem overlap, normalised by the length of the requirement. */
function overlap(reqTokens, cvTokens) {
  if (!reqTokens.length) return { score: 0, hits: [] };
  const set = new Set(cvTokens);
  const hits = reqTokens.filter((t) => set.has(t));
  return { score: hits.length / reqTokens.length, hits };
}

// ── Loading the JD ───────────────────────────────────────────────────

function cacheFile(url) {
  return path.join(ROOT, 'batch/ats-jd-cache', `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)}.json`);
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Job Bank serves a posting as server-rendered HTML with structured blocks. The NOC is its
 * own field — never infer it from the title.
 */
async function loadJobBank(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`Job Bank HTTP ${res.status}`);
  const html = await res.text();
  const lines = stripHtml(html);

  const pick = (label, span = 1) => {
    const i = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase());
    return i === -1 ? null : lines.slice(i + 1, i + 1 + span).join(' | ');
  };
  const between = (from, to) => {
    const a = lines.findIndex((l) => new RegExp(`^${from}$`, 'i').test(l));
    if (a === -1) return [];
    const b = lines.findIndex((l, i) => i > a && new RegExp(`^${to}$`, 'i').test(l));
    return lines.slice(a + 1, b === -1 ? a + 40 : b);
  };

  const noc = (html.match(/aa_jobbank_job_noccode[^>]*>\s*(\d{5})/i) || [])[1]
    || (html.match(/NOC\s*<\/?[^>]*>?\s*(\d{5})/i) || [])[1] || null;

  return {
    source: 'jobbank',
    url,
    noc,
    teer: noc ? Number(noc[1]) : null,
    education: pick('Education', 4),
    experience: pick('Experience'),
    languages: pick('Languages'),
    employment: (html.match(/(Permanent|Term or contract|Casual|Seasonal)\s+employment[^<]{0,30}/i) || [])[0] || null,
    until: (html.match(/property="validThrough"[^>]*>([\d-]+)/) || [])[1] || null,
    wage: (html.match(/property="minValue"[^>]*>([^<]+)/) || [])[1] || null,
    median: (html.match(/([\d.]+)\s*\$\/hour/) || [])[1] || null,
    supervision: (() => {
      const i = lines.findIndex((l) => /^Supervision$/i.test(l));
      return i === -1 ? null : lines[i + 1];
    })(),
    benefits: between('Benefits', 'Who can apply for this job\\?').join(' · ') || null,
    // Two ranges, because a posting either has a Supervision block or does not, and then
    // Tasks runs up against Experience and specialization. The ranges overlap — hence the
    // mandatory dedup, without which half the table rows appear twice.
    requirements: [...new Set([
      ...between('Tasks', 'Supervision'),
      ...between('Tasks', 'Experience and specialization'),
    ])].filter((l) => l.length > 12 && !/^(Responsibilities|Tasks)$/i.test(l)),
    fullText: lines.join('\n'),
  };
}

function loadAtsCache(url) {
  const f = cacheFile(url);
  if (!fs.existsSync(f)) return null;
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!j.ok || !j.text) return { source: 'ats-cache', url, error: j.error || 'cache holds no text', requirements: [], fullText: '' };
  const text = String(j.text);

  // Bullets and requirement lines. ATS boards serve them without markup, so they are split
  // on " - " markers and on sentences, then filtered down to what looks like a requirement.
  const chunks = text
    .split(/\s+-\s+|\n+|(?<=\.)\s+(?=[A-Z])/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 20 && s.length < 320);

  const REQ = /\b(experience|years|knowledge|proficien|familiar|ability|skills?|required|must|degree|diploma|certification|responsible|manage|coordinate|maintain|support|prepare|ensure|perform|assist|monitor|schedule|process)\b/i;

  // ATS noise: legal disclaimers, brand paragraphs and field headings contain the same
  // words as requirements, and without this filter they take up half the table. Cut by
  // phrasings that never occur in an actual requirement.
  const NOISE = new RegExp([
    'please note', 'posting range', 'equal opportunit', 'accommodation', 'we are committed',
    'about (us|the company|our)', 'diversity', 'inclusion', 'background check will',
    'department name\\s*:', 'job description\\s*:', 'qualified applicants', 'without regard to',
    'anticipated (posting|application)', 'benefits? program', 'total compensation',
    'we offer', 'join (us|our)', 'our (mission|vision|values|culture)', 'is an? (equal|employer)',
    'apply (now|today)', 'click here', 'cookie', 'privacy polic',
  ].join('|'), 'i');

  return {
    source: 'ats-cache',
    url,
    company: j.company || null,
    role: j.role || j.title || null,
    location: j.location || null,
    fetched: j.fetched || null,
    liveness: j.liveness || null,
    requirements: [...new Set(chunks.filter((c) => REQ.test(c) && !NOISE.test(c)))].slice(0, 40),
    fullText: text,
  };
}

// ── cv.md ────────────────────────────────────────────────────────────

function loadCv() {
  const raw = fs.readFileSync(path.join(ROOT, 'cv.md'), 'utf8');
  const out = [];
  let section = '(top)';
  for (const line of raw.split('\n')) {
    const h = line.match(/^#{2,3}\s+(.*)$/);
    if (h) { section = h[1].replace(/\*/g, '').trim(); continue; }
    const b = line.match(/^\s*-\s+(.*)$/);
    if (b && b[1].length > 25) out.push({ section, text: b[1].trim(), tokens: tokens(b[1]) });
  }
  return out;
}

// ── Story bank ───────────────────────────────────────────────────────

function loadStories() {
  const p = path.join(ROOT, 'interview-prep/story-bank.md');
  if (!fs.existsSync(p)) return { stories: [], map: null };
  const raw = fs.readFileSync(p, 'utf8');
  const stories = [...raw.matchAll(/^##\s+(\d+)\.\s+(.+)$/gm)].map((m) => ({ n: m[1], title: m[2].trim() }));
  const mapStart = raw.indexOf('## Competency map');
  const map = mapStart === -1 ? null : raw.slice(mapStart).split('\n##')[0].trim();
  return { stories, map };
}

// ── The pipeline.md row ──────────────────────────────────────────────

function pipelineMeta(url) {
  const p = path.join(ROOT, 'data/pipeline.md');
  if (!fs.existsSync(p)) return {};
  const line = fs.readFileSync(p, 'utf8').split('\n').find((l) => l.includes(url));
  if (!line) return {};
  const parts = line.replace(/^- \[[ x]\]\s*/, '').split(' | ').map((s) => s.trim());
  return { company: parts[1], role: parts[2], location: parts[3] };
}

// ── Assembly ─────────────────────────────────────────────────────────

function esc(s) { return String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' '); }

function build(jd, meta, cv, bank) {
  const num = REPORT_NUM || 'NNN';
  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const company = meta.company || jd.company || '{COMPANY}';
  const role = meta.role || jd.role || '{ROLE}';
  const L = [];

  L.push(`<!-- SKELETON, assembled by report-scaffold.mjs ${date}. Not a report.`);
  L.push(`     The "candidate from cv.md" column is WORD overlap, not an assessment of fit.`);
  L.push(`     The script does not know the honesty rules in modes/_profile.md and will`);
  L.push(`     propose things that must not be claimed:`);
  L.push(`       · standing in for a manager is NOT supervisory experience;`);
  L.push(`       · entries cv.md marks as independent or informally monetized are NOT`);
  L.push(`         professional experience;`);
  L.push(`       · a certificate, licence or tool the profile does not hold cannot appear`);
  L.push(`         in an answer, however well the word matched.`);
  L.push(`     Check every row and set Strength by hand. -->`);
  L.push('');
  L.push(`# Evaluation: ${company} — ${role}`);
  L.push('');
  L.push(`**Date:** ${date}`);
  L.push(`**URL:** ${jd.url}`);
  L.push('**Via:** —');
  L.push(`**Archetype:** {ARCHETYPE} — NOC ${jd.noc || '{NOC}'}, TEER ${jd.teer ?? '{TEER}'}${jd.noc ? ' (printed by Job Bank)' : ' (inferred — name the deciding duty)'}`);
  L.push('**Score:** {X.X}/5');
  L.push('**Legitimacy:** {tier}');
  L.push('**Work Auth:** ➖ Not needed');
  L.push(`**Verification:** ${jd.source === 'jobbank' ? `Job Bank, direct fetch ${date}, HTTP 200.` : `ATS cache, fetched ${jd.fetched || '?'}${jd.liveness ? `, ${jd.liveness}` : ''}.`}`);
  L.push('**PDF:** ❌ not generated');
  L.push('');
  L.push('---');
  L.push('');
  L.push('## Machine Summary');
  L.push('');
  L.push('```yaml');
  L.push(`date: ${date}`);
  L.push(`company: ${company}`);
  L.push(`role: ${role}`);
  L.push(`location: ${meta.location || jd.location || '{LOCATION}'}`);
  L.push(`noc: "${jd.noc || '{NOC}'}"`);
  L.push(`teer: ${jd.teer ?? '{TEER}'}`);
  L.push(`noc_inferred: ${jd.noc ? 'false' : 'true'}`);
  L.push('archetype: "{ARCHETYPE}"');
  L.push('score: {X.X}');
  L.push('score_rationale: "{FILL IN}"');
  L.push('legitimacy: {tier}');
  L.push('work_auth: Not needed');
  L.push(`advertised_comp: ${jd.wage ? `"${jd.wage}"` : 'null'}`);
  if (jd.employment) L.push(`employment_term: "${jd.employment}"`);
  if (jd.until) L.push(`advertised_until: "${jd.until}"`);
  L.push('eligibility_blocker: "{FILL IN}"');
  L.push('discard_reasons: []');
  L.push('via: null');
  L.push('company_confidential: false');
  L.push('risk_summary:');
  L.push('  legitimacy: "{tier}"');
  L.push('  classification: "{clear|flagged}"');
  L.push('  culture: "not_evaluated"');
  L.push('  interview_redflags: "not_evaluated"');
  L.push('  ai_infra: "not_evaluated"');
  L.push('```');
  L.push('');

  // Facts read off the page — never retyped by hand
  if (jd.source === 'jobbank') {
    L.push('## Facts from the page (read by the script)');
    L.push('');
    L.push('| Field | Value |');
    L.push('|---|---|');
    for (const [k, v] of [
      ['NOC / TEER', jd.noc ? `${jd.noc} · TEER ${jd.teer}` : '—'],
      ['Education', jd.education], ['Experience', jd.experience], ['Languages', jd.languages],
      ['Employment', jd.employment], ['Supervision', jd.supervision],
      ['Wage', jd.wage], ['Job Bank median', jd.median ? `${jd.median} $/h` : null],
      ['Advertised until', jd.until], ['Benefits', jd.benefits],
    ]) if (v) L.push(`| ${k} | ${esc(v)} |`);
    L.push('');
    if (jd.wage && jd.median) {
      const w = parseFloat(String(jd.wage).replace(/[^\d.]/g, ''));
      const m = parseFloat(jd.median);
      if (w && m) {
        const r = (w / m).toFixed(2);
        L.push(`**Rate against median:** ${r}x — ${r >= 1.5 ? '`unverified`, first question to HR: hourly or annual' : r >= 1.25 ? '`watch`, one question' : '`plausible`'}. Check with \`scripts/wage-check.mjs\`.`);
        L.push('');
      }
    }
  }

  // Block B — the mechanical half
  L.push('## B) Match with CV');
  L.push('');
  L.push('<!-- Set Strength by hand: Strong / Partial / Gap / Met. -->');
  L.push('');
  L.push('| JD requirement | Candidate from cv.md (word overlap) | Strength |');
  L.push('|---|---|---|');
  let matched = 0;
  for (const req of jd.requirements) {
    const rt = tokens(req);
    // The threshold adapts. Job Bank requirements are dropdown lines of three or four words
    // ("Organize and maintain inventory"), where a single exact hit already means something,
    // and a fixed "at least two matches" throws all of them away. A long ATS sentence, by
    // contrast, produces accidental overlap easily, so there two are needed.
    const cands = cv
      .map((b) => ({ b, ...overlap(rt, b.tokens) }))
      .filter((x) => x.score >= 0.3 || (x.hits.length >= 2 && x.score > 0.14))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    if (cands.length) matched += 1;
    const cell = cands.length
      ? cands.map((c) => `${c.b.section} — «${esc(c.b.text.slice(0, 110))}» _(${c.hits.join(', ')})_`).join('<br>')
      : '**no match — check by hand**';
    L.push(`| ${esc(req.slice(0, 180))} | ${cell} | {?} |`);
  }
  L.push('');
  L.push(`<!-- requirements: ${jd.requirements.length}, with a candidate: ${matched}, without: ${jd.requirements.length - matched} -->`);
  L.push('');
  L.push('### Gaps');
  L.push('');
  L.push('<!-- For each Gap: blocker or not · is there adjacent experience · how to phrase it.');
  L.push('     Name separately the duty lines that have led to a posting being turned down before:');
  L.push('     train workers · technical advice on product quality · production scheduling ·');
  L.push('     estimate materials and labour. -->');
  L.push('');

  // Story bank — by reference, never retyped
  L.push('## F) Interview Plan');
  L.push('');
  if (bank.stories.length) {
    L.push('<!-- Do NOT retype the stories. Reference interview-prep/story-bank.md by number. -->');
    L.push('');
    L.push('| # | JD requirement | Story from the bank |');
    L.push('|---|---|---|');
    L.push('| 1 | {requirement} | {N}. {title} |');
    L.push('');
    L.push('**Available stories:**');
    L.push('');
    for (const s of bank.stories) L.push(`- **${s.n}.** ${s.title}`);
    L.push('');
    if (bank.map) {
      L.push('<details><summary>Competency map from the bank</summary>');
      L.push('');
      L.push(bank.map);
      L.push('');
      L.push('</details>');
      L.push('');
    }
  } else {
    L.push('<!-- interview-prep/story-bank.md not found. -->');
    L.push('');
  }

  // The remaining blocks — frame only
  for (const [h, hint] of [
    ['## A) Role Summary', 'Table + TL;DR. Geo-mismatch and work-authorization checks.'],
    ['## C) Level and Strategy', 'The level in the JD against the profile\'s level. Contract length on its own line.'],
    ['## D) Comp and Demand', 'State the rate hourly, as a fact. Do NOT score it (modes/_profile.md → Comp Targets).'],
    ['## E) Customization Plan', 'Top-5 CV edits. LinkedIn — not applicable.'],
    ['## G) Posting Legitimacy', 'Signals 1-12. Job Bank Tasks is a dropdown, NOT a legitimacy signal.'],
    ['## Risk Summary', 'The caveat: why a score below 4.0 can still mean "apply" under an Express Entry objective.'],
  ]) { L.push(h); L.push(''); L.push(`<!-- ${hint} -->`); L.push(''); }

  L.push('## Keywords extracted');
  L.push('');
  const freq = new Map();
  for (const req of jd.requirements) for (const t of tokens(req)) freq.set(t, (freq.get(t) || 0) + 1);
  L.push([...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 22).map((x) => x[0]).join(' · '));
  L.push('');
  L.push('## Apply path');
  L.push('');
  L.push(jd.source === 'jobbank'
    ? '<!-- Check: an Indeed relay (two separate files) or a direct application/email. See modes/_custom.md → Apply Paths. -->'
    : '<!-- Check the form on the board. -->');
  L.push('');
  return L.join('\n');
}

// ── main ─────────────────────────────────────────────────────────────

async function main() {
  if (!URL_ARG) {
    console.error('usage: node scripts/report-scaffold.mjs --url <url> [--report N] [--out path]');
    process.exit(1);
  }
  let jd = loadAtsCache(URL_ARG);
  if (!jd && /jobbank\.gc\.ca/.test(URL_ARG)) jd = await loadJobBank(URL_ARG);
  if (!jd) {
    console.error(`No source for ${URL_ARG}.`);
    console.error('ATS: run node scripts/fetch-ats-jds.mjs first (cache in batch/ats-jd-cache/).');
    console.error('A missing cache is not a verdict on the posting: it is a tool failure.');
    process.exit(1);
  }
  if (jd.error) {
    console.error(`Cache present but holds no text: ${jd.error}. A tool failure, not a dead posting.`);
    process.exit(1);
  }

  const out = build(jd, pipelineMeta(URL_ARG), loadCv(), loadStories());
  const dest = OUT_ARG || (REPORT_NUM ? path.join(ROOT, 'output', `report-scaffold-${REPORT_NUM}.md`) : null);
  if (dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, out);
    const reqs = jd.requirements.length;
    console.log(`✅ ${path.relative(ROOT, dest)}`);
    console.log(`   source: ${jd.source} · requirements: ${reqs} · NOC: ${jd.noc || 'not printed, infer it from the duties'}`);
    console.log('   Strength in table B and every prose block are filled in by hand.');
  } else {
    console.log(out);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}
