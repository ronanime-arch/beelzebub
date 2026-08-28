#!/usr/bin/env node
/**
 * workday-fields.mjs — turn cv.md into the two things a Workday application needs.
 *
 * Usage:
 *   node scripts/workday-fields.mjs                 # writes both files to output/
 *   node scripts/workday-fields.mjs --stdout        # print the field sheet instead
 *   node scripts/workday-fields.mjs --cv path.md    # read a different source CV
 *   node scripts/workday-fields.mjs --date 2026-08-17
 *
 * Writes:
 *   output/cv-autofill-workday-{date}.txt   resume laid out for Workday's resume parser
 *   output/workday-fields-{date}.md         block-by-block field sheet for manual entry
 *
 * WHY THIS EXISTS
 * Workday applications cost time in two places, and neither is the job description.
 * First, "Autofill with Resume" mis-parses a normally formatted CV: on 2026-08-16 it
 * dropped one role entirely and read a `Company - City, Country` heading plus its
 * `Oct 2022 - Sep 2023` date line as a start date of 03/2022. Both failures came from putting company and location on
 * one line with a dash. This script emits one field per line instead.
 * Second, the fields still have to be checked by hand afterwards, which meant retyping
 * every block into chat. The field sheet is that list, generated.
 *
 * The autofill resume carries EVERY role in cv.md, unlike a tailored PDF that drops
 * roles to hold two pages — the form has no page limit and a missing role reads as a
 * gap. Tailoring stays in the pdf mode; this file is the complete record.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Roles whose cv.md heading carries no employer (`### Some Job Title` with no company).
 * Workday's Company field is required, so a blank is not an option. Add a line here rather
 * than inventing an employer name inside the parser. Keyed by the cv.md heading.
 */
/**
 * ATS skill terms. `cv.md` has no Skills section — it has Core Competencies, written as
 * long prose phrases that no parser matches. Every term below is backed by a line in
 * `cv.md`; nothing here is a new claim. Workday itself ignores skills in an uploaded
 * resume (measured 2026-08-17, both runs produced an empty list), but other ATS parsers
 * read them, so the section stays.
 */
const SKILLS = [
  'Data Entry', 'Records Management', 'Inventory Management', 'Inventory Auditing',
  'Invoice Verification', 'Customer Order Management', 'Cash Handling', 'Customer Service',
  'Scheduling', 'Filing', 'Administrative Support', 'Microsoft Office', 'Microsoft Excel',
  'Microsoft Outlook', 'Microsoft Word',
];

/**
 * `cv.md` writes the vocational programme as a bare `### Tourism Technician (Rural
 * the field of study with no credential word, so the Degree line came out empty.
 * Keyed by school name, as written in cv.md. Fill in your own.
 */
const DEGREE_OVERRIDES = {
  // 'Post-Secondary Vocational School': 'Vocational Certificate',
};

// Keyed by the cv.md role heading. Fill in your own.
//
// Worth knowing before you trust one of these: Workday's Company field is backed by an
// internal lookup, and a name it does not recognise fails in two different ways. Measured
// 2026-08-17 on a generic employer name: lowercase filled the field with the first word of
// the LOCATION line instead, title case left it empty. Neither is an error message. When
// that happens the field has to be typed into the form by hand.
const COMPANY_OVERRIDES = {
};

/**
 * Job titles are matched against a Workday taxonomy, not parsed as free text. `Partner,
 * Cleaning Services` and `Partner - Cleaning Services` both left the required Job Title
 * field empty with the line dumped as loose text above the block (measured 2026-08-17,
 * two runs). The rewrite below is kept only so the value matches what has to be typed in
 * by hand; it does not make the parser accept it.
 */
const TITLE_CLEANUPS = [
  [/^Partner,\s*/i, 'Partner - '],
];

/** Applies TITLE_CLEANUPS, then strips any remaining comma. */
function formTitle(role) {
  let t = role;
  for (const [re, to] of TITLE_CLEANUPS) t = t.replace(re, to);
  return t.replace(/,/g, ' -').replace(/\s{2,}/g, ' ').trim();
}

/** Company strings that carry a descriptor cv.md wants but a form field does not. */
const COMPANY_CLEANUPS = [
  [/\s*\(Online Footwear Retailer\)/i, ''],
];

const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** ATS parsers mangle diacritics; Ł has no decomposed form, so it is mapped explicitly. */
function deAccent(s) {
  return s
    .replace(/Ł/g, 'L').replace(/ł/g, 'l')
    .replace(/[—–]/g, '-').replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
    .normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

/** "Nov 2023" -> "11/2023"; "2011" -> "2011"; anything else is passed through untouched. */
function toNumericDate(token) {
  const t = token.trim();
  const m = t.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{4})$/);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon) return `${mon}/${m[2]}`;
  }
  if (/^\d{4}$/.test(t)) return t;
  return t;
}

/** Splits "Nov 2023 – Jul 2026" on any dash form. Returns [from, to]. */
function splitRange(range) {
  const parts = range.split(/\s*[–—-]\s*/);
  if (parts.length < 2) return [range.trim(), ''];
  return [parts[0].trim(), parts.slice(1).join(' - ').trim()];
}

/** Meta line: `*Location, parts · Nov 2023 – Jul 2026*` -> { location, from, to }. */
function parseMeta(line) {
  const bare = line.replace(/^\*+/, '').replace(/\*+$/, '').trim();
  const parts = bare.split('·').map((s) => s.trim());
  const range = parts.pop() ?? '';
  const [fromRaw, toRaw] = splitRange(range);
  // A running role is written "Nov 2026 – Present" in cv.md. Workday wants the To field
  // left empty and "I currently work here" ticked instead, so flag it rather than
  // writing the word "Present" into a date field.
  const current = /^(present|current|now|ongoing)$/i.test(toRaw.trim());
  return {
    location: deAccent(parts.join(', ')),
    from: toNumericDate(fromRaw),
    to: current ? '' : toNumericDate(toRaw),
    current,
    rangeRaw: range,
  };
}

/** Collects `### heading` blocks under a `## section` until the next `##`. */
function sectionBlocks(lines, sectionTitle) {
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${sectionTitle}`.toLowerCase());
  if (start === -1) return [];
  const blocks = [];
  let cur = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s/.test(line)) break;
    if (/^###\s/.test(line)) {
      if (cur) blocks.push(cur);
      cur = { heading: line.replace(/^###\s*/, '').trim(), meta: null, bullets: [] };
      continue;
    }
    if (!cur) continue;
    if (!cur.meta && /^\*[^*]/.test(line.trim())) { cur.meta = parseMeta(line); continue; }
    if (/^-\s+/.test(line.trim())) cur.bullets.push(line.trim().replace(/^-\s+/, ''));
  }
  if (cur) blocks.push(cur);
  return blocks;
}

function parseExperience(lines) {
  return sectionBlocks(lines, 'Professional Experience').map((b) => {
    const [roleRaw, companyRaw] = b.heading.split(/\s+—\s+/);
    const role = roleRaw.trim();
    let company = (companyRaw ?? COMPANY_OVERRIDES[role] ?? '').trim();
    for (const [re, to] of COMPANY_CLEANUPS) company = company.replace(re, to);
    return { role, company: deAccent(company), ...b.meta, bullets: b.bullets };
  });
}

function parseEducation(lines) {
  return sectionBlocks(lines, 'Education').map((b) => {
    const [degreeRaw, fieldRaw] = b.heading.split(/\s+—\s+/);
    const metaParts = (b.meta?.location ?? '').split(',').map((s) => s.trim());
    const school = metaParts[0] ?? '';
    return {
      degree: (DEGREE_OVERRIDES[school] ?? degreeRaw).trim(),
      field: (fieldRaw ?? degreeRaw).trim(),
      school: metaParts[0] ?? '',
      place: metaParts.slice(1).join(', '),
      from: b.meta?.from ?? '',
      to: b.meta?.to ?? '',
      notes: b.bullets,
    };
  });
}

function parseHeader(lines) {
  const name = (lines.find((l) => /^#\s/.test(l)) ?? '# ').replace(/^#\s*/, '').trim();
  const contactLine = lines.find((l) => l.includes('·') && /@/.test(l)) ?? '';
  const parts = contactLine.split('·').map((s) => s.trim()).filter(Boolean);
  return {
    name,
    location: parts.find((p) => !/@/.test(p) && !/^\+?[\d\s()-]+$/.test(p)) ?? '',
    phone: parts.find((p) => /^\+?[\d\s()-]{7,}$/.test(p)) ?? '',
    email: parts.find((p) => /@/.test(p)) ?? '',
  };
}

function parseCertifications(lines) {
  const start = lines.findIndex((l) => l.trim().toLowerCase() === '## certifications');
  if (start === -1) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    const t = lines[i].trim();
    if (/^-\s+/.test(t)) out.push(t.replace(/^-\s+/, ''));
  }
  return out;
}

function parseLanguages(lines) {
  const line = lines.find((l) => /^\*\*Languages:\*\*/.test(l.trim()));
  if (!line) return [];
  return line.replace(/^\*\*Languages:\*\*/, '').split('·').map((s) => s.trim()).filter(Boolean);
}

function buildAutofillResume({ header, experience, education, certifications, languages }) {
  // The work-authorization line is the answer `modes/_profile.md` prescribes for any form
  // that asks. Stating it up front stops a screener guessing; the permit's expiry is
  // deliberately not here, and is answered only when asked directly.
  const out = [
    header.name, header.location, header.phone, header.email, '',
    'Authorized to work in Canada - open work permit, no sponsorship required.', '', '',
  ];
  out.push('WORK EXPERIENCE', '');
  for (const job of experience) {
    out.push(formTitle(job.role), job.company, job.location, `${job.from} - ${job.current ? 'Present' : job.to}`);
    for (const b of job.bullets) out.push(`- ${deAccent(b)}`);
    out.push('');
  }
  out.push('', 'EDUCATION', '');
  // Education does not survive the parser and this layout does not fix it. Both with and
  // without a city line (measured 2026-08-17, two runs) Workday produced ONE entry holding
  // the second school's name and the first school's years. Degree is a picklist, so the
  // section has to be entered by hand regardless — the field sheet is what carries it.
  for (const ed of education) {
    out.push(deAccent(ed.school));
    out.push(ed.field === ed.degree ? ed.degree : `${ed.degree}, ${ed.field}`);
    out.push(`${ed.from} - ${ed.to}`);
    out.push('');
  }
  if (certifications.length) {
    out.push('', 'CERTIFICATIONS', '');
    for (const c of certifications) out.push(deAccent(c));
    out.push('');
  }
  if (SKILLS.length) {
    out.push('', 'SKILLS', '');
    for (const s of SKILLS) out.push(s);
    out.push('');
  }
  if (languages.length) {
    out.push('', 'LANGUAGES', '');
    for (const l of languages) out.push(l);
    out.push('');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

function buildFieldSheet({ experience, education, languages }, date) {
  const out = [
    `# Workday application fields — generated ${date}`,
    '',
    'Source: `cv.md`. Every block: **Job Title\\*** · **Company\\*** · **Location** ·',
    '**I currently work here** · **From\\*** · **To\\*** · **Role Description**.',
    '',
    'Leave **I currently work here** unchecked unless the role is still running.',
    '',
    '## Work Experience',
    '',
  ];
  experience.forEach((job, i) => {
    out.push(`### Work Experience ${i + 1}`);
    out.push(`- Job Title: \`${formTitle(job.role)}\``);
    out.push(`- Company: \`${job.company || 'MISSING — no employer in cv.md, add one'}\``);
    out.push(`- Location: \`${job.location}\``);
    out.push(job.current
      ? `- I currently work here: **TICK IT** · From: \`${job.from}\` · To: leave empty`
      : `- From: \`${job.from}\` · To: \`${job.to}\``);
    out.push('- Role Description:');
    out.push('```');
    for (const b of job.bullets) out.push(deAccent(b));
    out.push('```', '');
  });
  out.push('## Education', '');
  education.forEach((ed, i) => {
    out.push(`### Education ${i + 1}`);
    out.push(`- School or University: \`${deAccent(ed.school)}\``);
    out.push(`- Degree: \`${ed.degree}\``);
    out.push(`- Field of Study: \`${ed.field}\` — a picklist; leave blank if nothing genuinely matches`);
    out.push(`- From: \`${ed.from}\` · To: \`${ed.to}\``);
    out.push('');
  });
  if (languages.length) {
    out.push('## Languages', '');
    out.push('Tick "I am fluent in this language" only for a native or fluent language.', '');
    for (const l of languages) out.push(`- ${l}`);
    out.push('');
  }
  return out.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const argOf = (flag) => {
    const i = args.indexOf(flag);
    return i === -1 ? null : args[i + 1];
  };
  const cvPath = argOf('--cv') ?? join(ROOT, 'cv.md');
  const date = argOf('--date') ?? new Date().toISOString().slice(0, 10);
  const outDir = argOf('--out-dir') ?? join(ROOT, 'output');

  const lines = readFileSync(cvPath, 'utf8').split(/\r?\n/);
  const parsed = {
    header: parseHeader(lines),
    experience: parseExperience(lines),
    education: parseEducation(lines),
    certifications: parseCertifications(lines),
    languages: parseLanguages(lines),
  };

  if (!parsed.experience.length) {
    console.error(`No roles parsed from ${cvPath} — expected "## Professional Experience" with "### Role — Company" headings.`);
    process.exit(1);
  }

  const missing = parsed.experience.filter((j) => !j.company).map((j) => j.role);
  const sheet = buildFieldSheet(parsed, date);

  if (args.includes('--stdout')) {
    process.stdout.write(sheet);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const resumePath = join(outDir, `cv-autofill-workday-${date}.txt`);
  const sheetPath = join(outDir, `workday-fields-${date}.md`);
  writeFileSync(resumePath, buildAutofillResume(parsed), 'utf8');
  writeFileSync(sheetPath, sheet, 'utf8');

  console.log(`✅ ${parsed.experience.length} roles, ${parsed.education.length} education entries`);
  console.log(`📄 ${resumePath}`);
  console.log(`📋 ${sheetPath}`);
  if (missing.length) {
    console.log(`⚠️  no employer in cv.md for: ${missing.join(', ')} — add to COMPANY_OVERRIDES`);
  }
}

export { parseHeader, parseExperience, parseEducation, parseCertifications, parseLanguages, formTitle, deAccent };

// Only run the CLI when invoked directly, so workday-autofill.mjs can reuse the parser.
if (isMainModule(import.meta.url)) main();
