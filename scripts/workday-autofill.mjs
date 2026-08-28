#!/usr/bin/env node
/**
 * workday-autofill.mjs — generate a browser-console snippet that fills the Work Experience
 * text fields of a Workday application from cv.md.
 *
 * Usage:
 *   node scripts/workday-autofill.mjs                 # writes output/workday-autofill-{date}.js
 *   node scripts/workday-autofill.mjs --stdout        # print the snippet
 *   node scripts/workday-autofill.mjs --cv path.md --date 2026-08-17
 *
 * WHY A CONSOLE SNIPPET AND NOT A BETTER RESUME FILE
 * Measured over two runs on 2026-08-16/17 against a real OMERS application: Workday's
 * "Autofill with Resume" gets roles, dates and role descriptions right (11 of 11 roles),
 * and cannot fill anything backed by one of its internal lookup lists. Rewriting the
 * resume changed none of it — some non-anglophone city names were dropped to country
 * level while others passed; a lowercase generic employer name was refused whatever its
 * capitalisation; a job title containing a comma left the required Job Title field empty,
 * and so did the same title with the comma replaced by a dash. Those are lookups, and a text file
 * cannot reach them. Setting the input value directly can.
 *
 * WHAT IT DOES NOT TOUCH
 * Degree, Field of Study, Language, Overall proficiency and Skills are not plain inputs —
 * they are listbox widgets whose value is an internal id, so they need a real click on a
 * real option. They stay manual; `workday-fields.mjs` prints them for copying.
 * The snippet never clicks Submit, Save, Continue, or any other button.
 *
 * REACT
 * Workday's UI is React. Assigning `el.value = x` updates the DOM node but not React's
 * internal state, so the field looks filled and saves empty. The snippet goes through the
 * prototype's native value setter and then dispatches input/change, which is what React
 * listens for.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseExperience, formTitle, deAccent } from './workday-fields.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** "03/2023" -> { month: "3", year: "2023" }. Workday's spinners take an unpadded month. */
function splitDate(value) {
  const m = String(value ?? '').match(/^(\d{1,2})\/(\d{4})$/);
  if (!m) return { month: '', year: '' };
  return { month: String(Number(m[1])), year: m[2] };
}

function buildPayload(experience) {
  return experience.map((job) => ({
    title: formTitle(job.role),
    company: job.company,
    location: job.location,
    from: splitDate(job.from),
    to: job.current ? { month: '', year: '' } : splitDate(job.to),
    current: Boolean(job.current),
    description: job.bullets.map((b) => `- ${deAccent(b)}`).join('\n'),
  }));
}

function buildSnippet(payload) {
  return `/* career-ops — Workday Work Experience filler
   Generated from cv.md. Reads nothing, sends nothing, clicks no buttons.
   Run it on the "My Experience" step AFTER the blocks exist (either from
   "Autofill with Resume" or from clicking "Add Another" the right number of times).
   Set DRY_RUN to true to see what it would change without changing anything. */
(() => {
  const DRY_RUN = false;
  const DATA = ${JSON.stringify(payload, null, 2)};

  const qsa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const A = (id) => \`[data-automation-id="\${id}"]\`;

  /* React ignores a plain value assignment; go through the prototype setter, then tell it. */
  function setNative(el, value) {
    if (!el || el.value === value) return false;
    if (DRY_RUN) return true;
    const proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  /* The block wrapper has no stable automation id, so climb from the Job Title input until
     the ancestor also contains this block's Company input. Caps out rather than reaching
     the whole form. */
  function blockOf(titleEl) {
    let n = titleEl;
    for (let i = 0; i < 12 && n; i++, n = n.parentElement) {
      if (n.querySelector(A('companyName'))) return n;
    }
    return null;
  }

  const titles = qsa(\`input\${A('jobTitle')}\`);
  if (!titles.length) {
    console.log('%cNo Work Experience blocks found. Are you on the My Experience step?', 'color:#c00');
    return;
  }
  if (titles.length < DATA.length) {
    console.log(\`%cOnly \${titles.length} blocks for \${DATA.length} roles. Click "Add Another" \${DATA.length - titles.length} more time(s), then run this again.\`, 'color:#c60');
  }

  let changed = 0;
  const report = [];

  titles.forEach((titleEl, i) => {
    const job = DATA[i];
    if (!job) return;
    const block = blockOf(titleEl);
    if (!block) { report.push([i + 1, job.title, 'block not found']); return; }

    const before = [];
    const put = (el, value, label) => {
      if (!el) { before.push(\`\${label}: field missing\`); return; }
      if (value === '' || value === undefined) return;
      const old = el.value;
      if (setNative(el, value)) { changed++; if (old !== value) before.push(\`\${label}: "\${old}" -> "\${value}"\`); }
    };

    put(titleEl, job.title, 'Job Title');
    put(block.querySelector(\`input\${A('companyName')}\`), job.company, 'Company');
    put(block.querySelector(\`input\${A('location')}\`), job.location, 'Location');

    const months = qsa(\`input\${A('dateSectionMonth-input')}\`, block);
    const years = qsa(\`input\${A('dateSectionYear-input')}\`, block);
    put(months[0], job.from.month, 'From month');
    put(years[0], job.from.year, 'From year');
    if (!job.current) {
      put(months[1], job.to.month, 'To month');
      put(years[1], job.to.year, 'To year');
    }

    const box = block.querySelector(\`input\${A('currentlyWorkHere')}\`);
    if (box && box.checked !== job.current) {
      if (!DRY_RUN) box.click();
      before.push(\`I currently work here: \${job.current ? 'ticked' : 'unticked'}\`);
    }

    const area = block.querySelector('textarea');
    put(area, job.description, 'Role Description');

    report.push([i + 1, job.title, before.length ? before.join(' | ') : 'already correct']);
  });

  console.log(\`%ccareer-ops: \${DRY_RUN ? 'DRY RUN — nothing changed' : changed + ' field(s) set'} across \${Math.min(titles.length, DATA.length)} block(s)\`, 'color:#070;font-weight:bold');
  console.table(report.map(([n, title, what]) => ({ '#': n, 'Job Title': title, Changed: what })));
  console.log('%cStill manual: Degree, Field of Study, Languages, Overall, Skills, Resume upload. Nothing was submitted.', 'color:#666');
})();
`;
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
  const experience = parseExperience(lines);
  if (!experience.length) {
    console.error(`No roles parsed from ${cvPath}.`);
    process.exit(1);
  }

  const snippet = buildSnippet(buildPayload(experience));

  if (args.includes('--stdout')) {
    process.stdout.write(snippet);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, `workday-autofill-${date}.js`);
  writeFileSync(outPath, snippet, 'utf8');
  console.log(`✅ ${experience.length} roles baked in`);
  console.log(`📄 ${outPath}`);
  console.log('   Paste the whole file into the browser console on the My Experience step.');
}

main();
