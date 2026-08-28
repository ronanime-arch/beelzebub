#!/usr/bin/env node
/**
 * queue-geo.mjs — географический срез очереди data/pipeline.md, без ручного грепа.
 *
 * Зачем это существует (обе ошибки допущены 2026-08-21 при ручной фильтрации):
 *
 *   1. ЛОЖНОЕ ПОПАДАНИЕ. Список городов в grep содержал `Maple` (ради Maple, ON) и
 *      затянул `Maple Ridge (BC)` — другой конец страны. Здесь города матчатся по
 *      границам слова целиком, а провинция проверяется отдельно.
 *   2. ПРОПУСК. Cardinal Health (Vaughan и Mississauga) не попал в срез, потому что в
 *      строке очереди у него локация `2 Locations`. Такие строки раскрываются из кэша
 *      JD — иначе теряются именно ближние вакансии.
 *   3. ЛОЖНАЯ ПРОВИНЦИЯ. Строка Uline с локацией `Ontario` оказалась Ontario, КАЛИФОРНИЯ.
 *      Название провинции в поле локации не доказывает страну — проверяется маркер US.
 *
 * Только чтение. Пишет при --out в output/. Ничего не удаляет, очередь не меняет,
 * ничего не вычёркивает: срез выбирает, чем заняться, и никогда не отвергает остальное
 * (modes/_custom.md → «Nothing leaves the queue without his word»).
 *
 * Usage:
 *   node scripts/queue-geo.mjs --region gta
 *   node scripts/queue-geo.mjs --region golden-horseshoe --out output/queue-gta.md
 *   node scripts/queue-geo.mjs --region gta --json
 *   node scripts/queue-geo.mjs --city Mississauga --city Brampton
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const flags = (n) => args.reduce((a, v, i) => (v === `--${n}` && args[i + 1] ? [...a, args[i + 1]] : a), []);
const asJson = args.includes('--json');

const REGIONS = {
  gta: ['Toronto', 'North York', 'Scarborough', 'Etobicoke', 'East York', 'York',
    'Mississauga', 'Brampton', 'Caledon', 'Vaughan', 'Woodbridge', 'Concord', 'Maple',
    'Markham', 'Richmond Hill', 'Thornhill', 'Aurora', 'Newmarket', 'King City',
    'Pickering', 'Ajax', 'Whitby', 'Oshawa', 'Bolton', 'Malton', 'Rexdale', 'Agincourt',
    'Meadowvale', 'Streetsville', 'Port Credit'],
  'golden-horseshoe': ['Oakville', 'Burlington', 'Milton', 'Halton Hills', 'Georgetown',
    'Hamilton', 'Stoney Creek', 'Dundas', 'Ancaster', 'Grimsby', 'St. Catharines',
    'Niagara Falls', 'Welland', 'Brantford', 'Cambridge', 'Kitchener', 'Waterloo', 'Guelph',
    'Barrie', 'Bradford', 'Innisfil'],
};

// Города, чьё имя совпадает с городом в другой провинции или стране. Матч засчитывается
// только вместе с онтарийским маркером — иначе Maple Ridge (BC) и Ontario, CA проходят.
const AMBIGUOUS = new Set(['Maple', 'York', 'Waterloo', 'Cambridge', 'London', 'Windsor', 'Ontario']);
const US_MARKER = /\b(CA|USA|United States|[A-Z]{2}\s*\d{5}|California|Texas|Illinois|Ohio|Michigan|New York)\b/;
const ON_MARKER = /\b(ON|Ont\.?|Ontario)\b/;

function cacheFile(url) {
  return path.join(ROOT, 'batch/ats-jd-cache', `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)}.json`);
}

/** Локация нечитаема из строки очереди и должна раскрываться из кэша JD. */
function isOpaque(loc) {
  return !loc || /^\d+\s+Locations?$/i.test(loc) || /Mobile Location/i.test(loc)
    || /^(Remote|Canada|Various|Multiple)$/i.test(loc.trim());
}

function citiesIn(text, wanted) {
  const found = [];
  for (const c of wanted) {
    // Границы слова целиком: `Maple` не должен совпадать внутри `Maple Ridge`.
    const re = new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b(?!\\s+(Ridge|Bay|Falls\\s+City))`, 'i');
    if (re.test(text)) found.push(c);
  }
  return found;
}

function parsePipeline() {
  const p = path.join(ROOT, 'data/pipeline.md');
  return fs.readFileSync(p, 'utf8').split('\n')
    .filter((l) => l.startsWith('- [ ] '))
    .map((l) => {
      const parts = l.replace(/^- \[ \]\s*/, '').split(' | ').map((s) => s.trim());
      return { url: parts[0], company: parts[1] || '?', role: parts[2] || '?', location: parts[3] || '', raw: l };
    })
    .filter((r) => /^https?:\/\//.test(r.url));
}

function main() {
  const region = flag('region');
  const explicit = flags('city');
  const wanted = explicit.length ? explicit : (REGIONS[region] || []);
  if (!wanted.length) {
    console.error(`usage: node scripts/queue-geo.mjs --region <${Object.keys(REGIONS).join('|')}> | --city <Name> [--city ...]`);
    console.error('       --json · --out <path>');
    process.exit(1);
  }

  const rows = parsePipeline();
  const hits = [];
  const opaqueUnresolved = [];

  for (const r of rows) {
    let text = r.location;
    let via = 'строка очереди';

    if (isOpaque(r.location)) {
      const f = cacheFile(r.url);
      if (fs.existsSync(f)) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          if (j.ok && j.text) { text = `${j.location || ''} ${j.text}`; via = 'раскрыто из кэша JD'; }
          else { opaqueUnresolved.push({ ...r, why: j.error || 'кэш без текста' }); continue; }
        } catch { opaqueUnresolved.push({ ...r, why: 'кэш не читается' }); continue; }
      } else {
        opaqueUnresolved.push({ ...r, why: 'нет кэша — прогнать fetch-ats-jds.mjs' });
        continue;
      }
    }

    const found = citiesIn(text, wanted);
    if (!found.length) continue;

    // Провинция. Онтарийский маркер обязателен, если город неоднозначен или в тексте
    // есть американский признак.
    const us = US_MARKER.test(text);
    const on = ON_MARKER.test(text);
    const ambiguousOnly = found.every((c) => AMBIGUOUS.has(c));
    if (us && !on) continue;
    if (ambiguousOnly && !on) continue;

    hits.push({ ...r, cities: found, via, note: us && on ? 'в тексте есть и US-маркер — проверить' : null });
  }

  if (asJson) {
    console.log(JSON.stringify({ region: region || 'custom', wanted, hits, opaqueUnresolved }, null, 1));
    return;
  }

  const L = [];
  L.push(`# Очередь — географический срез${region ? `: ${region}` : ''}`);
  L.push('');
  L.push(`Всего pending: ${rows.length} · в срезе: ${hits.length} · нераскрытых локаций: ${opaqueUnresolved.length}`);
  L.push('');
  L.push('Срез выбирает, чем заняться. Он **ничего не отвергает** — всё остальное остаётся в очереди.');
  L.push('');
  for (const h of hits) {
    L.push(`- **${h.company}** | ${h.role} | ${h.cities.join(', ')}${h.via === 'строка очереди' ? '' : ` _(${h.via})_`}${h.note ? ` ⚠️ ${h.note}` : ''}`);
    L.push(`  ${h.url}`);
  }
  if (opaqueUnresolved.length) {
    L.push('');
    L.push('## Локация нечитаема — НЕ значит «не подходит»');
    L.push('');
    L.push('Отказ инструмента, а не вердикт по вакансии. Строки остаются в очереди.');
    L.push('');
    for (const o of opaqueUnresolved) L.push(`- ${o.company} | ${o.role} | \`${o.location || '—'}\` — ${o.why}`);
  }
  const out = L.join('\n');

  const dest = flag('out');
  if (dest) {
    fs.mkdirSync(path.dirname(path.resolve(ROOT, dest)), { recursive: true });
    fs.writeFileSync(path.resolve(ROOT, dest), out);
    console.log(`✅ ${dest} · в срезе ${hits.length}, нераскрытых ${opaqueUnresolved.length}`);
  } else {
    console.log(out);
  }
}

if (isMainModule(import.meta.url)) main();
