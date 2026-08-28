#!/usr/bin/env node
/**
 * ei-check.mjs — локальная справка по правилам EI, с цитатами первоисточника.
 *
 * Зачем: `MEMORY.md` держит правило «никогда не излагать правила EI по памяти» —
 * цена ошибки здесь деньги и статус claim'а. Проверять же онлайн не получается:
 * canada.ca отдаёт 403 на автоматический запрос, а web.archive.org недоступен
 * из этого окружения. Поэтому правила один раз вытащены ДОСЛОВНО с
 * laws-lois.justice.gc.ca (первоисточник, а не пересказ справочной страницы) и
 * лежат в `scripts/data/ei-rules.json`. Тот же приём, что у wage-check.mjs:
 * кэш официальной таблицы вместо веб-запроса на каждый вопрос.
 *
 * Дисциплина вывода — три правила, они и есть смысл инструмента:
 *   1. Каждый ответ печатается вместе с дословной цитатой, номером статьи,
 *      ссылкой и датой снятия. Без цитаты строка в базу не попадает.
 *   2. Инструмент СООБЩАЕТ правило. Он никогда не считает пособие, не решает,
 *      что декларировать, и не даёт заключений по конкретному claim'у.
 *   3. Чего нет в базе — то честно «не покрыто, спрашивать на линии».
 *      Правдоподобная догадка здесь хуже молчания.
 *
 * Отдельная категория `claim_specific` — вопросы, которые из опубликованных
 * правил НЕ ВЫВОДЯТСЯ в принципе (почему сместился цикл, дата следующего
 * отчёта, суммы из ROE). Она существует, чтобы инструмент не пытался ответить
 * на них правилом: это единственный отказ, который делает справочник вредным.
 *
 * Использование:
 *   node scripts/ei-check.mjs период            # поиск по теме
 *   node scripts/ei-check.mjs "job search log"
 *   node scripts/ei-check.mjs --list            # все правила
 *   node scripts/ei-check.mjs --list --json
 *
 * Коды выхода: 0 — найдено; 2 — совпадений нет (это «у меня нет правила»,
 * никогда не «правила не существует»); 1 — ошибка чтения базы.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const DATA = path.join(import.meta.dirname, 'data', 'ei-rules.json');
const STALE_MONTHS = 12;

function load() {
  if (!existsSync(DATA)) {
    console.error(`❌ Нет базы правил: ${DATA}`);
    process.exit(1);
  }
  try {
    return JSON.parse(readFileSync(DATA, 'utf-8'));
  } catch (err) {
    console.error(`❌ Битый JSON в ${DATA}: ${err.message}`);
    process.exit(1);
  }
}

/** Месяцев прошло с даты снятия. Возвращает null, если дата не разобралась. */
function monthsSince(asOf) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf ?? '')) return null;
  const then = new Date(`${asOf}T00:00:00Z`);
  if (isNaN(then)) return null;
  return (Date.now() - then.getTime()) / (1000 * 60 * 60 * 24 * 30.44);
}

function staleWarning(asOf) {
  const m = monthsSince(asOf);
  if (m === null) return `⚠️  Дата снятия не разобрана (${asOf}) — считать базу непроверенной.`;
  if (m > STALE_MONTHS) {
    return `⚠️  База снята ${asOf}, прошло ~${Math.round(m)} мес. Правила могли поменяться — перепроверить на laws-lois.justice.gc.ca.`;
  }
  return null;
}

/** Совпадение по topics, id и тексту вопроса. Регистр и падежи не различаем грубо: подстрока. */
function search(rules, query) {
  const q = query.toLowerCase().trim();
  return rules.filter((r) =>
    r.id.toLowerCase().includes(q) ||
    (r.topics ?? []).some((t) => t.toLowerCase().includes(q) || q.includes(t.toLowerCase())) ||
    (r.question ?? '').toLowerCase().includes(q)
  );
}

function printRule(r) {
  const flag = r.verified ? '' : '  ⛔ НЕ ПОДТВЕРЖДЕНО ПЕРВОИСТОЧНИКОМ';
  console.log(`\n── ${r.question}${flag}`);
  console.log(`\n${r.answer}`);
  if (r.verbatim) console.log(`\n  Дословно: «${r.verbatim}»`);
  console.log(`\n  Источник: ${r.cite}${r.url ? `\n  ${r.url}` : ''}\n  Снято: ${r.as_of}`);
}

function printTail(db) {
  console.log('\n── Из правил не выводится (только линия / экран / ROE):');
  for (const c of db.claim_specific) console.log(`  · ${c}`);
  console.log('\n── Не покрыто этой базой:');
  for (const c of db.not_covered) console.log(`  · ${c}`);
}

const argv = process.argv.slice(2);
const json = argv.includes('--json');
const wantList = argv.includes('--list');
const query = argv.filter((a) => !a.startsWith('--')).join(' ');

const db = load();
const warn = staleWarning(db.as_of);

if (json) {
  const matched = wantList || !query ? db.rules : search(db.rules, query);
  console.log(JSON.stringify({
    as_of: db.as_of,
    stale: warn !== null,
    query: query || null,
    matched,
    claim_specific: db.claim_specific,
    not_covered: db.not_covered,
  }, null, 2));
  process.exit(matched.length ? 0 : 2);
}

if (warn) console.log(warn);

if (wantList || !query) {
  console.log(`\nEI — локальный справочник, ${db.rules.length} правил, снято ${db.as_of}`);
  console.log(`${db.scope}\n`);
  for (const r of db.rules) {
    const flag = r.verified ? '' : ' ⛔';
    console.log(`  ${r.id.padEnd(32)} ${r.cite}${flag}`);
  }
  printTail(db);
  console.log('\nПодробно: node scripts/ei-check.mjs <тема>');
  process.exit(0);
}

const hits = search(db.rules, query);

if (!hits.length) {
  console.log(`\n❌ По запросу «${query}» правила в базе нет.`);
  console.log('   Это значит «у меня нет цитаты», а не «правила не существует».');
  printTail(db);
  console.log('\nВсе правила: node scripts/ei-check.mjs --list');
  process.exit(2);
}

for (const r of hits) printRule(r);
console.log(`\n${'─'.repeat(60)}`);
console.log('Это справка по опубликованным правилам, не расчёт и не решение по твоему claim\'у.');
process.exit(0);
