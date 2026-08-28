#!/usr/bin/env node
/**
 * tracker-row.mjs — собирает TSV-строку для merge-tracker.mjs из готового отчёта.
 *
 * Зачем: строка трекера — это 9 колонок плюс URL, и почти всё в ней уже лежит в блоке
 * `## Machine Summary` отчёта. Набирать её заново значит платить output-токенами за
 * перенос того, что уже на диске. Скрипт переносит механическое; на русском остаётся
 * дописать только блокер и решающий фактор.
 *
 * Формат заметки — modes/_custom.md → Output Preferences:
 *   NOC/TEER первым · город · адрес · ставка · график · льготы · блокер.
 *   Русский. Адреса, компании и req ID — латиницей, он вставляет их в карту.
 *   Никаких расстояний, времени в пути и слова «близко» (отменено 2026-08-03).
 *
 * Пишет ТОЛЬКО в batch/tracker-additions/. Не трогает data/applications.md — слияние
 * делает merge-tracker.mjs, отдельным шагом, под своим локом.
 *
 * Usage:
 *   node scripts/tracker-row.mjs --report 190
 *   node scripts/tracker-row.mjs --report 190 --status Applied --stdout
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };

const NUM = flag('report');
const STATUS = flag('status') || 'Evaluated';
const TO_STDOUT = args.includes('--stdout');

/** Плоский YAML из Machine Summary. Вложенность (risk_summary) не нужна — пропускаем. */
function parseSummary(md) {
  const m = md.match(/## Machine Summary\s*```yaml\s*([\s\S]*?)```/);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim().replace(/^"(.*)"$/, '$1');
    if (v === '' || v === 'null') v = null;
    out[kv[1]] = v;
  }
  return out;
}

function field(md, label) {
  const m = md.match(new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+)$`, 'm'));
  return m ? m[1].trim() : null;
}

function main() {
  if (!NUM) { console.error('usage: node scripts/tracker-row.mjs --report N [--status S] [--stdout]'); process.exit(1); }

  const dir = path.join(ROOT, 'reports');
  const file = fs.readdirSync(dir).find((f) => new RegExp(`^0*${NUM}-`).test(f));
  if (!file) { console.error(`Отчёта #${NUM} нет в reports/.`); process.exit(1); }

  const md = fs.readFileSync(path.join(dir, file), 'utf8');
  const s = parseSummary(md);
  if (!s) { console.error(`В ${file} нет блока ## Machine Summary.`); process.exit(1); }

  const url = field(md, 'URL') || '';
  const date = s.date || field(md, 'Date') || '';
  const pdf = /\*\*PDF:\*\*\s*✅/.test(md) ? '✅' : '❌';
  const score = s.score && s.score !== '{X.X}' ? `${s.score}/5` : 'N/A';

  // Заметка. Собирается только из фактов отчёта; суждения оставлены плейсхолдерами,
  // потому что они и есть та часть, ради которой отчёт писался.
  const bits = [];
  bits.push(`NOC ${s.noc} · TEER ${s.teer}${s.noc_inferred === 'true' ? ' (inferred)' : ''}`);
  if (s.location) bits.push(s.location);
  if (s.advertised_comp) bits.push(s.advertised_comp);
  if (s.employment_term) bits.push(s.employment_term);
  if (s.advertised_until) bits.push(`до ${s.advertised_until}`);
  if (s.wage_check && /watch|unverified/.test(s.wage_check)) {
    bits.push(`ставка ${s.wage_check.match(/([\d.]+x)/)?.[1] || '?'} медианы — спросить, часовая или годовая`);
  }
  bits.push('{БЛОКЕР И РЕШАЮЩИЙ ФАКТОР — дописать по-русски}');

  const slug = file.replace(/\.md$/, '');
  const row = [
    NUM, date, s.company, s.role, STATUS, score, pdf,
    `[${NUM}](reports/${slug}.md)`, bits.join(' · '), url,
  ].join('\t');

  if (TO_STDOUT) { console.log(row); return; }

  const outDir = path.join(ROOT, 'batch/tracker-additions');
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, `${NUM}-${String(s.company).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}.tsv`);
  if (fs.existsSync(dest)) {
    console.error(`${path.relative(ROOT, dest)} уже существует — не перезаписываю. Удалить или слить вручную.`);
    process.exit(1);
  }
  fs.writeFileSync(dest, `${row}\n`);
  console.log(`✅ ${path.relative(ROOT, dest)}`);
  console.log('   Дописать блокер по-русски, затем: node merge-tracker.mjs');
}

if (isMainModule(import.meta.url)) main();
