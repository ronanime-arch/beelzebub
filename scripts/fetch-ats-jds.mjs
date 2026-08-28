#!/usr/bin/env node
// Downloads full JD text for every non-Job-Bank pending URL in data/pipeline.md
// into batch/ats-jd-cache/. Provider-aware, zero tokens, no browser.
//
//   node scripts/fetch-ats-jds.mjs [--concurrency 4] [--limit N] [--force]
//
// Resumable: a URL whose cache file already exists is skipped unless --force.
// A failed fetch is cached too (with `ok:false` and the reason) so a rerun does
// not hammer a dead host -- delete the file or pass --force to retry it.
//
// Cache entry: { url, provider, company, role, location, title, text, ok, error, fetched }
// `company`/`role`/`location` come from the pipeline line, `title` from the API.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { createHash } from 'crypto';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PIPELINE = join(ROOT, 'data/pipeline.md');
const CACHE_DIR = join(ROOT, 'batch/ats-jd-cache');

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : args[i + 1];
};
const CONCURRENCY = parseInt(flag('concurrency', '4'), 10);
const LIMIT = flag('limit') ? parseInt(flag('limit'), 10) : Infinity;
const FORCE = args.includes('--force');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// --- pipeline parsing -------------------------------------------------------

export function parsePending() {
  const out = [];
  for (const line of readFileSync(PIPELINE, 'utf8').split('\n')) {
    const m = line.match(/^-\s+\[\s\]\s+(\S+)(.*)$/);
    if (!m) continue;
    const url = m[1];
    if (/jobbank\.gc\.ca/i.test(url)) continue; // Job Bank has its own tooling
    const parts = m[2].split('|').map((s) => s.trim()).filter(Boolean);
    out.push({ url, company: parts[0] || '', role: parts[1] || '', location: parts[2] || '' });
  }
  return out;
}

// --- html -> text -----------------------------------------------------------

const ENTITIES = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'",
  '&nbsp;': ' ', '&rsquo;': "'", '&lsquo;': "'", '&rdquo;': '"', '&ldquo;': '"',
  '&ndash;': '-', '&mdash;': '--', '&hellip;': '...', '&#43;': '+', '&bull;': '- ',
};

export function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&[a-z]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? e);
}

export function stripHtml(html) {
  if (!html) return '';
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|ul|ol|h[1-6]|tr|section)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// --- fetch helpers ----------------------------------------------------------

async function get(url, { json = false, headers = {} } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: json ? 'application/json' : 'text/html,*/*', ...headers },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return json ? res.json() : res.text();
}

// JSON-LD JobPosting is the one structured field iCIMS and most bespoke career
// sites both publish -- the same source the icims.mjs location patch reads.
export function jsonLdJobPosting(html) {
  const blocks = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const [, raw] of blocks) {
    let parsed;
    try { parsed = JSON.parse(raw.trim()); } catch { continue; }
    for (const node of Array.isArray(parsed) ? parsed : [parsed]) {
      const type = node?.['@type'];
      const types = Array.isArray(type) ? type : [type];
      if (types.includes('JobPosting')) return node;
    }
  }
  return null;
}

// --- providers --------------------------------------------------------------

export const providers = [
  {
    name: 'workday',
    match: (u) => /\.myworkdayjobs\.com\//i.test(u),
    async fetch(url) {
      const m = url.match(/^https:\/\/([\w-]+)\.(wd[\w-]*)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/]+)(\/job\/.+)$/);
      if (!m) throw new Error('unparsed workday url');
      const [, tenant, instance, site, path] = m;
      const data = await get(`https://${tenant}.${instance}.myworkdayjobs.com/wday/cxs/${tenant}/${site}${path}`, { json: true });
      const info = data?.jobPostingInfo ?? {};
      return {
        title: info.title ?? '',
        location: info.location ?? '',
        text: stripHtml(info.jobDescription ?? ''),
      };
    },
  },
  {
    name: 'greenhouse',
    match: (u) => /(job-boards|boards)\.greenhouse\.io\//i.test(u),
    async fetch(url) {
      const m = url.match(/greenhouse\.io\/([\w.-]+)\/jobs\/(\d+)/i);
      if (!m) throw new Error('unparsed greenhouse url');
      const data = await get(`https://boards-api.greenhouse.io/v1/boards/${m[1]}/jobs/${m[2]}?content=true`, { json: true });
      return {
        title: data?.title ?? '',
        location: data?.location?.name ?? '',
        text: stripHtml(decodeEntities(data?.content ?? '')),
      };
    },
  },
  {
    name: 'lever',
    match: (u) => /jobs\.lever\.co\//i.test(u),
    async fetch(url) {
      const m = url.match(/jobs\.lever\.co\/([\w.-]+)\/([\w-]+)/i);
      if (!m) throw new Error('unparsed lever url');
      const d = await get(`https://api.lever.co/v0/postings/${m[1]}/${m[2]}`, { json: true });
      const lists = (d?.lists ?? []).map((l) => `${l.text}\n${stripHtml(l.content)}`).join('\n\n');
      return {
        title: d?.text ?? '',
        location: d?.categories?.location ?? '',
        text: [d?.descriptionPlain ?? stripHtml(d?.description), lists, stripHtml(d?.additionalPlain ?? d?.additional ?? '')]
          .filter(Boolean).join('\n\n').trim(),
      };
    },
  },
  {
    name: 'ashby',
    match: (u) => /jobs\.ashbyhq\.com\//i.test(u),
    async fetch(url) {
      const m = url.match(/jobs\.ashbyhq\.com\/([\w.-]+)\/([\w-]+)/i);
      if (!m) throw new Error('unparsed ashby url');
      // The public job-board API returns the whole board; cheaper than one call
      // per posting, and 5 of these share 2 orgs.
      const board = await get(`https://api.ashbyhq.com/posting-api/job-board/${m[1]}?includeCompensation=true`, { json: true });
      const job = (board?.jobs ?? []).find((j) => j.id === m[2] || String(j.jobUrl ?? '').includes(m[2]));
      if (!job) throw new Error('posting not on board (likely closed)');
      return {
        title: job.title ?? '',
        location: job.location ?? '',
        text: job.descriptionPlain ?? stripHtml(job.descriptionHtml ?? ''),
      };
    },
  },
  {
    name: 'smartrecruiters',
    match: (u) => /jobs\.smartrecruiters\.com\//i.test(u),
    async fetch(url) {
      const m = url.match(/jobs\.smartrecruiters\.com\/([\w-]+)\/(\d+)/i);
      if (!m) throw new Error('unparsed smartrecruiters url');
      const d = await get(`https://api.smartrecruiters.com/v1/companies/${m[1]}/postings/${m[2]}`, { json: true });
      const secs = d?.jobAd?.sections ?? {};
      const text = ['companyDescription', 'jobDescription', 'qualifications', 'additionalInformation']
        .map((k) => secs[k]?.text).filter(Boolean).map(stripHtml).join('\n\n');
      return {
        title: d?.name ?? '',
        location: [d?.location?.city, d?.location?.region].filter(Boolean).join(', '),
        text,
      };
    },
  },
  {
    // iCIMS and every bespoke career page: JSON-LD first, whole page as fallback.
    name: 'html',
    match: () => true,
    async fetch(url) {
      const html = await get(url);
      const ld = jsonLdJobPosting(html);
      if (ld?.description) {
        const loc = ld.jobLocation?.address ?? ld.jobLocation?.[0]?.address ?? {};
        return {
          title: ld.title ?? '',
          location: [loc.addressLocality, loc.addressRegion, loc.addressCountry].filter(Boolean).join(', '),
          text: stripHtml(ld.description),
        };
      }
      const body = html.match(/<body[\s\S]*<\/body>/i)?.[0] ?? html;
      const text = stripHtml(body);
      if (text.length < 400) throw new Error(`no JSON-LD and body too thin (${text.length} chars)`);
      return { title: stripHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''), location: '', text };
    },
  },
];

// --- run --------------------------------------------------------------------

export const cacheFile = (url) => join(CACHE_DIR, `${createHash('sha1').update(url).digest('hex').slice(0, 12)}.json`);

// Exported so a caller that already has the postings in memory (the screened
// scan wrapper) can fetch them without them being in data/pipeline.md first.
export async function one(job) {
  const file = cacheFile(job.url);
  if (!FORCE && existsSync(file)) return 'cached';
  const provider = providers.find((p) => p.match(job.url));
  let entry;
  try {
    const got = await provider.fetch(job.url);
    entry = { ...job, provider: provider.name, ...got, ok: Boolean(got.text?.trim()), fetched: new Date().toISOString() };
    if (!entry.ok) entry.error = 'empty description';
  } catch (err) {
    entry = { ...job, provider: provider.name, title: '', text: '', ok: false, error: String(err.message ?? err), fetched: new Date().toISOString() };
  }
  writeFileSync(file, JSON.stringify(entry, null, 2));
  return entry.ok ? 'ok' : 'fail';
}

// --- CLI ---------------------------------------------------------------------
// Guarded: importing this file for its parsers must not start downloading.
if (isMainModule(import.meta.url)) {

const jobs = parsePending().slice(0, LIMIT);
mkdirSync(CACHE_DIR, { recursive: true });
console.log(`${jobs.length} non-Job-Bank pending URLs -> ${CACHE_DIR} (concurrency ${CONCURRENCY})`);

const tally = { ok: 0, fail: 0, cached: 0 };
let cursor = 0;
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const n = cursor;
      const result = await one(job);
      tally[result]++;
      if (n % 20 === 0 || result === 'fail') {
        console.log(`[${n}/${jobs.length}] ${result.padEnd(6)} ${job.company} — ${job.role || job.url}`);
      }
    }
  })
);

console.log(`\ndone: ${tally.ok} fetched, ${tally.cached} already cached, ${tally.fail} failed`);

}
