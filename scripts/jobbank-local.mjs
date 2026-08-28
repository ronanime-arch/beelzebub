#!/usr/bin/env node
/**
 * jobbank-local.mjs — поиск Job Bank в радиусе от почтового индекса, с проверкой на
 * «уже видел» и раскладкой по NOC/TEER.
 *
 * Зачем (2026-08-21): этот срез руками собирался в шесть шагов — восемь страниц выдачи
 * курлом, вытаскивание карточек регуляркой, прескрин по всем 182 подряд, потом сверка с
 * трекером и очередью по одной. Настроенные в `portals.yml` запросы его не покрывают:
 * там свои ключевые слова и вся Канада, а тут радиус от дома и фильтр `fsrc=16`
 * (только объявления, размещённые на самом Job Bank).
 *
 * Две вещи, которые тот ручной проход показал и ради которых скрипт существует:
 *
 *   1. `locationstring` в URL косметический — фильтрует `pst` (индекс) + `d` (радиус).
 *   2. Из 182 найденных новой была почти каждая, но не все: Mastercom уже показывался
 *      2026-08-05 и был закрыт. Прескрин по уже отработанной вакансии — потраченная
 *      сеть и риск переиграть его же решение, поэтому сверка идёт ДО прескрина.
 *
 * Известное: `fsrc=16` отсекает объявления, ретранслированные с indeed.com. Их не видно
 * вообще — снимается флагом `--all-sources`.
 *
 * ТОЛЬКО ЧТЕНИЕ И ОТЧЁТ. Пишет в `output/`. Не трогает `data/pipeline.md`,
 * `data/scan-history.tsv` и трекер: очередь наполняется отдельным решением человека.
 *
 * Usage:
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --radius 5
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --radius 10 --prescreen
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --radius 5 --no-remote
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --all-sources --any-term
 *   node scripts/jobbank-local.mjs --postal M5V3L9 --prescreen --out output/x.md
 *   node scripts/jobbank-local.mjs --from-url "<url>" --prescreen --soft-all
 *
 * `--from-url` сохраняет параметры дословно и подменяет только `page` — на случай запроса,
 * собранного в браузере фильтрами, которых тут нет.
 *
 * `fskl` — фильтр Work location, `+` перед значением значит «добавить к выдаче», а не
 * «сузить». Замерено 2026-08-23 на 5 км от M5V3L9: без него 148, `fskl=15141` в одиночку 28,
 * `fskl=+15141` ровно 176 = 148 + 28, и 148 — строгое подмножество. `15141` = Remote:
 * поиск по индексу с радиусом удалённые вакансии выкидывает, они ведь не «рядом».
 * Поэтому он добавляется по умолчанию; `--no-remote` его снимает.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import * as yaml from 'js-yaml';

import { classify } from './soft-requirements.mjs';
import { cachedPage } from './jobbank-prescreen.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_PAGES = 40; // страховка: 25 карточек на страницу, 1000 вакансий хватит любому радиусу
const BODY_CACHE = path.join(ROOT, 'batch/jobbank-cache'); // тело вакансии, чтобы не качать дважды

// Вес сигнала — надстройка над `classify()`, а НЕ подмена его вердикта. Сам предикат и
// путь ATS не меняются: там `preferred` печатает человек в тексте вакансии.
//
// На Job Bank его печатает форма. Замерено 2026-08-22 по 36 вакансиям TEER 0/1 с
// вердиктом `pass`: у 28 из них сигнал ровно один и это `preferred`. Поля же
// `on-the-job training` и `mentorship` приходят из блоков «Support for youths /
// newcomers / Indigenous people», которые работодатель отмечает сам.
//
// Отсюда деление: `preferred` — шаблон, всё остальное — осознанно проставлено.
// Слово одно и то же и в шаблоне, и в свободном тексте; различить их разбором нельзя,
// поэтому это огрубление, а не факт по конкретной вакансии.
const TEMPLATE_SIGNALS = new Set(['preferred']);
const strongOf = (soft) => (soft?.signals || []).filter((x) => !TEMPLATE_SIGNALS.has(x));

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const FROM_URL = val('--from-url');
const POSTAL = (val('--postal') || '').replace(/\s+/g, '').toUpperCase();
const RADIUS = val('--radius', '5');
const PRESCREEN = has('--prescreen');
const ALL_SOURCES = has('--all-sources');
const NO_REMOTE = has('--no-remote');
const ANY_TERM = has('--any-term');
const NO_SOFT = has('--no-soft');
// Предикат по умолчанию идёт только по TEER 2-3: гейт уже отсеял остальное, а каждая
// проверка это загрузка страницы. `--soft-all` снимает эту привязку — он существует ради
// случая, когда гейт TEER снят и полоса перестаёт быть тем, что решает.
const SOFT_ALL = has('--soft-all');
const CONCURRENCY = val('--concurrency', '5');

if (!POSTAL && !FROM_URL) {
  console.error('usage: node scripts/jobbank-local.mjs --postal <M5V3L9> [--radius 5] [--prescreen] [--all-sources] [--any-term] [--no-remote] [--out path]');
  console.error('   or: node scripts/jobbank-local.mjs --from-url "<полный URL поиска Job Bank>" [--prescreen]');
  process.exit(1);
}

// `--from-url` сохраняет каждый параметр как есть и подменяет только `page`: запрос,
// собранный в браузере, может нести фильтры, которых в этих флагах нет.
const BASE = FROM_URL ? new URL(FROM_URL) : null;
const label = () => (BASE
  ? `${BASE.searchParams.get('d') || '?'} км от ${(BASE.searchParams.get('pst') || '?').toUpperCase()} (--from-url)`
  : `${RADIUS} км от ${POSTAL}`);
const slug = () => (BASE
  ? `${(BASE.searchParams.get('pst') || 'url').toUpperCase()}-${BASE.searchParams.get('d') || 'x'}km`
  : `${POSTAL}-${RADIUS}km`);

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function searchUrl(page) {
  if (BASE) {
    const u = new URL(BASE);
    u.searchParams.set('page', String(page));
    return u.toString();
  }
  const p = new URLSearchParams({ pst: POSTAL, d: RADIUS, flg: 'E', page: String(page), sort: 'M' });
  if (!ANY_TERM) p.set('fper', 'F');       // full time
  if (!ALL_SOURCES) p.set('fsrc', '16');   // только размещённые на Job Bank
  // Work location = Remote, союзом к радиусу (`+`), а не сужением. Без него выдача теряет
  // все удалённые вакансии: поиск по индексу считает их не «рядом». См. шапку файла.
  if (!NO_REMOTE) p.set('fskl', '+15141');
  return `https://www.jobbank.gc.ca/jobsearch/jobsearch?${p}`;
}

const clean = (s) => (s ? s.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim() : '');

/** Карточки со страницы выдачи. Разбор идёт по `<article `, а не по `</article>`:
 *  карточка длиннее любого разумного окна, и ленивый матч обрезал её на полуслове. */
function parseCards(html) {
  const out = [];
  for (const blk of html.split('<article ').slice(1)) {
    const id = (blk.match(/jobposting\/(\d+)/) || [])[1];
    if (!id) continue;
    out.push({
      id,
      url: `https://www.jobbank.gc.ca/jobsearch/jobposting/${id}`,
      title: clean((blk.match(/<span class="noctitle">([\s\S]*?)<\/span>/) || [])[1]),
      employer: clean((blk.match(/<li class="business">([\s\S]*?)<\/li>/) || [])[1]),
      location: clean((blk.match(/<li class="location">([\s\S]*?)<\/li>/) || [])[1]).replace(/^Location\s*/, ''),
      posted: clean((blk.match(/<li class="date">([\s\S]*?)<\/li>/) || [])[1]),
    });
  }
  return out;
}

async function fetchAllPages() {
  const seen = new Map();
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetch(searchUrl(page), { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`страница ${page}: HTTP ${res.status}`);
    const html = await res.text();
    if (total == null) {
      const m = html.match(/>\s*([\d,]+)\s*<\/span>\s*results/i) || html.match(/([\d,]+)\s+results/i);
      if (m) total = parseInt(m[1].replace(/,/g, ''), 10);
    }
    const cards = parseCards(html);
    const before = seen.size;
    for (const c of cards) if (!seen.has(c.id)) seen.set(c.id, c);
    process.stderr.write(`  страница ${page}: +${seen.size - before} (всего ${seen.size})\r`);
    // Пустая страница или ни одной новой карточки — выдача кончилась.
    if (!cards.length || seen.size === before) break;
    if (total != null && seen.size >= total) break;
  }
  process.stderr.write('\n');
  return { postings: [...seen.values()], reported: total };
}

/** Всё, где вакансия могла уже засветиться. Один проход по диску, дальше — поиск по id. */
function knownIndex() {
  const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  const dir = (p, re) => {
    try {
      return fs.readdirSync(path.join(ROOT, p), { withFileTypes: true })
        .flatMap((e) => (e.isDirectory()
          ? dir(path.join(p, e.name), re)
          : (re.test(e.name) ? [read(path.join(ROOT, p, e.name))] : [])));
    } catch { return []; }
  };
  return {
    // Отработано: по вакансии уже было решение. Прескрин по ней не гоняется.
    hard: {
      'трекер': read(path.join(ROOT, 'data/applications.md')),
      'отчёт': dir('reports', /\.md$/).join('\n'),
      'scan-history': read(path.join(ROOT, 'data/scan-history.tsv')),
    },
    // Попадалось на глаза, решения не было. Прескрин гоняется, ставится пометка.
    // Сюда же собственные отчёты этого скрипта: без разделения ПЕРВЫЙ ЖЕ прогон делает
    // все следующие пустыми — «новых 0», потому что час назад я сам это и написал.
    soft: {
      'очередь': read(path.join(ROOT, 'data/pipeline.md')),
      'прежний отчёт': dir('output', /prescreen|queue-screened|screened-out|jobbank-local/i).join('\n'),
    },
  };
}

/** NOC архетипов — из config/profile.yml, единственного источника. Здесь не копируются. */
function archetypeNocs() {
  try {
    const cfg = yaml.load(fs.readFileSync(path.join(ROOT, 'config/profile.yml'), 'utf8'));
    const arch = cfg?.target_roles?.archetypes || [];
    const set = new Set();
    for (const a of arch) for (const n of a.noc || []) set.add(String(n));
    return set;
  } catch {
    return new Set();
  }
}

/** Текст вакансии для предиката. Кэш на диске: страница Job Bank неизменна, а прогон
 *  скрипта повторяется. Пустой текст -> `unreadable`, никогда не отказ. */
async function bodyText(p) {
  fs.mkdirSync(BODY_CACHE, { recursive: true });
  const f = path.join(BODY_CACHE, `${p.id}.txt`);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  // Прескрин только что качал эту же страницу ради NOC. Берём её из его кэша, вместо
  // второй загрузки того же URL в том же прогоне.
  const html = cachedPage(p.url) ?? await (async () => {
    const res = await fetch(p.url, { headers: { 'User-Agent': UA } });
    return res.ok ? res.text() : null;
  })();
  if (html === null) return '';
  const t = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
  const i = t.indexOf('Job details');
  const body = (i >= 0 ? t.slice(i) : t).slice(0, 20000);
  fs.writeFileSync(f, body, 'utf-8');
  return body;
}

/** Тот же предикат, что и для ATS (`soft-requirements.mjs`), поверх текста Job Bank.
 *  Оговорка, которую надо держать в голове при чтении вывода: списки Tasks и
 *  Personal suitability на Job Bank — выпадающие шаблонные строки, не авторский текст
 *  работодателя. Триггер `required` там ловится и на прозу. */
async function softScreen(list) {
  let n = 0;
  for (const p of list) {
    const text = await bodyText(p);
    p.soft = text.trim() ? classify(text) : { verdict: 'unreadable', reason: 'страница не прочиталась' };
    p.strong = strongOf(p.soft);
    if (++n % 25 === 0 || n === list.length) process.stderr.write(`  предикат ${n}/${list.length}\r`);
  }
  process.stderr.write('\n');
}

function prescreen(urls) {
  if (!urls.length) return {};
  const args = [path.join(ROOT, 'scripts/jobbank-prescreen.mjs')];
  for (const u of urls) args.push('--url', u);
  args.push('--json', '--concurrency', String(CONCURRENCY));
  const raw = execFileSync(process.execPath, args, { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
  const byUrl = {};
  for (const r of JSON.parse(raw).results || []) byUrl[r.url] = r;
  return byUrl;
}

function line(p) {
  const s = p.screen;
  const head = `- **${p.employer || '?'}** — ${p.title || '?'}`;
  const seen = p.seenIn?.length ? ` _(показывалось: ${p.seenIn.join(', ')})_` : '';
  if (!s) return `${head}${seen}\n  ${p.location} · опубликовано ${p.posted}\n  ${p.url}`;
  const wage = s.wage ? `${s.wage}/${(s.unit || '').toLowerCase()}` : 'ставка не опубликована';
  const flags = s.flags?.length ? `\n  флаги: ${s.flags.join(' · ')}` : '';
  const until = s.until ? ` · до ${s.until}` : '';
  const src = s.source && s.source !== 'Job Bank' ? ` · источник ${s.source}` : '';
  let soft = '';
  if (p.soft) {
    const sig = p.soft.signals?.length ? ` (${p.soft.signals.join(', ')})` : '';
    const weight = p.soft.verdict !== 'pass' ? ''
      : p.strong?.length ? ' **весомый**'
      : ' _шаблон_';
    soft = ` · предикат: \`${p.soft.verdict}\`${weight}${sig}`;
  }
  return `${head}${seen}\n  NOC ${s.noc || '?'} · TEER ${s.teer ?? '?'} · ${s.city || p.location} · ${wage} · ${s.employment || '—'}${until}${src} · прескрин: \`${s.verdict}\`${soft}${flags}\n  ${p.url}`;
}

async function main() {
  console.error(`⚙  Job Bank: ${label()}${BASE ? '' : (ALL_SOURCES ? '' : ' · только размещённые на Job Bank')}${BASE ? '' : (ANY_TERM ? '' : ' · full time')}`);
  const { postings, reported } = await fetchAllPages();
  console.error(`📥 собрано ${postings.length}${reported != null ? ` (страница заявляет ${reported})` : ''}`);

  const idx = knownIndex();
  const hit = (blobs, id) => Object.entries(blobs).filter(([, b]) => b.includes(id)).map(([k]) => k);
  for (const p of postings) {
    p.doneIn = hit(idx.hard, p.id);
    p.seenIn = hit(idx.soft, p.id);
  }
  const fresh = postings.filter((p) => !p.doneIn.length);
  const known = postings.filter((p) => p.doneIn.length);
  const shown = fresh.filter((p) => p.seenIn.length);
  console.error(`   к разбору: ${fresh.length} (из них уже показывались: ${shown.length}) · отработано: ${known.length}`);

  if (PRESCREEN && fresh.length) {
    console.error(`⚙  прескрин по новым (${fresh.length}, concurrency ${CONCURRENCY})...`);
    const byUrl = prescreen(fresh.map((p) => p.url));
    for (const p of fresh) p.screen = byUrl[p.url] || null;

    // Композиция фильтров: сначала жёсткий гейт по TEER (NOC напечатан на странице),
    // потом предикат по тексту. Гонять предикат по TEER 4/5 нет смысла — они уже вне
    // зачёта, а каждая проверка это загрузка страницы.
    if (!NO_SOFT) {
      const band = SOFT_ALL
        ? fresh
        : fresh.filter((p) => p.screen && (p.screen.teer === 2 || p.screen.teer === 3));
      if (band.length) {
        console.error(`⚙  предикат soft-requirements по ${SOFT_ALL ? 'всем' : 'TEER 2-3'} (${band.length})...`);
        await softScreen(band);
      }
    }
  }

  const ARCH = archetypeNocs();
  const date = today();
  const L = [];
  L.push(`# Job Bank — ${label()} (${date})`);
  L.push('');
  L.push(BASE
    ? `Запрос: \`${BASE.search.replace(/&?page=\d+/, '')}\` — параметры сохранены дословно.`
    : `Фильтры: English${ANY_TERM ? '' : ' · Full time'}${ALL_SOURCES ? '' : ' · Posted on Job Bank'}${NO_REMOTE ? '' : ' · плюс удалённые (fskl=+15141)'} · сортировка Best match.`);
  L.push(`Собрано **${postings.length}**${reported != null ? ` (выдача заявляет ${reported})` : ''} · к разбору **${fresh.length}** · уже отработано ${known.length}.`);
  const jbOnly = BASE ? BASE.searchParams.get('fsrc') === '16' : !ALL_SOURCES;
  if (jbOnly) L.push('');
  if (jbOnly) L.push('> `fsrc=16` отсекает объявления, ретранслированные с indeed.com — их в этой выдаче нет вовсе.');
  L.push('');
  L.push('**Отчёт, а не отбор.** Ничего не добавлено в очередь и ничего не вычеркнуто.');
  L.push('');

  if (PRESCREEN) {
    const byTeer = {};
    for (const p of fresh) { const k = p.screen?.teer ?? '?'; byTeer[k] = (byTeer[k] || 0) + 1; }
    L.push('| TEER | шт | в зачёт для PR |');
    L.push('|---|---|---|');
    for (const k of ['0', '1', '2', '3', '4', '5', '?']) {
      if (!byTeer[k]) continue;
      const ok = k === '2' || k === '3' ? 'да' : (k === '0' || k === '1') ? 'нет — нужен CLB 7' : k === '?' ? '—' : 'нет';
      L.push(`| ${k} | ${byTeer[k]} | ${ok} |`);
    }
    L.push('');

    const inBand = fresh.filter((p) => p.screen && (p.screen.teer === 2 || p.screen.teer === 3));
    if (!NO_SOFT && fresh.some((p) => p.soft)) {
      const pool = SOFT_ALL ? fresh : inBand;
      const c = (v) => pool.filter((p) => p.soft?.verdict === v).length;
      L.push(`Поверх ${SOFT_ALL ? 'всей выдачи' : 'TEER 2-3'} прогнан предикат \`soft-requirements.mjs\` — тот же, что для ATS:`);
      L.push(`\`pass\` ${c('pass')} · \`reject\` ${c('reject')} · \`no-signal\` ${c('no-signal')} · \`unreadable\` ${c('unreadable')}.`);
      L.push('');
      const passes = pool.filter((x) => x.soft?.verdict === 'pass');
      const strong = passes.filter((x) => x.strong?.length);
      L.push(`Из \`pass\` **${strong.length}** несут весомый сигнал, ${passes.length - strong.length} — только шаблонный \`preferred\`.`);
      const tally = {};
      for (const x of strong) for (const g of x.strong) tally[g] = (tally[g] || 0) + 1;
      if (Object.keys(tally).length) {
        L.push(`Весомые: ${Object.entries(tally).sort((m, n) => n[1] - m[1]).map(([k, v]) => `\`${k}\` ×${v}`).join(' · ')}.`);
      }
      L.push('');
      L.push('> Списки Tasks и Personal suitability на Job Bank — выпадающие шаблонные строки, не');
      L.push('> авторский текст работодателя. Триггер `required` ловится там и на обычную прозу,');
      L.push('> поэтому `reject` здесь слабее, чем на ATS-бордах. Замерено 2026-08-22: `no-signal`');
      L.push('> на Job Bank вышло 0 из 70, тогда как на ATS — 40 из 432. Шаблон почти всегда');
      L.push('> подставляет слово из набора сигналов, так что `pass` тут говорит меньше.');
      L.push('>');
      L.push('> Поэтому строки помечены **весомый** или _шаблон_: `preferred` приходит из формы,');
      L.push('> `on-the-job training` и `mentorship` — из блоков поддержки, которые работодатель');
      L.push('> отмечает сам. Слово одно и то же в обоих случаях, разбором их не различить, —');
      L.push('> это огрубление, а не факт по конкретной вакансии. Вердикт `classify()` не меняется.');
      L.push('');
    }
    const arch = inBand.filter((p) => ARCH.has(p.screen.noc));
    const rest = inBand.filter((p) => !ARCH.has(p.screen.noc));

    L.push(`## Архетипы — NOC из \`config/profile.yml\` (${arch.length})`);
    L.push('');
    const groups = {};
    for (const p of arch) (groups[p.screen.noc] ||= []).push(p);
    for (const [noc, list] of Object.entries(groups).sort()) {
      L.push(`### NOC ${noc} (${list.length})`, '');
      for (const p of list.sort((m, n) => (n.strong?.length ? 1 : 0) - (m.strong?.length ? 1 : 0))) L.push(line(p));
      L.push('');
    }
    if (!arch.length) L.push('_Ни одной._', '');

    L.push(`## Остальное в TEER 2-3 (${rest.length})`);
    L.push('');
    L.push('В зачёт для Express Entry идут, но под эти коды профиль не строился.');
    L.push('');
    for (const p of rest.sort((a, b) => (a.screen.noc || '').localeCompare(b.screen.noc || ''))) L.push(line(p));
    L.push('');

    const out = fresh.filter((p) => !p.screen || !(p.screen.teer === 2 || p.screen.teer === 3));
    L.push(`## Вне полосы TEER 2-3 (${out.length})`);
    L.push('');
    L.push('TEER 0/1 отпадают по языку (CEC требует CLB 7), TEER 4/5 не идут в зачёт вовсе.');
    L.push('');
    for (const p of out.sort((a, b) => ((a.screen?.teer ?? 9) - (b.screen?.teer ?? 9)))) L.push(line(p));
    L.push('');
  } else {
    L.push(`## Новые (${fresh.length})`);
    L.push('');
    L.push('NOC и TEER не читались — запусти с `--prescreen`.');
    L.push('');
    for (const p of fresh) L.push(line(p));
    L.push('');
  }

  L.push(`## Уже отработано (${known.length})`);
  L.push('');
  L.push('Есть в трекере, в отчётах или в `scan-history.tsv` — решение по ним уже было.');
  L.push('Прескрин не гонялся. **Это не отказ**: проверить, чем именно закончилось, прежде');
  L.push('чем работать с вакансией снова.');
  L.push('');
  for (const p of known) L.push(`${line(p)}\n  найдено в: ${p.doneIn.join(', ')}`);
  L.push('');

  const file = val('--out', `output/jobbank-local-${slug()}-${date}.md`);
  const abs = path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, L.join('\n'), 'utf-8');
  console.log(`собрано ${postings.length} · к разбору ${fresh.length} · уже отработано ${known.length}`);
  console.log(`-> ${path.relative(ROOT, abs)}`);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error(`❌ ${e.message}`); process.exit(1); });
}
