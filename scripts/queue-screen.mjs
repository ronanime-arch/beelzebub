#!/usr/bin/env node
/**
 * queue-screen.mjs — прогоняет ВСЮ текущую очередь `data/pipeline.md` через тот фильтр,
 * который для неё положен, и отдаёт рабочий список вместо простыни на 600 строк.
 *
 * Зачем (2026-08-21): в очереди 589 непроверенных строк, потому что свипы по ATS
 * дописывали туда всё подряд, до скачивания JD и, значит, до предиката из
 * `soft-requirements.mjs`. Разобрать это глазами нельзя. Порядок наполнения чинит
 * `scripts/scan-ats-screened.mjs`; этот скрипт разбирает то, что уже накопилось.
 *
 * Фильтр зависит от источника, потому что источники дают разное:
 *   ATS-борды (Greenhouse/Lever/Ashby/Workday/iCIMS) NOC не публикуют → согласованный
 *     предикат по тексту: `required`/`must have` против сигналов training/asset/preferred.
 *     Читает из `batch/ats-jd-cache/`, сети не трогает.
 *   Job Bank печатает NOC на каждой странице → настоящий гейт по TEER 2-3 через
 *     `scripts/jobbank-prescreen.mjs`. Требует сети, поэтому только по флагу --jobbank.
 *
 * ТОЛЬКО ЧТЕНИЕ И ОТЧЁТ. Ничего не вычёркивает, `data/pipeline.md` не трогает, в
 * `scan-history.tsv` не пишет. Строка уходит из очереди только по слову человека
 * (modes/_custom.md → «Nothing leaves the queue without his word»). `reject` и `fail` —
 * рекомендации фильтров, а не удаление: они остаются в отчёте поимённо.
 *
 * Usage:
 *   node scripts/queue-screen.mjs                      # только ATS, офлайн, быстро
 *   node scripts/queue-screen.mjs --jobbank            # + прескрин Job Bank по сети
 *   node scripts/queue-screen.mjs --jobbank --concurrency 5
 *   node scripts/queue-screen.mjs --out output/x.md
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

import { classify, bucket, BUCKET_NAMES } from './soft-requirements.mjs';
import { cacheFile } from './fetch-ats-jds.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PIPELINE = path.join(ROOT, 'data/pipeline.md');

const argv = process.argv.slice(2);
const WITH_JB = argv.includes('--jobbank');
const ci = argv.indexOf('--concurrency');
const CONCURRENCY = ci >= 0 ? Math.max(1, Number(argv[ci + 1]) || 4) : 4;
const oi = argv.indexOf('--out');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Непроверенные строки очереди, с разбором полей после URL. */
export function pending() {
  const out = [];
  for (const line of fs.readFileSync(PIPELINE, 'utf8').split('\n')) {
    const m = line.match(/^-\s+\[\s\]\s+(\S+)(.*)$/);
    if (!m) continue;
    const parts = m[2].split('|').map((s) => s.trim()).filter(Boolean);
    out.push({
      url: m[1],
      company: parts[0] || '',
      title: parts[1] || '',
      location: parts[2] || '',
      jobbank: /jobbank\.gc\.ca/i.test(m[1]),
    });
  }
  return out;
}

/** Предикат по кэшу JD. Нет текста → `unreadable`, никогда не отказ. */
function screenAts(row) {
  const f = cacheFile(row.url);
  if (!fs.existsSync(f)) return { verdict: 'unreadable', reason: 'нет кэша — прогнать fetch-ats-jds.mjs' };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) {
    return { verdict: 'unreadable', reason: `кэш не читается: ${e.message}` };
  }
  if (!j.ok || !j.text || !j.text.trim()) return { verdict: 'unreadable', reason: j.error || 'пустой текст' };
  return classify(j.text);
}

/** Прескрин Job Bank одним вызовом — он сам читает pending-строки из pipeline.md. */
function screenJobBank() {
  const raw = execFileSync(
    process.execPath,
    [path.join(ROOT, 'scripts/jobbank-prescreen.mjs'), '--json', '--concurrency', String(CONCURRENCY)],
    { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }
  );
  const j = JSON.parse(raw);
  const byUrl = {};
  for (const r of j.results || []) byUrl[r.url] = r;
  return byUrl;
}

function atsLine(r) {
  const s = r.screen;
  const sig = s.signals?.length ? ` → \`${s.signals.join(' · ')}\`` : '';
  return `- **${r.company}** — ${r.title}\n  ${r.location || 'N/A'} · ${BUCKET_NAMES[bucket(r)]}${sig}\n  ${r.url}`;
}

function jbLine(r) {
  const p = r.jb || {};
  const wage = p.wage ? `${p.wage}/${(p.unit || '').toLowerCase()}` : 'ставка не опубликована';
  const flags = p.flags?.length ? `\n  флаги: ${p.flags.join(' · ')}` : '';
  const until = p.until ? ` · до ${p.until}` : '';
  return `- **${r.company}** — ${r.title}\n  NOC ${p.noc || '?'} · TEER ${p.teer ?? '?'} · ${p.city || r.location || 'N/A'} · ${wage}${until}${flags}\n  ${r.url}`;
}

function main() {
  const rows = pending();
  const ats = rows.filter((r) => !r.jobbank);
  const jb = rows.filter((r) => r.jobbank);

  for (const r of ats) r.screen = screenAts(r);

  let jbMap = null;
  if (WITH_JB && jb.length) {
    process.stderr.write(`⚙  прескрин Job Bank: ${jb.length} страниц (concurrency ${CONCURRENCY})...\n`);
    jbMap = screenJobBank();
    for (const r of jb) r.jb = jbMap[r.url] || null;
  }

  const date = today();
  const g = (v) => ats.filter((r) => r.screen.verdict === v);
  const out = [];
  out.push(`# Очередь — разбор фильтрами (${date})`);
  out.push('');
  out.push(`Непроверенных строк в \`data/pipeline.md\`: **${rows.length}** (ATS ${ats.length} · Job Bank ${jb.length}).`);
  out.push('');
  out.push('**Отчёт, а не отбор.** Ни одна строка не вычеркнута. `reject` и `fail` — рекомендации');
  out.push('фильтров, они остаются в очереди и перечислены здесь поимённо.');
  out.push('');
  out.push('| Источник | Фильтр | Вердикт | шт |');
  out.push('|---|---|---|---|');
  for (const v of ['pass', 'unreadable', 'no-signal', 'reject']) {
    out.push(`| ATS | soft-requirements | \`${v}\` | ${g(v).length} |`);
  }
  if (jbMap) {
    const jg = (v) => jb.filter((r) => r.jb?.verdict === v).length;
    for (const v of ['pass', 'check', 'unknown', 'fail']) {
      out.push(`| Job Bank | prescreen (TEER 2-3) | \`${v}\` | ${jg(v)} |`);
    }
    const inBand = jb.filter((r) => r.jb && (r.jb.teer === 2 || r.jb.teer === 3)).length;
    out.push('');
    out.push(`Job Bank в зачётной полосе TEER 2-3: **${inBand}** из ${jb.length}.`);
  } else if (jb.length) {
    out.push('');
    out.push(`> ${jb.length} строк Job Bank не разобраны — прескрину нужна сеть. Запусти с \`--jobbank\`.`);
  }
  out.push('');

  // Рабочий список идёт первым: ради него скрипт и существует.
  const passes = g('pass');
  out.push(`## ATS — рабочий список: \`pass\` (${passes.length})`);
  out.push('');
  out.push('Триггера `required`/`must have` нет, есть сигнал training / asset / preferred.');
  out.push('');
  const byBucket = {};
  for (const r of passes) (byBucket[BUCKET_NAMES[bucket(r)]] ||= []).push(r);
  for (const [b, list] of Object.entries(byBucket).sort((a, c) => c[1].length - a[1].length)) {
    out.push(`### ${b} (${list.length})`);
    out.push('');
    for (const r of list) out.push(atsLine(r));
    out.push('');
  }

  if (jbMap) {
    const inBand = jb.filter((r) => r.jb && (r.jb.teer === 2 || r.jb.teer === 3));
    out.push(`## Job Bank — рабочий список: TEER 2-3 (${inBand.length})`);
    out.push('');
    for (const r of inBand) out.push(jbLine(r));
    out.push('');
  }

  for (const [v, note] of [
    ['unreadable', 'Отказ инструмента, не вердикт по вакансии. Остаются в очереди на общих основаниях.'],
    ['no-signal', 'Ни триггера, ни сигнала. Предикат про них ничего не говорит.'],
    ['reject', 'Триггер пережил вырезание оговорок. Оговорка: `required` ловится и в обычной прозе («reports as required»), а не только как планка к кандидату.'],
  ]) {
    const list = g(v);
    if (!list.length) continue;
    out.push(`## ATS — \`${v}\` (${list.length})`);
    out.push('');
    out.push(note);
    out.push('');
    for (const r of list) out.push(atsLine(r));
    out.push('');
  }

  if (jbMap) {
    const rest = jb.filter((r) => !r.jb || !(r.jb.teer === 2 || r.jb.teer === 3));
    if (rest.length) {
      out.push(`## Job Bank — вне полосы TEER 2-3 (${rest.length})`);
      out.push('');
      for (const r of rest) out.push(jbLine(r));
      out.push('');
    }
  }

  const file = oi >= 0 ? argv[oi + 1] : `output/queue-screened-${date}.md`;
  const abs = path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, out.join('\n'), 'utf-8');
  console.log(`ATS: pass ${g('pass').length} · reject ${g('reject').length} · no-signal ${g('no-signal').length} · unreadable ${g('unreadable').length}`);
  if (jbMap) {
    const inBand = jb.filter((r) => r.jb && (r.jb.teer === 2 || r.jb.teer === 3)).length;
    console.log(`Job Bank: TEER 2-3 ${inBand} из ${jb.length}`);
  }
  console.log(`-> ${path.relative(ROOT, abs)}`);
}

if (isMainModule(import.meta.url)) main();
