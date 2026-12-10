// Measures how well the configured model reads the golden set in cases.json, using the
// same prompts and schemas as production. Usage:
//   LLM_API_KEY=... npm run eval                 (or put the key in .dev.vars)
//   npm run eval -- --only brief --min 0.9
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../src/schema';
import type { Env } from '../src/env';
import { formatWhen, resolveDeadline, type DeadlineSpec } from '../src/lib/time';
import { CONFIDENCE_FLOOR, interpretStudent, interpretTeacher } from '../src/llm/understand';
import { createD1 } from '../test/helpers/d1';

for (const line of existsSync('.dev.vars') ? readFileSync('.dev.vars', 'utf8').split('\n') : []) {
  const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
if (!process.env.LLM_API_KEY) {
  console.error('Set LLM_API_KEY (environment or .dev.vars). The tests use a fake model; this script calls the real one.');
  process.exit(2);
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const minimum = Number(arg('min') ?? 0.85);
const only = arg('only');
// Groq's free tier allows a limited number of tokens per minute, so calls are spaced out.
const delay = Number(process.env.EVAL_DELAY_MS ?? (process.env.LLM_BASE_URL || process.env.LLM_PROVIDER ? 0 : 7000));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const golden = JSON.parse(readFileSync(join(import.meta.dirname, 'cases.json'), 'utf8'));
const now = new Date(golden.now);
const tz: string = golden.timezone;
const env = { ...process.env, DB: createD1() } as unknown as Env;
await applySchema(env.DB);

type Expect = {
  intent: string | string[];
  low_confidence_ok?: boolean;
  due?: string | null;
  said_next?: boolean;
  class_name?: string;
  assignment_number?: number;
  item?: number;
  ask_ok?: boolean; // not picking a task (so the bot asks) is also fine
  student_names?: string[];
  instructions_required?: boolean;
  instructions_match?: string[];
  instructions_not_match?: string;
};

/** Returns the list of things that were wrong; empty means pass. */
function score(expect: Expect, got: any): string[] {
  const wanted = Array.isArray(expect.intent) ? expect.intent : [expect.intent];
  // Where asking the person is an acceptable outcome, a low-confidence answer passes.
  if (expect.low_confidence_ok && (got.confidence < CONFIDENCE_FLOOR || got.intent === 'unclear')) return [];
  const wrong: string[] = [];
  const check = (ok: boolean, what: string) => { if (!ok) wrong.push(what); };
  check(wanted.includes(got.intent), `intent ${got.intent}, wanted ${wanted.join(' or ')}`);
  check(got.confidence >= CONFIDENCE_FLOOR || !!expect.low_confidence_ok, `confidence ${got.confidence} would make the bot ask`);
  if (expect.due !== undefined) {
    const due = resolveDeadline(got.deadline as DeadlineSpec | null, now, tz);
    const shown = due.ok ? formatWhen(due.dueAt, tz) : null;
    check(shown === expect.due, `due ${shown}, wanted ${expect.due}`);
  }
  if (expect.said_next !== undefined) check(!!got.deadline?.said_next === expect.said_next, 'said_next');
  if (expect.class_name) check((got.class_name ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').endsWith(expect.class_name), `class ${got.class_name}`);
  if (expect.assignment_number) check(got.assignment_number === expect.assignment_number, `assignment ${got.assignment_number}`);
  if (expect.item) check(got.item === expect.item || (!!expect.ask_ok && got.item == null), `item ${got.item}`);
  if (expect.student_names) {
    const names = (got.student_names ?? []).map((n: string) => n.split(' ')[0].toLowerCase()).sort();
    check(JSON.stringify(names) === JSON.stringify([...expect.student_names].sort()), `names ${names.join(',')}`);
  }
  if (expect.instructions_required) check(!!got.instructions, 'no updated instructions');
  for (const pattern of expect.instructions_match ?? []) check(new RegExp(pattern, 'i').test(got.instructions ?? ''), `instructions lack /${pattern}/`);
  if (expect.instructions_not_match) check(!new RegExp(expect.instructions_not_match, 'i').test(got.instructions ?? ''), `instructions contain /${expect.instructions_not_match}/`);
  return wrong;
}

const teacherCase = (c: any) =>
  interpretTeacher(env, {
    message: c.message,
    classes: c.classes ?? ['8B (Maths)'],
    nowLocal: formatWhen(now, tz),
    open: c.open === false ? [] : golden.open_assignments,
    actorUserId: 0,
  });
const studentCase = (c: any) => interpretStudent(env, { message: c.message, open: golden.open_work, actorUserId: 0 });

const results: { group: string; id: string; pass: boolean; wrong: string[]; got: unknown }[] = [];
for (const group of ['teacher', 'student'] as const) {
  for (const c of golden[group]) {
    if (only && !(c.id.includes(only) || (only === 'brief' && c.brief))) continue;
    const call = () => (group === 'teacher' ? teacherCase(c) : studentCase(c));
    let res = await call();
    if (!res.ok && res.reason === 'unavailable') {
      await sleep(delay ? 30_000 : 2000);
      res = await call();
    }
    const wrong = res.ok ? score(c.expect, res.data) : [`model call failed: ${res.reason}`];
    results.push({ group, id: c.id, pass: !wrong.length, wrong, got: res.ok ? res.data : null });
    console.log(`${wrong.length ? '✘' : '✔'} ${group.padEnd(7)} ${c.id}${wrong.length ? `  — ${wrong.join('; ')}` : ''}`);
    await sleep(delay);
  }
}

const rate = (list: typeof results) => (list.length ? list.filter((r) => r.pass).length / list.length : 0);
const summary = (label: string, list: typeof results) => console.log(`${label.padEnd(8)} ${list.filter((r) => r.pass).length}/${list.length}  (${Math.round(100 * rate(list))}%)`);
console.log('');
summary('teacher', results.filter((r) => r.group === 'teacher'));
summary('student', results.filter((r) => r.group === 'student'));
summary('total', results);

const failures = (await env.DB.prepare(`SELECT detail FROM events WHERE type = 'model_failure' LIMIT 3`).all<{ detail: string }>()).results;
for (const f of failures) console.log(`model failure: ${f.detail}`);

writeFileSync(join(import.meta.dirname, 'last-run.json'), JSON.stringify({ model: env.LLM_MODEL ?? 'default', at: new Date().toISOString(), passRate: rate(results), results }, null, 2));
console.log('Full outputs written to evals/last-run.json');
process.exit(rate(results) >= minimum ? 0 : 1);
