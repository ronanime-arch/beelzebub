#!/usr/bin/env node
/**
 * scan-ats-screened.mjs — свип по ATS, у которого согласованный фильтр стоит ДО очереди.
 *
 * Зачем (дыра найдена 2026-08-21): `scan-ats-full.mjs` дописывает совпадения в
 * `data/pipeline.md` внутри самого свипа, до того как скачан хоть один JD. Предикат из
 * `soft-requirements.mjs` работает по тексту вакансии, а текст появляется только на шаге
 * `fetch-ats-jds.mjs`, который идёт ПОСЛЕ. Между ними нет места, куда фильтр встал бы:
 * порядок шагов такой, что очередь наполняется раньше, чем есть по чему фильтровать.
 * Замер того дня: свип дал 227 вакансий, предикат оставлял 71. Остальные 156 осели в
 * очереди как шум.
 *
 * Обёртка меняет порядок: свип гоняется в --dry-run (в очередь не пишет), JD качаются
 * сразу, предикат отрабатывает, и только отобранное попадает в `data/pipeline.md`.
 *
 * Что попадает в очередь:
 *   pass       — триггера нет, есть сигнал training/asset/preferred
 *
 * Что НЕ попадает, но и не теряется:
 *   reject     — `required` / `must have` пережил вырезание оговорок
 *   no-signal  — триггера нет, но и сигнала нет
 *   unreadable — JD не скачался. По-прежнему НЕ вердикт по вакансии, но с 2026-08-22 и не
 *                повод занимать место в очереди (его решение): проверить такую вакансию
 *                нечем ни гейтом, ни предикатом, а разбирать глазами и так есть что.
 *                Причина ошибки бывает на нашей стороне: iCIMS-страница mci2 открывается
 *                и читается человеком, но JSON-LD на ней описывает компанию, а не
 *                вакансию, поэтому парсер уходит в unreadable.
 *   Обе группы пишутся в output/ats-screened-out-{дата}.md со ссылкой и сработавшим
 *   триггером. Любую можно вернуть в очередь вручную — решение его, не скрипта.
 *
 * `data/scan-history.tsv` получает ТОЛЬКО то, что ушло в очередь. Отсев туда не пишется
 * намеренно: запись в историю дедуп-блокирует URL от всех будущих сканов навсегда — та же
 * ловушка, из-за которой запрещён `scan.mjs --verify` (modes/_custom.md). Цена решения:
 * следующий свип найдёт отсев заново. Она мала — JD кэшируется по хэшу URL, поэтому
 * повторная проверка идёт из `batch/ats-jd-cache/` без сети.
 *
 * Usage:
 *   node scripts/scan-ats-screened.mjs --since 7
 *   node scripts/scan-ats-screened.mjs --since 7 --ats greenhouse,lever
 *   node scripts/scan-ats-screened.mjs --since 3 --dry-run   # ничего не пишет, только отчёт
 *
 * Любые флаги, кроме --dry-run и --concurrency, уходят в scan-ats-full.mjs как есть.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { localToday } from '../lib/local-today.mjs';

import { appendToPipeline, appendToScanHistory } from '../scan.mjs';
import { classify } from './soft-requirements.mjs';
import { one, cacheFile } from './fetch-ats-jds.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE_DIR = path.join(ROOT, 'batch/ats-jd-cache');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const ci = argv.indexOf('--concurrency');
const CONCURRENCY = ci >= 0 ? Math.max(1, Number(argv[ci + 1]) || 4) : 4;

// Всё, кроме наших собственных флагов, — сквозняком в scan-ats-full.mjs.
const passthrough = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--dry-run') continue;
  if (argv[i] === '--concurrency') { i++; continue; }
  passthrough.push(argv[i]);
}


/** Гоняет свип в --dry-run --json и возвращает разобранный payload. */
function runSweep() {
  return new Promise((resolve, reject) => {
    const args = ['scan-ats-full.mjs', '--dry-run', '--json', ...passthrough];
    console.error(`⚙  свип: node ${args.join(' ')}`);
    const p = spawn(process.execPath, args, { cwd: ROOT });
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    // В --json режиме stdout несёт ТОЛЬКО payload, весь прогресс идёт в stderr.
    p.stderr.on('data', (c) => process.stderr.write(c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`scan-ats-full.mjs вышел с кодом ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error(`не разобрался JSON свипа: ${e.message}`));
      }
    });
  });
}

/** Качает JD для списка вакансий в общий кэш. Возвращает счётчики. */
async function fetchAll(offers) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const jobs = offers.map((o) => ({
    url: o.url,
    company: o.company || '',
    role: o.title || '',
    location: o.location || '',
  }));
  const tally = { ok: 0, fail: 0, cached: 0 };
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const job = jobs[cursor++];
        const n = cursor;
        let r;
        try {
          r = await one(job);
        } catch {
          r = 'fail';
        }
        tally[r] = (tally[r] || 0) + 1;
        if (n % 25 === 0 || n === jobs.length) {
          process.stderr.write(`  JD ${n}/${jobs.length}\r`);
        }
      }
    })
  );
  return tally;
}

/** Читает кэш и прогоняет предикат. Возвращает вакансию с полем screen. */
function screen(offer) {
  const f = cacheFile(offer.url);
  if (!fs.existsSync(f)) return { ...offer, screen: { verdict: 'unreadable', reason: 'нет файла кэша' } };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return { ...offer, screen: { verdict: 'unreadable', reason: `кэш не читается: ${e.message}` } };
  }
  if (!j.ok || !j.text || !j.text.trim()) {
    return { ...offer, screen: { verdict: 'unreadable', reason: j.error || 'пустой текст' } };
  }
  return { ...offer, screen: classify(j.text) };
}

function writeScreenedOut(rows, date) {
  const out = [
    `# ATS — отсев предиката (${date})`,
    '',
    'Не попало в `data/pipeline.md`. **Это не отказ по вакансии**, а результат текстового',
    'предиката из `scripts/soft-requirements.mjs`: совпадение слов, без оценки и без TEER.',
    'Любую строку отсюда можно вернуть в очередь вручную — решение за человеком.',
    '',
    'Известное ограничение: `required` срабатывает и на обычную прозу («reports as required»,',
    '«required requisitions»), а не только на планку к кандидату. Часть отсева — слово в другом смысле.',
    '',
  ];
  const groups = { reject: [], 'no-signal': [] };
  for (const r of rows) (groups[r.screen.verdict] ||= []).push(r);
  for (const [verdict, list] of Object.entries(groups)) {
    if (!list.length) continue;
    out.push(`## ${verdict.toUpperCase()} (${list.length})`, '');
    for (const r of list) {
      out.push(`### ${r.company} — ${r.title}`);
      out.push('');
      out.push(`- Локация: ${r.location || 'N/A'} · источник: ${r.source}`);
      out.push(`- URL: ${r.url}`);
      if (r.screen.signals?.length) out.push(`- Сигналы: ${r.screen.signals.join(' · ')}`);
      for (const t of (r.screen.triggers || []).slice(0, 3)) {
        out.push(`- Триггер \`${t.label}\`: …${t.quote}…`);
      }
      out.push('');
    }
  }
  const file = path.join(ROOT, 'output', `ats-screened-out-${date}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, out.join('\n'), 'utf-8');
  return file;
}

async function main() {
  const date = localToday();
  const sweep = await runSweep();
  const offers = sweep.offers || [];
  console.error(`\n📥 свип вернул ${offers.length} совпадений (компаний просмотрено: ${sweep.companiesScanned})`);
  if (!offers.length) {
    console.log('Ничего нового — очередь не тронута.');
    return;
  }

  console.error(`⬇  качаю JD (concurrency ${CONCURRENCY})...`);
  const tally = await fetchAll(offers);
  console.error(`\n   ${tally.ok || 0} скачано, ${tally.cached || 0} уже в кэше, ${tally.fail || 0} не отдались`);

  const screened = offers.map(screen);
  const keep = screened.filter((r) => r.screen.verdict === 'pass');
  const out = screened.filter((r) => r.screen.verdict !== 'pass');
  const count = (v) => screened.filter((r) => r.screen.verdict === v).length;

  console.error('');
  console.error(`  pass:       ${count('pass')}`);
  console.error(`  unreadable: ${count('unreadable')}  (в сайдкар — проверить нечем)`);
  console.error(`  reject:     ${count('reject')}`);
  console.error(`  no-signal:  ${count('no-signal')}`);

  if (DRY) {
    console.log(`\n--dry-run: в очередь ушло бы ${keep.length}, в отсев ${out.length}. Ничего не записано.`);
    return;
  }

  if (keep.length) {
    // Поля screen наружу не отдаём: appendToPipeline пишет строку очереди в формате
    // scan.mjs, и лишний ключ в ней делать нечего.
    const plain = keep.map(({ screen: _drop, ...o }) => o);
    await appendToPipeline(plain);
    await appendToScanHistory(plain, date);
  }
  const file = out.length ? writeScreenedOut(out, date) : null;

  console.log(`\n✅ в data/pipeline.md добавлено: ${keep.length} из ${offers.length}`);
  if (file) console.log(`📄 отсев (${out.length}) сохранён: ${path.relative(ROOT, file)}`);
  console.log('   Отсев в scan-history.tsv НЕ записан — он остаётся находимым будущими сканами.');
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  });
}
