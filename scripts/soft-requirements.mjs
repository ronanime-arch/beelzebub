#!/usr/bin/env node
// Applies the agreed soft-requirements predicate to batch/ats-jd-cache/.
// Zero tokens, no network -- pure text matching over already-downloaded JDs.
//
//   node scripts/soft-requirements.mjs [--out output/ats-soft-requirements-{date}.md]
//
// The predicate (user-agreed 2026-08-13, wordlists confirmed 2026-08-13):
//
//   1. Cut the carve-out phrases out of the text FIRST. They contain the
//      trigger words but were explicitly ruled not to be rejections, and
//      "no experience required" would otherwise reject the very postings the
//      run exists to find.
//   2. Reject the posting if what remains still contains `required` or
//      `must have`. `requirements` (a section heading everywhere) is not a
//      trigger -- the word boundary keeps them apart.
//   3. Of the survivors, keep only those carrying at least one training or
//      soft-phrasing signal.
//
// A posting with no trigger and no signal is neither passed nor rejected: it
// lands in its own group so nothing is silently dropped.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = join(ROOT, 'batch/ats-jd-cache');

const args = process.argv.slice(2);
// Local date, not UTC: after 20:00 ET toISOString() already reads tomorrow, and
// every other date in this project (tracker rows, EI weeks) is local.
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const outArg = args.indexOf('--out');
const OUT = outArg === -1
  ? join(ROOT, `output/ats-soft-requirements-${today}.md`)
  : join(ROOT, args[outArg + 1]);

// --- the predicate ----------------------------------------------------------

// Cut before testing. Each also counts as a positive where noted.
// ─── The three word lists, and how to change them ────────────────────────────
//
// The predicate is: cut the CARVE_OUTS out of the text first, then look for a
// TRIGGER in what remains, then look for a SIGNAL. Order matters — "no experience
// required" contains the word `required`, so removing carve-outs first is what
// stops it rejecting the very postings you are looking for.
//
//   CARVE_OUTS  phrases to delete before matching. `signal` names what the phrase
//               counts as, or null when it counts as nothing:
//                 { re: /\bnice to have\b/gi, signal: 'preferred' },
//   TRIGGERS    a hard requirement stated in the text. Keep this list SHORT:
//                 { label: 'minimum', re: /\bminimum\s+\d+\s+years?\b/gi },
//   SIGNALS     wording that suggests the bar is soft:
//                 { label: 'will train', re: /\bwill\s+train\b/gi },
//
// Every `re` needs the `g` flag, because the carve-out pass uses .replace() over
// the whole text. Add `i` unless you mean the match to be case-sensitive.
//
// A word that is a requirement in your field may be boilerplate in another. Read
// the measurements in the comments below before deleting an entry: each one is
// there because it changed a real result.
const CARVE_OUTS = [
  { re: /\bno\s+(?:prior\s+|previous\s+)?experience\s+(?:is\s+)?(?:necessary|required|needed)\b/gi, signal: 'no experience required' },
  { re: /\bnot\s+required\b/gi, signal: null },
  { re: /\bmust\s+be\s+legally\s+(?:authorized|authorised|eligible|entitled)\b/gi, signal: null },
  { re: /\bminimum\s+(?:of\s+)?\d+\+?\s*(?:-\s*\d+\s*)?years?\b/gi, signal: null },
  { re: /\bpreferred\b/gi, signal: 'preferred' },
  // Narrowed 2026-08-13: bare `asset` also matches corporate boilerplate --
  // AGF passed the screen on "globally diverse asset management firm" in its
  // company blurb, not on a soft requirement. Only the phrase counts now.
  { re: /\b(?:is\s+|would\s+be\s+|considered\s+)?an\s+assets?\b/gi, signal: 'an asset' },
  // The parenthetical form is the same soft requirement with the sentence
  // dropped -- "Previous dispatching experience (asset)." at UAP. Narrowing to
  // `an asset` alone lost it.
  { re: /\(\s*(?:an\s+)?assets?\s*\)/gi, signal: '(asset)' },
];

const TRIGGERS = [
  { label: 'required', re: /\brequired\b/gi },
  { label: 'must have', re: /\bmust\s+have\b/gi },
];

const SIGNALS = [
  'will train', 'willing to train', 'we train', 'training provided', 'training is provided',
  'on-the-job training', 'on the job training', 'paid training', 'no experience necessary',
  'entry level', 'entry-level', 'apprentice', 'mentorship', 'nice to have', 'an asset',
  'familiarity with', 'exposure to', 'ideally',
];

export function snippet(text, index, span = 90) {
  return text.slice(Math.max(0, index - span), index + span).replace(/\s+/g, ' ').trim();
}

export function classify(text) {
  let stripped = text;
  const carved = new Set();
  for (const { re, signal } of CARVE_OUTS) {
    if (re.test(stripped)) {
      re.lastIndex = 0;
      if (signal) carved.add(signal);
      stripped = stripped.replace(re, ' ');
    }
    re.lastIndex = 0;
  }

  const triggers = [];
  for (const { label, re } of TRIGGERS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(stripped)) !== null) {
      triggers.push({ label, quote: snippet(stripped, m.index) });
      if (triggers.length >= 12) break;
    }
    re.lastIndex = 0;
  }

  const lower = text.toLowerCase();
  const signals = [...carved];
  for (const s of SIGNALS) if (lower.includes(s)) signals.push(s);

  const verdict = triggers.length ? 'reject' : signals.length ? 'pass' : 'no-signal';
  return { verdict, triggers, signals: [...new Set(signals)] };
}

// --- load -------------------------------------------------------------------
// CLI only. Importing this file for `classify` must not touch the cache dir.

// Location is reported, never scored -- it only decides the order he reads them
// in (Queue Order, modes/_custom.md), so keep the split cosmetic.
const GTA = /\b(mississauga|toronto|brampton|oakville|milton|etobicoke|scarborough|north york|vaughan|markham|richmond hill|burlington|halton|peel|erin mills|concord|woodbridge|pickering|ajax|whitby|oshawa|newmarket|aurora|caledon|bolton|gta|greater toronto)\b/i;
// "Ontario, CA" is Ontario, CALIFORNIA -- the trap that produced reports 008 and
// 011. Bare "ontario" is only trusted when Canada is spelled out next to it.
const ONTARIO_CALIFORNIA = /\bontario,\s*(ca|california)\b/i;
const ONTARIO = /(,\s*on\b|\bontario,\s*canada\b|\b(hamilton|ottawa|london|kitchener|waterloo|guelph|cambridge|barrie|kingston|windsor|niagara|brantford|peterborough|sudbury|thunder bay|blue mountains)\b)/i;

export function place(e) {
  return [e.location, e.title, e.company].filter(Boolean).join(' | ');
}
export function bucket(e) {
  const p = place(e);
  if (ONTARIO_CALIFORNIA.test(p)) return 2;
  if (GTA.test(p)) return 0;
  if (ONTARIO.test(p)) return 1;
  return 2;
}
export const BUCKET_NAMES = ['GTA — no relocation', 'Ontario outside the GTA', 'Elsewhere'];

// --- CLI ---------------------------------------------------------------------
// Guarded: importing this file for `classify`/`bucket` must not read the cache.

if (isMainModule(import.meta.url)) {

const entries = readdirSync(CACHE_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(CACHE_DIR, f), 'utf8')));

const readable = entries.filter((e) => e.ok && e.text?.trim());
const unreadable = entries.filter((e) => !e.ok || !e.text?.trim());

const results = readable.map((e) => ({ ...e, ...classify(e.text) }));

function render(list) {
  return list
    .sort((a, b) => bucket(a) - bucket(b) || String(a.company).localeCompare(String(b.company)))
    .map((e) => {
      const lines = [
        `### ${e.company} — ${e.role || e.title}`,
        '',
        `- Location: ${e.location || '(not published)'} · bucket: ${BUCKET_NAMES[bucket(e)]}`,
        `- URL: ${e.url}`,
      ];
      if (e.signals.length) lines.push(`- Signals: ${e.signals.join(' · ')}`);
      for (const t of e.triggers) lines.push(`- Trigger \`${t.label}\`: …${t.quote}…`);
      return lines.join('\n');
    })
    .join('\n\n');
}

const pass = results.filter((r) => r.verdict === 'pass');
const reject = results.filter((r) => r.verdict === 'reject');
const nosig = results.filter((r) => r.verdict === 'no-signal');

const doc = `# ATS postings — soft-requirements screen (${today})

Predicate: reject on \`required\` / \`must have\` after cutting the agreed carve-outs,
then keep only what carries a training or soft-phrasing signal. Text matching only —
no scoring, no TEER judgement, no recommendation. Location decides reading order, nothing else.

Source: \`batch/ats-jd-cache/\` — ${readable.length} readable of ${entries.length} downloaded.

| Verdict | Count |
|---|---|
| pass — no trigger, has a training/soft signal | ${pass.length} |
| reject — trigger survives the carve-outs | ${reject.length} |
| no-signal — no trigger, but no signal either | ${nosig.length} |
| unreadable — tool failed, posting NOT judged | ${unreadable.length} |

## PASS (${pass.length})

${render(pass) || '(none)'}

## NO SIGNAL (${nosig.length})

${render(nosig) || '(none)'}

## REJECT (${reject.length})

${render(reject) || '(none)'}

## UNREADABLE (${unreadable.length})

A tool failure is never a verdict — these are neither passed nor rejected.

${unreadable.map((e) => `- ${e.company} — ${e.role || '(role not in queue line)'} — \`${e.error}\` — ${e.url}`).join('\n') || '(none)'}
`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, doc);

console.log(`pass ${pass.length} · no-signal ${nosig.length} · reject ${reject.length} · unreadable ${unreadable.length}`);
console.log(`GTA in pass: ${pass.filter((e) => bucket(e) === 0).length} · Ontario: ${pass.filter((e) => bucket(e) === 1).length} · elsewhere: ${pass.filter((e) => bucket(e) === 2).length}`);
console.log(`-> ${OUT}`);

}
