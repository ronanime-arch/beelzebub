#!/usr/bin/env node
/**
 * jobbank-gates.mjs — детерминированная проверка жёстких гейтов из modes/_profile.md
 * по структурированным полям Job Bank.
 *
 * ПОЧЕМУ ЭТО ВООБЩЕ ВОЗМОЖНО (его наблюдение, 2026-08-21): на Job Bank NOC вшит в
 * страницу отдельным полем, а не выводится из текста. Определение NOC — самая дорогая
 * часть оценки и единственная, где ошибка меняет всё, — здесь становится чтением поля.
 * Job Bank это не объявление свободным текстом, а заполненная форма: язык, образование,
 * опыт, супервизия, лицензии, физнагрузка, срок, ставка и медиана по NOC — всё дискретные
 * поля. Гейты профиля проверяются арифметически, без модели.
 *
 * ГРАНИЦЫ, которые нельзя обойти:
 *
 *  1. Постинги Job Bank двух видов. **Native** несут блок Overview с полями. **Агрегированные**
 *     (реле с indeed.com и др.) несут только свободный текст — у них есть NOC и больше
 *     ничего. Замерено на выборке из 21: native 52%. Для агрегированных скрипт честно
 *     говорит «полей нет», а не выдаёт зелёный свет.
 *  2. Отсутствие поля НЕ равно отсутствию требования. Нет секции про лицензию — значит
 *     гейт `unknown`, а не `pass`. Три состояния, никогда два.
 *  3. Блок Tasks — это выпадающий список, а не описание работы (project_jobbank_fields_are_boilerplate).
 *     По нему нельзя судить ни о реальных обязанностях, ни о легитимности. Скрипт его
 *     не оценивает и не должен.
 *  4. Скрипт НЕ ставит оценку X/5. Число создало бы ложную точность и начало решать за
 *     человека. Он отвечает на другой вопрос: какие гейты закрыты фактом, какие открыты.
 *
 * `hard-fail` — рекомендация, НЕ удаление. Ничего не пишет, очередь не трогает, из
 * очереди не вычёркивает (modes/_custom.md → «Nothing leaves the queue without his word»).
 *
 * Usage:
 *   node scripts/jobbank-gates.mjs --url https://www.jobbank.gc.ca/jobsearch/jobposting/50094148
 *   node scripts/jobbank-gates.mjs --all --concurrency 4        # все Job Bank из очереди
 *   node scripts/jobbank-gates.mjs --all --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../lib/is-main-module.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const asJson = args.includes('--json');
const ALL = args.includes('--all');
const CONC = Number(flag('concurrency')) || 4;
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };

// Границы секций. Сюда обязаны попасть и «пассивные» заголовки — On site, Asset
// languages, Hybrid: они не проверяются как гейты, но если их не перечислить, секция
// Experience не найдёт свой конец и утащит их содержимое в цитату гейта.
const SECTIONS = ['Languages', 'Education', 'Experience', 'Work setting', 'Tasks', 'Supervision',
  'Certificates, licences, memberships, and courses', 'Area of specialization',
  'Transportation/travel information', 'Work conditions and physical capabilities',
  'Weight handling', 'Personal suitability', 'Benefits', 'Security and safety',
  'Type of experience', 'Own tools/equipment', 'Additional information',
  'On site', 'Hybrid', 'Remote work', 'Asset languages', 'Responsibilities',
  'Experience and specialization', 'Green job', 'Screening questions', 'Other benefits',
  'Health benefits', 'Financial benefits', 'Support for newcomers and refugees',
  'Who can apply for this job?'];

function parse(html) {
  const lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'")
    .split('\n').map((s) => s.trim()).filter(Boolean);

  const sec = {};
  const idx = lines.map((l, i) => ({ l, i })).filter((x) => SECTIONS.includes(x.l));
  for (let k = 0; k < idx.length; k++) {
    const from = idx[k].i + 1;
    const to = k + 1 < idx.length ? idx[k + 1].i : Math.min(from + 25, lines.length);
    sec[idx[k].l] = lines.slice(from, to);
  }

  const noc = (html.match(/aa_jobbank_job_noccode[^>]*>\s*(\d{5})/i) || [])[1] || null;
  return {
    noc,
    teer: noc ? Number(noc[1]) : null,
    sec,
    native: Boolean(sec.Education || sec.Experience),
    wage: parseFloat((html.match(/property="minValue"[^>]*>([\d.]+)/) || [])[1] || '') || null,
    wageMax: parseFloat((html.match(/property="maxValue"[^>]*>([\d.]+)/) || [])[1] || '') || null,
    unit: (html.match(/property="unitText"[^>]*>([^<]+)/) || [])[1] || null,
    median: parseFloat((html.match(/([\d.]+)\s*\$\/hour/) || [])[1] || '') || null,
    until: (html.match(/property="validThrough"[^>]*>([\d-]+)/) || [])[1] || null,
    employment: (html.match(/(Permanent|Term or contract|Casual|Seasonal)\s+employment[^<]{0,25}/i) || [])[0] || null,
    location: (html.match(/property="addressLocality"[^>]*>([^<]+)/) || [])[1] || null,
    relay: /View the full job posting/i.test(html) || /indeed\.com/i.test(html),
  };
}

const PASS = 'pass'; const FAIL = 'fail'; const UNK = 'unknown'; const WATCH = 'watch';

/** Каждый гейт возвращает состояние + цитату поля, на которой оно основано. */
function gates(p) {
  const g = [];
  const has = (name) => (p.sec[name] || []).join(' · ');

  // 1. TEER. Доступен всегда — Job Bank печатает NOC и на агрегированных страницах.
  if (p.teer === null) {
    g.push({ id: 'TEER', state: UNK, note: 'NOC на странице не найден' });
  } else if (p.teer === 2 || p.teer === 3) {
    g.push({ id: 'TEER', state: PASS, note: `NOC ${p.noc} · TEER ${p.teer} — в зачёт` });
  } else if (p.teer === 0 || p.teer === 1) {
    g.push({ id: 'TEER', state: FAIL, note: `NOC ${p.noc} · TEER ${p.teer} — требует CLB 7, у него CLB 5` });
  } else {
    g.push({ id: 'TEER', state: FAIL, note: `NOC ${p.noc} · TEER ${p.teer} — не идёт в зачёт Express Entry` });
  }

  // 2. Французский. Жёсткий дисквалификатор.
  const lang = has('Languages');
  if (!lang) g.push({ id: 'Язык', state: UNK, note: 'поля Languages нет' });
  else if (/french|français|bilingual/i.test(lang)) g.push({ id: 'Язык', state: FAIL, note: `«${lang}» — французского нет` });
  else g.push({ id: 'Язык', state: PASS, note: lang });

  // 3. Вождение. Проверяются ДВЕ секции: права попадают то в лицензии, то в транспорт.
  const drive = `${has('Certificates, licences, memberships, and courses')} ${has('Transportation/travel information')}`.trim();
  if (!drive) g.push({ id: 'Вождение', state: UNK, note: 'секций про лицензии и транспорт нет — не значит, что не требуется' });
  else if (/driver'?s? licence|driving licence|class [1-5AGDZ]|own vehicle|own transportation|valid licence/i.test(drive)) {
    g.push({ id: 'Вождение', state: FAIL, note: `«${drive}» — прав нет и конвертировать не планирует` });
  } else g.push({ id: 'Вождение', state: PASS, note: drive });

  // 4. Физнагрузка. Отдельная секция Weight handling — самый прямой признак.
  const phys = `${has('Work conditions and physical capabilities')} ${has('Weight handling')}`.trim();
  if (!phys) g.push({ id: 'Физнагрузка', state: UNK, note: 'поля нет' });
  else if (/up to (23|25|30|45|50) ?kg|handling heavy|physically demanding|heavy loads/i.test(phys)) {
    g.push({ id: 'Физнагрузка', state: FAIL, note: `«${phys}»` });
  } else if (/standing for extended|bending|crouching|kneeling|combination of sitting/i.test(phys)) {
    g.push({ id: 'Физнагрузка', state: WATCH, note: `«${phys}»` });
  } else g.push({ id: 'Физнагрузка', state: PASS, note: phys });

  // 5. Супервизия. Не блокер, но профиль запрещает выдавать подмену за опыт.
  const sup = has('Supervision');
  if (sup) {
    g.push({ id: 'Супервизия', state: WATCH, note: `«${sup}» — титула супервайзера у него не было; «covered manager duties» это НЕ он` });
  }

  // 6. Опыт.
  const exp = has('Experience');
  if (!exp) g.push({ id: 'Опыт', state: UNK, note: 'поля нет' });
  else if (/5 years or more|4 years/i.test(exp)) g.push({ id: 'Опыт', state: WATCH, note: `«${exp}» — заявленный барьер высокий` });
  else g.push({ id: 'Опыт', state: PASS, note: exp });

  // 7. Образование. Бакалавр у него есть; поле часто называет конкретные специальности.
  const edu = has('Education');
  if (!edu) g.push({ id: 'Образование', state: UNK, note: 'поля нет' });
  else if (/bachelor|college|degree|diploma/i.test(edu)) {
    g.push({ id: 'Образование', state: WATCH, note: `«${edu}» — диплом есть (Railway & Carriage Administration); сверить названные специальности` });
  } else g.push({ id: 'Образование', state: PASS, note: edu });

  // 8. Срок. Единственный факт расписания, влияющий на оценку под целью PR.
  if (!p.employment) g.push({ id: 'Срок', state: UNK, note: 'не указан' });
  else if (/Term or contract|Casual|Seasonal/i.test(p.employment)) {
    g.push({ id: 'Срок', state: WATCH, note: `${p.employment} — проверить, хватает ли на 12 месяцев зачёта` });
  } else g.push({ id: 'Срок', state: PASS, note: p.employment });

  // 9. Квебек.
  if (p.location && /\b(QC|Quebec|Québec)\b/i.test(p.location)) {
    g.push({ id: 'Провинция', state: FAIL, note: `${p.location} — Квебек вне области` });
  }

  // 10. Ставка. Сигнал ЛЕГИТИМНОСТИ, не заработка: пороги из modes/_custom.md.
  if (p.wage && p.median && /hour/i.test(p.unit || 'hour')) {
    const r = p.wage / p.median;
    const s = r >= 1.5 ? FAIL : r >= 1.25 ? WATCH : PASS;
    g.push({
      id: 'Ставка',
      state: s,
      note: `$${p.wage}/ч против медианы $${p.median} = ${r.toFixed(2)}x — ${
        s === FAIL ? 'UNVERIFIED, первым вопросом в HR: часовая или годовая' : s === WATCH ? 'watch, один вопрос' : 'обычная для рынка'}`,
      legitimacy: true,
    });
  }

  return g;
}

/**
 * Вердикт определяется ТОЛЬКО провалом жёсткого гейта. Незаполненное поле его не
 * определяет: у административной вакансии не бывает секции про водительские права, и
 * объявлять это «требует проверки» значит топить реальные находки в шуме — первый
 * прогон по очереди дал ровно ноль кандидатов именно из-за этого.
 * Открытые гейты возвращаются отдельным списком: они сопровождают вердикт, а не отменяют.
 */
function verdict(g, p) {
  const hard = g.filter((x) => x.state === FAIL && !x.legitimacy);
  const open = g.filter((x) => x.state === UNK).map((x) => x.id);
  const watch = g.filter((x) => x.state === WATCH).map((x) => x.id);
  if (hard.length) return { code: 'hard-fail', why: hard.map((x) => `${x.id}`).join(', '), open, watch };
  if (!p.native) {
    return { code: 'полей нет', why: 'агрегированный постинг — проверен только TEER, остальное на исходном борде', open, watch };
  }
  return {
    code: 'кандидат',
    why: `жёсткие гейты не сработали${watch.length ? `; под вопросом: ${watch.join(', ')}` : ''}`,
    open,
    watch,
  };
}

async function one(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) return { url, error: `HTTP ${res.status}` };
  const p = parse(await res.text());
  const g = gates(p);
  return { url, noc: p.noc, teer: p.teer, native: p.native, relay: p.relay, until: p.until, gates: g, verdict: verdict(g, p) };
}

function pendingJobBank() {
  return fs.readFileSync(path.join(ROOT, 'data/pipeline.md'), 'utf8').split('\n')
    .filter((l) => l.startsWith('- [ ] ') && l.includes('jobbank.gc.ca'))
    .map((l) => (l.match(/https:\/\/\S+/) || [])[0]).filter(Boolean);
}

async function main() {
  const urls = ALL ? pendingJobBank() : (flag('url') ? [flag('url')] : []);
  if (!urls.length) { console.error('usage: --url <url> | --all [--concurrency N] [--json]'); process.exit(1); }

  const out = [];
  for (let i = 0; i < urls.length; i += CONC) {
    out.push(...await Promise.all(urls.slice(i, i + CONC).map((u) => one(u).catch((e) => ({ url: u, error: e.message })))));
    if (ALL && !asJson) process.stderr.write(`\r${Math.min(i + CONC, urls.length)}/${urls.length}`);
  }
  if (ALL && !asJson) process.stderr.write('\n');

  if (asJson) { console.log(JSON.stringify(out, null, 1)); return; }

  const ICON = { pass: '✓', fail: '✗', watch: '!', unknown: '?' };
  for (const r of out) {
    if (r.error) { console.log(`\n${r.url}\n  ОШИБКА ${r.error} — отказ инструмента, не вердикт по вакансии`); continue; }
    console.log(`\n${r.url}`);
    console.log(`  ${r.verdict.code.toUpperCase()} — ${r.verdict.why}${r.until ? ` · до ${r.until}` : ''}`);
    if (r.verdict.open?.length) console.log(`  полей нет: ${r.verdict.open.join(', ')} — не проверено, а не «пройдено»`);
    for (const x of r.gates) console.log(`    ${ICON[x.state]} ${x.id}: ${x.note}`);
  }
  if (ALL) {
    const by = {};
    for (const r of out) { const k = r.error ? 'ошибка' : r.verdict.code; by[k] = (by[k] || 0) + 1; }
    console.log(`\n─── ${out.length} постингов: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
    console.log('«hard-fail» — рекомендация, не удаление. Из очереди ничего не вычёркивается.');
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}
