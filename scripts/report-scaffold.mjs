#!/usr/bin/env node
/**
 * report-scaffold.mjs — собирает заготовку оценочного отчёта, чтобы дословный текст
 * вакансии не проходил через модель на выход.
 *
 * Зачем это существует (замерено 2026-08-21): отчёты 189 и 190 весят 22 и 23 KB, и это
 * output-токены — самая дорогая позиция. Значительная часть объёма это не суждение, а
 * перенос текста, который УЖЕ лежит на диске: левая колонка таблицы «требование JD →
 * строка CV» дословна из вакансии, правая дословна из cv.md, половина полей Machine
 * Summary уже есть в выводе jobbank-prescreen.mjs. У модели нет операции «сослаться на
 * прочитанное» — всё, что попадает в файл, генерируется заново, символ за символом.
 * Значит цитата из JD оплачивается дважды: на входе и на выходе.
 *
 * Скрипт делает механическую половину бесплатно. Модель потом дописывает только суждения
 * (Strong/Partial/Gap), прозу блоков C-G и оценку.
 *
 * ЭТО ЗАГОТОВКА, НЕ ОТЧЁТ. Пишет только в output/. Никогда не трогает reports/,
 * data/applications.md, data/pipeline.md. Совпадения слов — не оценка соответствия:
 * скрипт не знает, что «covered manager duties» это НЕ supervisory experience
 * (modes/_profile.md → Your Honesty Rules). Каждую строку проверяет человек или модель.
 *
 * Usage:
 *   node scripts/report-scaffold.mjs --report 191 --url https://...
 *   node scripts/report-scaffold.mjs --report 191 --url https://... --out output/x.md
 *   node scripts/report-scaffold.mjs --url https://...            # без --report, в stdout
 *
 * Источники JD, в порядке проверки:
 *   1. batch/ats-jd-cache/{sha1(url)[0:12]}.json  — кэш fetch-ats-jds.mjs
 *   2. jobbank.gc.ca                              — прямой fetch, структурированные блоки
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : args[i + 1];
};

const URL_ARG = flag('url');
const REPORT_NUM = flag('report');
const OUT_ARG = flag('out');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };

// ── Общее ────────────────────────────────────────────────────────────

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'are', 'was', 'were',
  'will', 'would', 'can', 'able', 'ability', 'you', 'your', 'our', 'their', 'they', 'them',
  'all', 'any', 'other', 'such', 'been', 'into', 'when', 'where', 'which', 'while', 'work',
  'working', 'role', 'position', 'job', 'team', 'company', 'must', 'should', 'may', 'per',
  'including', 'include', 'includes', 'well', 'also', 'each', 'both', 'more', 'most', 'than',
  'within', 'across', 'using', 'used', 'use', 'new', 'other', 'etc', 'via', 'not', 'but',
]);

/**
 * Грубый стем: counts≈counting≈counted, organize≈organized≈organizing.
 * Хвостовое `e` снимается ОБЯЗАТЕЛЬНО и последним: без этого `organize` (из вакансии)
 * и `organized` (из cv.md) расходятся — первый проход даёт `organiz` только для второго,
 * и сильное совпадение теряется. Именно на этом первая версия не нашла ни одной строки.
 */
function stem(w) {
  return w.replace(/(ing|ed|es|s)$/, '').replace(/e$/, '');
}

function tokens(text) {
  return [...new Set(
    String(text)
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !STOP.has(w))
      .map(stem),
  )];
}

/** Пересечение по стемам, нормированное на длину требования. */
function overlap(reqTokens, cvTokens) {
  if (!reqTokens.length) return { score: 0, hits: [] };
  const set = new Set(cvTokens);
  const hits = reqTokens.filter((t) => set.has(t));
  return { score: hits.length / reqTokens.length, hits };
}

// ── Загрузка JD ──────────────────────────────────────────────────────

function cacheFile(url) {
  return path.join(ROOT, 'batch/ats-jd-cache', `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)}.json`);
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Job Bank отдаёт постинг серверным HTML со структурированными блоками. NOC лежит
 * отдельным полем — его никогда не выводим из заголовка (modes/_profile.md → TEER Gate).
 */
async function loadJobBank(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`Job Bank HTTP ${res.status}`);
  const html = await res.text();
  const lines = stripHtml(html);

  const pick = (label, span = 1) => {
    const i = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase());
    return i === -1 ? null : lines.slice(i + 1, i + 1 + span).join(' | ');
  };
  const between = (from, to) => {
    const a = lines.findIndex((l) => new RegExp(`^${from}$`, 'i').test(l));
    if (a === -1) return [];
    const b = lines.findIndex((l, i) => i > a && new RegExp(`^${to}$`, 'i').test(l));
    return lines.slice(a + 1, b === -1 ? a + 40 : b);
  };

  const noc = (html.match(/aa_jobbank_job_noccode[^>]*>\s*(\d{5})/i) || [])[1]
    || (html.match(/NOC\s*<\/?[^>]*>?\s*(\d{5})/i) || [])[1] || null;

  return {
    source: 'jobbank',
    url,
    noc,
    teer: noc ? Number(noc[1]) : null,
    education: pick('Education', 4),
    experience: pick('Experience'),
    languages: pick('Languages'),
    employment: (html.match(/(Permanent|Term or contract|Casual|Seasonal)\s+employment[^<]{0,30}/i) || [])[0] || null,
    until: (html.match(/property="validThrough"[^>]*>([\d-]+)/) || [])[1] || null,
    wage: (html.match(/property="minValue"[^>]*>([^<]+)/) || [])[1] || null,
    median: (html.match(/([\d.]+)\s*\$\/hour/) || [])[1] || null,
    supervision: (() => {
      const i = lines.findIndex((l) => /^Supervision$/i.test(l));
      return i === -1 ? null : lines[i + 1];
    })(),
    benefits: between('Benefits', 'Who can apply for this job\\?').join(' · ') || null,
    // Два диапазона, потому что у постинга либо есть блок Supervision, либо нет, и
    // тогда Tasks упирается в Experience and specialization. Диапазоны перекрываются —
    // отсюда обязательный dedup, иначе половина строк таблицы задваивается.
    requirements: [...new Set([
      ...between('Tasks', 'Supervision'),
      ...between('Tasks', 'Experience and specialization'),
    ])].filter((l) => l.length > 12 && !/^(Responsibilities|Tasks)$/i.test(l)),
    fullText: lines.join('\n'),
  };
}

function loadAtsCache(url) {
  const f = cacheFile(url);
  if (!fs.existsSync(f)) return null;
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!j.ok || !j.text) return { source: 'ats-cache', url, error: j.error || 'кэш без текста', requirements: [], fullText: '' };
  const text = String(j.text);

  // Буллеты и строки-требования. ATS отдают их без разметки, поэтому режем по
  // маркерам " - " и по предложениям, затем оставляем те, что похожи на требование.
  const chunks = text
    .split(/\s+-\s+|\n+|(?<=\.)\s+(?=[A-Z])/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 20 && s.length < 320);

  const REQ = /\b(experience|years|knowledge|proficien|familiar|ability|skills?|required|must|degree|diploma|certification|responsible|manage|coordinate|maintain|support|prepare|ensure|perform|assist|monitor|schedule|process)\b/i;

  // Шум ATS: юридические оговорки, брендовые абзацы и заголовки полей содержат те же
  // слова, что и требования, и без этого фильтра занимают половину таблицы. Отсекается
  // по формулировкам, которые в реальном требовании не встречаются.
  const NOISE = new RegExp([
    'please note', 'posting range', 'equal opportunit', 'accommodation', 'we are committed',
    'about (us|the company|our)', 'diversity', 'inclusion', 'background check will',
    'department name\\s*:', 'job description\\s*:', 'qualified applicants', 'without regard to',
    'anticipated (posting|application)', 'benefits? program', 'total compensation',
    'we offer', 'join (us|our)', 'our (mission|vision|values|culture)', 'is an? (equal|employer)',
    'apply (now|today)', 'click here', 'cookie', 'privacy polic',
  ].join('|'), 'i');

  return {
    source: 'ats-cache',
    url,
    company: j.company || null,
    role: j.role || j.title || null,
    location: j.location || null,
    fetched: j.fetched || null,
    liveness: j.liveness || null,
    requirements: [...new Set(chunks.filter((c) => REQ.test(c) && !NOISE.test(c)))].slice(0, 40),
    fullText: text,
  };
}

// ── cv.md ────────────────────────────────────────────────────────────

function loadCv() {
  const raw = fs.readFileSync(path.join(ROOT, 'cv.md'), 'utf8');
  const out = [];
  let section = '(top)';
  for (const line of raw.split('\n')) {
    const h = line.match(/^#{2,3}\s+(.*)$/);
    if (h) { section = h[1].replace(/\*/g, '').trim(); continue; }
    const b = line.match(/^\s*-\s+(.*)$/);
    if (b && b[1].length > 25) out.push({ section, text: b[1].trim(), tokens: tokens(b[1]) });
  }
  return out;
}

// ── Story bank ───────────────────────────────────────────────────────

function loadStories() {
  const p = path.join(ROOT, 'interview-prep/story-bank.md');
  if (!fs.existsSync(p)) return { stories: [], map: null };
  const raw = fs.readFileSync(p, 'utf8');
  const stories = [...raw.matchAll(/^##\s+(\d+)\.\s+(.+)$/gm)].map((m) => ({ n: m[1], title: m[2].trim() }));
  const mapStart = raw.indexOf('## Competency map');
  const map = mapStart === -1 ? null : raw.slice(mapStart).split('\n##')[0].trim();
  return { stories, map };
}

// ── Строка из pipeline.md ────────────────────────────────────────────

function pipelineMeta(url) {
  const p = path.join(ROOT, 'data/pipeline.md');
  if (!fs.existsSync(p)) return {};
  const line = fs.readFileSync(p, 'utf8').split('\n').find((l) => l.includes(url));
  if (!line) return {};
  const parts = line.replace(/^- \[[ x]\]\s*/, '').split(' | ').map((s) => s.trim());
  return { company: parts[1], role: parts[2], location: parts[3] };
}

// ── Сборка ───────────────────────────────────────────────────────────

function esc(s) { return String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' '); }

function build(jd, meta, cv, bank) {
  const num = REPORT_NUM || 'NNN';
  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const company = meta.company || jd.company || '{COMPANY}';
  const role = meta.role || jd.role || '{ROLE}';
  const L = [];

  L.push(`<!-- ЗАГОТОВКА, собрана report-scaffold.mjs ${date}. Не отчёт.`);
  L.push(`     Колонка «кандидат из cv.md» — совпадение СЛОВ, не оценка соответствия.`);
  L.push(`     Скрипт не знает правил из modes/_profile.md и предложит запрещённое:`);
  L.push(`       · «covered manager duties» — это НЕ supervisory experience;`);
  L.push(`       · Steam-трейдинг и игровые серверы — НЕ профессиональный опыт,`);
  L.push(`         cv.md помечает их как independent/informally monetized;`);
  L.push(`       · сертификата, лицензии или инструмента, которых у него нет,`);
  L.push(`         в ответе быть не может, даже если слово совпало.`);
  L.push(`     Каждую строку проверить и проставить Strength вручную. -->`);
  L.push('');
  L.push(`# Evaluation: ${company} — ${role}`);
  L.push('');
  L.push(`**Date:** ${date}`);
  L.push(`**URL:** ${jd.url}`);
  L.push('**Via:** —');
  L.push(`**Archetype:** {АРХЕТИП} — NOC ${jd.noc || '{NOC}'}, TEER ${jd.teer ?? '{TEER}'}${jd.noc ? ' (напечатан Job Bank)' : ' (inferred — назвать решающую обязанность)'}`);
  L.push('**Score:** {X.X}/5');
  L.push('**Legitimacy:** {tier}');
  L.push('**Work Auth:** ➖ Not needed');
  L.push(`**Verification:** ${jd.source === 'jobbank' ? `Job Bank, прямой fetch ${date}, HTTP 200.` : `кэш ATS, fetched ${jd.fetched || '?'}${jd.liveness ? `, ${jd.liveness}` : ''}.`}`);
  L.push('**PDF:** ❌ not generated');
  L.push('');
  L.push('---');
  L.push('');
  L.push('## Machine Summary');
  L.push('');
  L.push('```yaml');
  L.push(`date: ${date}`);
  L.push(`company: ${company}`);
  L.push(`role: ${role}`);
  L.push(`location: ${meta.location || jd.location || '{LOCATION}'}`);
  L.push(`noc: "${jd.noc || '{NOC}'}"`);
  L.push(`teer: ${jd.teer ?? '{TEER}'}`);
  L.push(`noc_inferred: ${jd.noc ? 'false' : 'true'}`);
  L.push('archetype: "{АРХЕТИП}"');
  L.push('score: {X.X}');
  L.push('score_rationale: "{ЗАПОЛНИТЬ}"');
  L.push('legitimacy: {tier}');
  L.push('work_auth: Not needed');
  L.push(`advertised_comp: ${jd.wage ? `"${jd.wage}"` : 'null'}`);
  if (jd.employment) L.push(`employment_term: "${jd.employment}"`);
  if (jd.until) L.push(`advertised_until: "${jd.until}"`);
  L.push('eligibility_blocker: "{ЗАПОЛНИТЬ}"');
  L.push('discard_reasons: []');
  L.push('via: null');
  L.push('company_confidential: false');
  L.push('risk_summary:');
  L.push('  legitimacy: "{tier}"');
  L.push('  classification: "{clear|flagged}"');
  L.push('  culture: "not_evaluated"');
  L.push('  interview_redflags: "not_evaluated"');
  L.push('  ai_infra: "not_evaluated"');
  L.push('```');
  L.push('');

  // Факты, прочитанные со страницы — не переписывать руками
  if (jd.source === 'jobbank') {
    L.push('## Факты со страницы (прочитаны скриптом)');
    L.push('');
    L.push('| Поле | Значение |');
    L.push('|---|---|');
    for (const [k, v] of [
      ['NOC / TEER', jd.noc ? `${jd.noc} · TEER ${jd.teer}` : '—'],
      ['Education', jd.education], ['Experience', jd.experience], ['Languages', jd.languages],
      ['Employment', jd.employment], ['Supervision', jd.supervision],
      ['Wage', jd.wage], ['Job Bank median', jd.median ? `${jd.median} $/h` : null],
      ['Advertised until', jd.until], ['Benefits', jd.benefits],
    ]) if (v) L.push(`| ${k} | ${esc(v)} |`);
    L.push('');
    if (jd.wage && jd.median) {
      const w = parseFloat(String(jd.wage).replace(/[^\d.]/g, ''));
      const m = parseFloat(jd.median);
      if (w && m) {
        const r = (w / m).toFixed(2);
        L.push(`**Ставка против медианы:** ${r}x — ${r >= 1.5 ? '`unverified`, первым вопросом в HR: часовая или годовая' : r >= 1.25 ? '`watch`, один вопрос' : '`plausible`'}. Проверить \`scripts/wage-check.mjs\`.`);
        L.push('');
      }
    }
  }

  // Блок B — механическая половина
  L.push('## B) Match with CV');
  L.push('');
  L.push('<!-- Strength проставить вручную: Strong / Partial / Gap / Met. -->');
  L.push('');
  L.push('| JD requirement | Кандидат из cv.md (совпадение слов) | Strength |');
  L.push('|---|---|---|');
  let matched = 0;
  for (const req of jd.requirements) {
    const rt = tokens(req);
    // Порог адаптивный. Требования Job Bank — это dropdown-строки в три-четыре слова
    // («Organize and maintain inventory»), где одно точное попадание уже значимо, а
    // фиксированное «минимум два совпадения» отбрасывает их все. Длинная фраза из ATS,
    // наоборот, легко даёт случайное пересечение, поэтому там нужны двое.
    const cands = cv
      .map((b) => ({ b, ...overlap(rt, b.tokens) }))
      .filter((x) => x.score >= 0.3 || (x.hits.length >= 2 && x.score > 0.14))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
    if (cands.length) matched += 1;
    const cell = cands.length
      ? cands.map((c) => `${c.b.section} — «${esc(c.b.text.slice(0, 110))}» _(${c.hits.join(', ')})_`).join('<br>')
      : '**нет совпадения — проверить руками**';
    L.push(`| ${esc(req.slice(0, 180))} | ${cell} | {?} |`);
  }
  L.push('');
  L.push(`<!-- требований: ${jd.requirements.length}, с кандидатом: ${matched}, без: ${jd.requirements.length - matched} -->`);
  L.push('');
  L.push('### Gaps');
  L.push('');
  L.push('<!-- Для каждого Gap: блокер или нет · есть ли смежный опыт · как формулировать.');
  L.push('     Отдельно назвать duty-строки, из-за которых он уже отклонял вакансии:');
  L.push('     train workers · technical advice on product quality · production scheduling ·');
  L.push('     estimate materials and labour. -->');
  L.push('');

  // Story bank — ссылками, не переписыванием
  L.push('## F) Interview Plan');
  L.push('');
  if (bank.stories.length) {
    L.push('<!-- Истории НЕ переписывать. Ссылаться на interview-prep/story-bank.md по номеру. -->');
    L.push('');
    L.push('| # | JD requirement | История из банка |');
    L.push('|---|---|---|');
    L.push('| 1 | {требование} | {N}. {название} |');
    L.push('');
    L.push('**Доступные истории:**');
    L.push('');
    for (const s of bank.stories) L.push(`- **${s.n}.** ${s.title}`);
    L.push('');
    if (bank.map) {
      L.push('<details><summary>Competency map из банка</summary>');
      L.push('');
      L.push(bank.map);
      L.push('');
      L.push('</details>');
      L.push('');
    }
  } else {
    L.push('<!-- interview-prep/story-bank.md не найден. -->');
    L.push('');
  }

  // Остальные блоки — только каркас
  for (const [h, hint] of [
    ['## A) Role Summary', 'Таблица + TL;DR. Geo-mismatch и work-authorization checks.'],
    ['## C) Level and Strategy', 'Уровень в JD против его уровня. Contract length — отдельной строкой.'],
    ['## D) Comp and Demand', 'Ставку указать почасово, как факт. НЕ скорить (modes/_profile.md → Comp Targets).'],
    ['## E) Customization Plan', 'Top-5 правок CV. LinkedIn — не применимо.'],
    ['## G) Posting Legitimacy', 'Сигналы 1-12. Job Bank Tasks — dropdown, НЕ сигнал легитимности.'],
    ['## Risk Summary', 'Оговорка, почему ниже 4.0 всё равно «подавать» под целью PR.'],
  ]) { L.push(h); L.push(''); L.push(`<!-- ${hint} -->`); L.push(''); }

  L.push('## Keywords extracted');
  L.push('');
  const freq = new Map();
  for (const req of jd.requirements) for (const t of tokens(req)) freq.set(t, (freq.get(t) || 0) + 1);
  L.push([...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 22).map((x) => x[0]).join(' · '));
  L.push('');
  L.push('## Apply path');
  L.push('');
  L.push(jd.source === 'jobbank'
    ? '<!-- Проверить: indeed-релей (две отдельные файла) или прямая заявка/email. См. modes/_custom.md → Apply Paths. -->'
    : '<!-- Проверить форму на борде. -->');
  L.push('');
  return L.join('\n');
}

// ── main ─────────────────────────────────────────────────────────────

async function main() {
  if (!URL_ARG) {
    console.error('usage: node scripts/report-scaffold.mjs --url <url> [--report N] [--out path]');
    process.exit(1);
  }
  let jd = loadAtsCache(URL_ARG);
  if (!jd && /jobbank\.gc\.ca/.test(URL_ARG)) jd = await loadJobBank(URL_ARG);
  if (!jd) {
    console.error(`Нет источника для ${URL_ARG}.`);
    console.error('ATS: сначала прогнать node scripts/fetch-ats-jds.mjs (кэш batch/ats-jd-cache/).');
    console.error('Отсутствие кэша — не приговор вакансии: это отказ инструмента.');
    process.exit(1);
  }
  if (jd.error) {
    console.error(`Кэш есть, но без текста: ${jd.error}. Это отказ инструмента, не мёртвая вакансия.`);
    process.exit(1);
  }

  const out = build(jd, pipelineMeta(URL_ARG), loadCv(), loadStories());
  const dest = OUT_ARG || (REPORT_NUM ? path.join(ROOT, 'output', `report-scaffold-${REPORT_NUM}.md`) : null);
  if (dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, out);
    const reqs = jd.requirements.length;
    console.log(`✅ ${path.relative(ROOT, dest)}`);
    console.log(`   источник: ${jd.source} · требований: ${reqs} · NOC: ${jd.noc || 'не напечатан, вывести из обязанностей'}`);
    console.log('   Strength в таблице B и все блоки прозы — заполнить вручную.');
  } else {
    console.log(out);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}
