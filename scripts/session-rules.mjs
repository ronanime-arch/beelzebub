#!/usr/bin/env node
// Печатает разделы modes/_custom.md, которые нужны в КАЖДОЙ сессии, а не только
// внутри моды. SKILL.md грузит _custom.md целиком, но только при запуске моды —
// в сессии без моды (правка статуса, вопрос, разовая работа с файлами) правила
// не читались вообще. Этот скрипт висит хуком на SessionStart.
//
// Источник один — modes/_custom.md. Здесь ничего не дублируется, печатается срез.
// Менять состав — правкой SECTIONS ниже.
//
// Разделы подобраны по весу: эти четыре ~10.8 КБ из 33.5 КБ файла. Остальное
// (отбор вакансий, проверка ставки, бюджет агентов, EI, Indeed, Queue Order)
// срабатывает только внутри моды, где _custom.md и так загружен.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECTIONS = [
  'House Rules',
  'Message Discipline',
  'Output Preferences',
  'Off-Limits',
];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = join(root, 'modes', '_custom.md');

let text;
try {
  text = readFileSync(file, 'utf8');
} catch {
  process.exit(0); // файла нет — хук молчит
}

const wanted = (heading) => SECTIONS.some((s) => heading.includes(s));

const out = [];
let keep = false;
for (const line of text.split(/\r?\n/)) {
  if (line.startsWith('## ')) keep = wanted(line.slice(3));
  if (keep) out.push(line);
}

if (!out.length) process.exit(0);

const body = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
process.stdout.write(
  `Правила из modes/_custom.md, действующие в любой сессии (полный файл — ${file}):\n\n${body}\n`
);
