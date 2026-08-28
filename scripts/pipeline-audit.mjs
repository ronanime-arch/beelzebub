#!/usr/bin/env node
/**
 * pipeline-audit.mjs — находит в data/pipeline.md строки, которые давно должны быть
 * закрыты: заявка уже подана или отчёт уже написан, а строка всё ещё `- [ ]`.
 *
 * Зачем (дыра найдена 2026-08-21): Cigna IT Service Desk Analyst висела в очереди как
 * непроверенная, хотя заявка была подана 2026-08-14 и отчёт 185 существовал. Причина
 * системная: `set-status.mjs` обновляет трекер и НЕ трогает `data/pipeline.md` — связи
 * между двумя файлами нет. Такая строка всплывает в следующем триаже как новая вакансия
 * и тянет за собой вторую оценку той же работы.
 *
 * ТОЛЬКО ОТЧЁТ. Ничего не пишет, ничего не вычёркивает, очередь не трогает — печатает,
 * что проверить, и оставляет решение человеку. Строка уходит из очереди только по его
 * слову (modes/_custom.md → «Nothing leaves the queue without his word»).
 *
 * Совпадение по компании и роли — нечёткое, поэтому каждая находка это ВОПРОС, а не
 * вывод: у одного работодателя бывают две разные вакансии с похожими названиями
 * (AGENTS.md → req/posting ID разводит их). Проверять глазами перед закрытием.
 *
 * Usage:
 *   node scripts/pipeline-audit.mjs
 *   node scripts/pipeline-audit.mjs --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';
import { parseTrackerRow, resolveColumns } from '../tracker-parse.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const asJson = process.argv.includes('--json');

// Статусы, при которых работа по вакансии уже началась или завершилась. Строка очереди
// при любом из них — рудимент. `Evaluated` сюда НЕ входит: отчёт написан, но решение
// подавать ещё не принято, и строка законно ждёт своей очереди.
const CLOSED_STATES = new Set(['Applied', 'Responded', 'Interview', 'Offer', 'Hired', 'Rejected', 'Discarded', 'SKIP']);

const normCompany = (s) => String(s || '').toLowerCase()
  .replace(/\b(inc|ltd|llc|llp|corp|corporation|company|co|group|canada|gmbh|limited)\b/g, '')
  .replace(/[^a-z0-9]/g, '');

const normRole = (s) => String(s || '').toLowerCase()
  .replace(/\((?:[^)]*)\)/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

/** Совпадение ролей: одна содержит другую, либо делят 2+ значимых слова. */
function roleMatch(a, b) {
  const x = normRole(a); const y = normRole(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const stop = new Set(['and', 'the', 'of', 'for', 'to', 'a', 'i', 'ii', 'senior', 'junior']);
  const wa = new Set(x.split(' ').filter((w) => w.length > 2 && !stop.has(w)));
  const wb = x === y ? wa : new Set(y.split(' ').filter((w) => w.length > 2 && !stop.has(w)));
  const shared = [...wa].filter((w) => wb.has(w));
  return shared.length >= 2;
}

function loadTracker() {
  const p = path.join(ROOT, 'data/applications.md');
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  const colmap = resolveColumns(lines);
  const rows = [];
  for (const line of lines) {
    const r = parseTrackerRow(line, colmap);
    if (r && r.company) rows.push(r);
  }
  return rows;
}

function loadPending() {
  const p = path.join(ROOT, 'data/pipeline.md');
  return fs.readFileSync(p, 'utf8').split('\n')
    .map((l, i) => ({ l, i: i + 1 }))
    .filter((x) => x.l.startsWith('- [ ] '))
    .map(({ l, i }) => {
      const parts = l.replace(/^- \[ \]\s*/, '').split(' | ').map((s) => s.trim());
      return { line: i, url: parts[0], company: parts[1] || '', role: parts[2] || '', raw: l };
    })
    .filter((r) => /^https?:\/\//.test(r.url));
}

function reportsIndex() {
  const dir = path.join(ROOT, 'reports');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => {
    const head = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 1200);
    const url = (head.match(/^\*\*URL:\*\*\s*(\S+)/m) || [])[1] || null;
    return { file: f, url };
  });
}

/**
 * Страница Job Bank печатает ДВА числа, и подписано как идентификатор — неправильное.
 * В блоке «Source» стоит `<span>#3646872</span>`, семь цифр, без класса и без атрибута;
 * это внутренний номер объявления Job Bank, и по нему `/jobsearch/jobposting/3646872`
 * даёт 302 на `jobpostingexpired`. Рабочий номер — восьмизначный, из URL (`50073213`),
 * он на странице встречается девять раз и НИГДЕ не подписан.
 *
 * Так семизначные попали в заметки строк 203, 204 (2026-08-21) и 206-208 (2026-08-23):
 * AGENTS.md просит положить в заметку «req/posting ID», агент смотрит на страницу и
 * берёт то, что выглядит подписанным. `REQ_NUMBER_RE` в `merge-tracker.mjs` принимает
 * оба формата, так что дальше по конвейеру ошибка не всплывает.
 *
 * Проверка: `Job id` из семи цифр — это не номер объявления Job Bank. Если страница
 * лежит в `batch/jobbank-pages/`, имя файла даёт правильный номер, и он печатается рядом.
 */
function jobIdFindings(tracker) {
  const pagesDir = path.join(ROOT, 'batch/jobbank-pages');
  const pages = fs.existsSync(pagesDir) ? fs.readdirSync(pagesDir).filter((f) => f.endsWith('.html')) : [];
  const out = [];

  for (const t of tracker) {
    const m = String(t.notes || '').match(/\bjob id (\d{7})\b/i);
    if (!m) continue;
    const wrong = m[1];
    let correct = null;

    // Отчёт строки несёт `**URL:**` — самый дешёвый источник правильного номера.
    const rep = String(t.report || '').match(/reports\/([^\)\s]+\.md)/);
    if (rep) {
      const p = path.join(ROOT, 'reports', path.basename(rep[1]));
      if (fs.existsSync(p)) correct = (fs.readFileSync(p, 'utf8').match(/jobposting\/(\d+)/) || [])[1] || null;
    }

    // Иначе — страница в кэше: в ней лежит семизначный, имя файла даёт восьмизначный.
    if (!correct) {
      for (const f of pages) {
        if (fs.readFileSync(path.join(pagesDir, f), 'utf8').includes(`#${wrong}`)) { correct = f.replace(/\.html$/, ''); break; }
      }
    }
    out.push({ num: t.num, company: t.company, wrong, correct });
  }
  return out;
}

function main() {
  const tracker = loadTracker();
  const pending = loadPending();
  const reports = reportsIndex();
  const jobIds = jobIdFindings(tracker);

  const findings = [];

  for (const row of pending) {
    // 1. Отчёт с тем же URL — самый надёжный признак, точное совпадение строки.
    const byUrl = reports.find((r) => r.url && r.url === row.url);

    // 2. Строка трекера по компании+роли в «закрытом» статусе.
    const nc = normCompany(row.company);
    const hit = nc && tracker.find((t) => normCompany(t.company) === nc
      && roleMatch(t.role, row.role) && CLOSED_STATES.has(t.status));

    if (!byUrl && !hit) continue;

    findings.push({
      line: row.line,
      company: row.company,
      role: row.role,
      url: row.url,
      report: byUrl ? byUrl.file : null,
      tracker: hit ? { num: hit.num, status: hit.status, role: hit.role } : null,
      confidence: byUrl ? 'точное — URL отчёта совпадает' : 'нечёткое — по названию компании и роли',
    });
  }

  if (asJson) { console.log(JSON.stringify({ pending: pending.length, findings, jobIds }, null, 1)); return; }

  if (jobIds.length) {
    console.log(`Битый Job id в трекере (${jobIds.length}) — семь цифр это номер из блока «Source»,`);
    console.log('он не открывается; рабочий номер восьмизначный, из URL объявления.\n');
    for (const j of jobIds) {
      console.log(`  #${j.num} ${j.company}: Job id ${j.wrong}` + (j.correct ? ` → ${j.correct}` : '  (страницы нет в batch/jobbank-pages/, номер не восстановить)'));
    }
    console.log('');
  }

  console.log(`Очередь: ${pending.length} pending · требуют проверки: ${findings.length}\n`);
  if (!findings.length) { console.log('Рудиментов не найдено.'); return; }

  console.log('Строки очереди, по которым работа уже шла. Это ВОПРОС, не вывод —');
  console.log('у одного работодателя бывают две разные вакансии с похожими названиями.\n');

  for (const f of findings) {
    console.log(`pipeline.md:${f.line}  ${f.company} | ${f.role}`);
    if (f.report) console.log(`   отчёт:  ${f.report}  (URL совпадает точно)`);
    if (f.tracker) console.log(`   трекер: #${f.tracker.num} «${f.tracker.role}» — ${f.tracker.status}`);
    console.log(`   ${f.confidence}`);
    console.log(`   ${f.url}`);
    console.log('');
  }
  console.log('Если строка действительно отработана — пометить её вручную:');
  console.log('  - [x] ... | evaluated: {отчёт}   либо   | applied {дата} — evaluated: {отчёт}');
  console.log('Скрипт ничего не меняет сам.');
}

if (isMainModule(import.meta.url)) main();
