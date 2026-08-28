#!/usr/bin/env node
/**
 * queue-brief.mjs — разрез очереди по TEER и архетипам, без ручного грепа.
 *
 * Зачем (ошибка 2026-08-21): 72 новые вакансии были сгруппированы в отчёте по тексту
 * заголовка — «диспетчеры и логистика», «склад и снабжение» — и поданы как кандидаты.
 * После чтения NOC выяснилось, что из 16 «диспетчеров» в зачёт идут 7, из 12 «складских»
 * одна: `clerk` это TEER 4, а `coordinator` — TEER 3, и по заголовку эти две группы
 * неразличимы. Считать глазами по названиям больше нельзя.
 *
 * Таблица соответствий НЕ дублируется здесь: она читается из `modes/_profile.md`
 * (раздел «Title families»), который и есть источник правды. Правится таблица — меняется
 * вывод скрипта, расхождению взяться неоткуда.
 *
 * Каждая строка вывода несёт признак того, ОТКУДА взят TEER:
 *   `таблица`   — точное совпадение с семейством из _profile.md, это факт;
 *   `эвристика` — мнемоника clerk/coordinator/supervisor, это ДОГАДКА, проверять по
 *                 Job Bank перед любым решением;
 *   `нет`       — не классифицировано, молча не отбрасывается.
 *
 * Только чтение. Ничего не пишет без --out, очередь не меняет, ничего не вычёркивает.
 *
 * Usage:
 *   node scripts/queue-brief.mjs
 *   node scripts/queue-brief.mjs --teer 2,3        # только вакансии в зачёт
 *   node scripts/queue-brief.mjs --json
 *   node scripts/queue-brief.mjs --out output/queue-brief.md
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const asJson = args.includes('--json');
const teerFilter = flag('teer') ? new Set(flag('teer').split(',').map((s) => Number(s.trim()))) : null;

/** Таблица семейств из modes/_profile.md. Единственный источник — здесь не копируется. */
function loadFamilies() {
  const p = path.join(ROOT, 'modes/_profile.md');
  const md = fs.readFileSync(p, 'utf8');
  const families = [];
  // Ячейка вида: "purchasing clerk · supply clerk → **14403 · TEER 4**"
  for (const m of md.matchAll(/([^|→\n]+?)→\s*\*\*(\d{5})\s*·\s*TEER\s*(\d)\*\*/g)) {
    const titles = m[1]
      .replace(/\*\*/g, '')
      .split('·')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && s.length > 3);
    for (const t of titles) families.push({ title: t, noc: m[2], teer: Number(m[3]) });
  }
  return families;
}

// Мнемоника из _profile.md. Ровно догадка — помечается как таковая и никогда не
// используется для отказа: неопределённый NOC не повод пропускать вакансию
// (modes/_profile.md → «Uncertain NOC is not a reason to skip»).
const HEURISTIC = [
  [/\bsupervisor\b|\bsupervisory\b/i, null, 2, 'supervisor → обычно TEER 2'],
  [/\bcoordinator\b/i, null, 3, 'coordinator → обычно TEER 3'],
  [/\bclerk\b/i, null, 4, 'clerk → обычно TEER 4'],
  [/\bmanager\b|\bdirector\b|\bhead of\b/i, null, 0, 'manager → часто TEER 0-1, нужен CLB 7'],
  [/\bassociate\b|\bhelper\b|\bworker\b|\bhandler\b|\bpicker\b|\bcashier\b/i, null, 5, 'исполнительский титул → обычно TEER 4-5'],
];

function classify(role, families) {
  const r = String(role || '').toLowerCase();
  // Точное семейство. Самое длинное совпадение выигрывает: «inventory control clerk»
  // должен победить «inventory clerk», иначе NOC берётся от более общего титула.
  const exact = families
    .filter((f) => r.includes(f.title))
    .sort((a, b) => b.title.length - a.title.length)[0];
  if (exact) return { noc: exact.noc, teer: exact.teer, source: 'таблица', why: exact.title };

  for (const [re, noc, teer, why] of HEURISTIC) {
    if (re.test(r)) return { noc, teer, source: 'эвристика', why };
  }
  return { noc: null, teer: null, source: 'нет', why: null };
}

function loadPending() {
  return fs.readFileSync(path.join(ROOT, 'data/pipeline.md'), 'utf8').split('\n')
    .filter((l) => l.startsWith('- [ ] '))
    .map((l) => {
      const p = l.replace(/^- \[ \]\s*/, '').split(' | ').map((s) => s.trim());
      return { url: p[0], company: p[1] || '?', role: p[2] || '?', location: p[3] || '' };
    })
    .filter((r) => /^https?:\/\//.test(r.url));
}

function main() {
  const families = loadFamilies();
  if (!families.length) {
    console.error('В modes/_profile.md не найдена таблица «Title families».');
    console.error('Без неё остаётся только эвристика — это догадка, а не факт. Проверить раздел TEER Gate.');
    process.exit(1);
  }

  const rows = loadPending().map((r) => ({ ...r, ...classify(r.role, families) }));
  const keep = teerFilter ? rows.filter((r) => r.teer !== null && teerFilter.has(r.teer)) : rows;

  const byTeer = new Map();
  for (const r of rows) {
    const k = r.teer === null ? 'не определён' : `TEER ${r.teer}`;
    if (!byTeer.has(k)) byTeer.set(k, { table: 0, heur: 0, none: 0, rows: [] });
    const b = byTeer.get(k);
    // Три исхода, не два: «нет классификации» — это не догадка, а её отсутствие,
    // и смешивать их в одну колонку значит завышать доверие к сводке.
    b[{ 'таблица': 'table', 'эвристика': 'heur' }[r.source] || 'none'] += 1;
    b.rows.push(r);
  }

  if (asJson) { console.log(JSON.stringify({ total: rows.length, families: families.length, rows: keep }, null, 1)); return; }

  const L = [];
  L.push('# Очередь по TEER');
  L.push('');
  L.push(`Всего pending: ${rows.length} · семейств в таблице \`modes/_profile.md\`: ${families.length}`);
  L.push('');
  L.push('| Группа | Всего | из таблицы (факт) | по эвристике (догадка) | не классифицировано |');
  L.push('|---|---|---|---|---|');
  const order = ['TEER 0', 'TEER 2', 'TEER 3', 'TEER 4', 'TEER 5', 'не определён'];
  for (const k of order) {
    const b = byTeer.get(k);
    if (b) L.push(`| ${k} | ${b.rows.length} | ${b.table} | ${b.heur} | ${b.none} |`);
  }
  L.push('');
  L.push('**Эвристика — не основание для решения.** TEER читается с Job Bank полем NOC;');
  L.push('на других бордах — найти тот же титул на Job Bank. Неопределённый NOC не повод');
  L.push('пропускать вакансию, а повод назвать два кандидатных кода и решающую обязанность.');
  L.push('');

  const show = teerFilter ? keep : rows.filter((r) => r.teer === 2 || r.teer === 3);
  L.push(`## ${teerFilter ? `TEER ${[...teerFilter].join(', ')}` : 'В зачёт — TEER 2 и 3'} (${show.length})`);
  L.push('');
  const grouped = new Map();
  for (const r of show) {
    const k = `${r.noc || '?'} · TEER ${r.teer}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(r);
  }
  for (const [k, list] of [...grouped.entries()].sort()) {
    L.push(`### ${k} — ${list.length}`);
    L.push('');
    for (const r of list) {
      L.push(`- ${r.company} | ${r.role} | ${r.location} _(${r.source}${r.why ? `: ${r.why}` : ''})_`);
    }
    L.push('');
  }

  const out = L.join('\n');
  const dest = flag('out');
  if (dest) {
    const abs = path.resolve(ROOT, dest);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, out);
    console.log(`✅ ${dest} · ${rows.length} pending, показано ${show.length}`);
  } else {
    console.log(out);
  }
}

if (isMainModule(import.meta.url)) main();
