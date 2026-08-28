#!/usr/bin/env node
/**
 * jobbank-search.mjs — local parser for a Job Bank (jobbank.gc.ca) saved-search
 * page. Reads real, geo-filtered results directly from the site instead of
 * relying on Google's WebSearch cache (which can be weeks stale and doesn't
 * respect radius/location at all for this domain).
 *
 * IMPORTANT — the `locationstring` query param is cosmetic only: Job Bank's
 * search backend ignores it for filtering and returns results from across
 * Canada. Real location filtering requires the numeric `mid` (municipality
 * ID) + `d` (radius in km) params instead, e.g. `mid=22433&d=25` for a 25km
 * radius around Mississauga, ON. Discovered by testing both against live
 * results (a `locationstring`-only query returned Kelowna BC, Windsor ON,
 * Edmonton AB, etc. inside a `sort=D` "nearby" search).
 *
 * Usage: node scripts/parsers/jobbank-search.mjs "<careers_url>"
 * `careers_url` must already include searchstring + mid + d (see portals.yml).
 *
 * Output: JSON `{ jobs: [{ title, url, company, location, salary, postedAt }] }`
 * to stdout, per the scan.mjs local-parser contract (README: modes/scan.md).
 * Exit 0 on success (including zero results); exit 1 with `{ error }` on a
 * hard failure so scan.mjs falls back cleanly instead of crashing the run.
 */

import { chromium } from 'playwright';
import { LIVENESS_CONTEXT_OPTIONS, rejectPrivateOrInvalid } from '../../liveness-browser.mjs';

const NAVIGATE_TIMEOUT_MS = 20_000;
const HYDRATION_WAIT_MS = 1_500;

const MONTHS = {
  january: '01', february: '02', march: '03', april: '04', may: '05', june: '06',
  july: '07', august: '08', september: '09', october: '10', november: '11', december: '12',
};

// "July 31, 2026" -> "2026-07-31". Returns '' on anything unrecognized so a
// format change on the site degrades to "no date" rather than a bad date.
function toIsoDate(text) {
  const m = String(text || '').trim().match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/);
  if (!m) return '';
  const month = MONTHS[m[1].toLowerCase()];
  if (!month) return '';
  return `${m[3]}-${month}-${m[2].padStart(2, '0')}`;
}

async function main() {
  const url = process.argv[2];
  if (!url) {
    console.error(JSON.stringify({ error: 'usage: jobbank-search.mjs <careers_url>' }));
    process.exit(1);
  }
  const guardError = rejectPrivateOrInvalid(url);
  if (guardError) {
    console.error(JSON.stringify({ error: guardError }));
    process.exit(1);
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext(LIVENESS_CONTEXT_OPTIONS);
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATE_TIMEOUT_MS });
    await page.waitForTimeout(HYDRATION_WAIT_MS);

    const raw = await page.$$eval('article[id^="article-"]', (articles) =>
      articles.map((a) => ({
        id: a.id.replace('article-', ''),
        href: a.querySelector('a.resultJobItem')?.getAttribute('href') || '',
        title: a.querySelector('.noctitle')?.textContent || '',
        date: a.querySelector('.date')?.textContent || '',
        company: a.querySelector('.business')?.textContent || '',
        location: a.querySelector('.location')?.textContent || '',
        salary: a.querySelector('.salary')?.textContent || '',
      }))
    );

    const jobs = raw.map((r) => ({
      title: r.title.replace(/\s+/g, ' ').trim(),
      url: `https://www.jobbank.gc.ca/jobsearch/jobposting/${r.id}`,
      company: r.company.replace(/\s+/g, ' ').trim(),
      location: r.location.replace(/Location/g, '').replace(/\s+/g, ' ').trim(),
      salary: r.salary.replace(/Salary/g, '').replace(/\s+/g, ' ').trim(),
      postedAt: toIsoDate(r.date),
    })).filter((j) => j.title && j.url);

    console.log(JSON.stringify({ jobs }));
    await browser.close();
  } catch (e) {
    if (browser) await browser.close().catch(() => {});
    console.error(JSON.stringify({ error: e.message, code: 'nav_error' }));
    process.exit(1);
  }
}

main();
