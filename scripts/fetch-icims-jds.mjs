#!/usr/bin/env node
// Second pass for the iCIMS postings that fetch-ats-jds.mjs could not read.
// iCIMS answers a plain GET with HTTP 405 on every tenant, and its JD body sits
// inside an iframe, so browser-extract.mjs recovers only the title. This drives
// Playwright and reads text out of EVERY frame on the page, iframes included.
//
//   node scripts/fetch-icims-jds.mjs [--limit N] [--force]
//
// Rewrites the same batch/ats-jd-cache/ entries in place, so the classifier
// picks them up with no extra wiring. A posting that still yields no text keeps
// ok:false with the reason -- a tooling failure, never a dead posting.

import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isMainModule } from '../lib/is-main-module.mjs';
import { chromium } from 'playwright';

// This file is a CLI only -- it launches a browser at load. Refuse to run as a
// side effect of an import so a test suite can never start Chromium by accident.
if (!isMainModule(import.meta.url)) {
  throw new Error('fetch-icims-jds.mjs is a CLI; run it with node, do not import it');
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE_DIR = join(ROOT, 'batch/ats-jd-cache');

const args = process.argv.slice(2);
const LIMIT = args.includes('--limit') ? parseInt(args[args.indexOf('--limit') + 1], 10) : Infinity;
const FORCE = args.includes('--force');

const targets = readdirSync(CACHE_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ file: join(CACHE_DIR, f), entry: JSON.parse(readFileSync(join(CACHE_DIR, f), 'utf8')) }))
  .filter(({ entry }) => /icims\.com/i.test(entry.url) && (FORCE || !entry.ok))
  .slice(0, LIMIT);

console.log(`${targets.length} iCIMS postings to retry through Playwright`);

const browser = await chromium.launch();
const context = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  locale: 'en-CA',
});

let ok = 0;
let fail = 0;

for (const [i, { file, entry }] of targets.entries()) {
  const page = await context.newPage();
  let text = '';
  let title = entry.title ?? '';
  let error = null;
  try {
    await page.goto(entry.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // The body arrives in a child frame; give it a moment, then take the longest
    // text on the page across all frames rather than guessing which frame it is.
    await page.waitForTimeout(3500);
    title = (await page.title()) || title;
    const chunks = [];
    for (const frame of page.frames()) {
      try {
        chunks.push(await frame.evaluate(() => document.body?.innerText ?? ''));
      } catch {
        /* a frame can navigate away mid-read; the others still count */
      }
    }
    text = chunks.sort((a, b) => b.length - a.length)[0]?.trim() ?? '';
    if (text.length < 400) {
      error = `no frame carried a JD body (longest ${text.length} chars)`;
      text = '';
    }
  } catch (err) {
    error = String(err.message ?? err).split('\n')[0];
  }
  await page.close();

  const next = { ...entry, title, text, ok: Boolean(text), fetched: new Date().toISOString(), provider: 'icims-playwright' };
  if (error) next.error = error; else delete next.error;
  writeFileSync(file, JSON.stringify(next, null, 2));

  if (next.ok) ok++; else fail++;
  console.log(`[${i + 1}/${targets.length}] ${next.ok ? 'ok  ' : 'fail'} ${entry.company} — ${entry.role || entry.url}${error ? ` (${error})` : ''}`);
}

await browser.close();
console.log(`\ndone: ${ok} recovered, ${fail} still unreadable`);
