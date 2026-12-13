// The golden set (evals/cases.json) and how a reading is scored. `npm run eval` and the
// coordinator's "Check language understanding" button both use this, so they measure the
// same thing: the production prompts and schemas against messages with known answers.

import golden from '../../evals/cases.json';
import type { Env } from '../env';
import { formatWhen, resolveDeadline, type DeadlineSpec } from '../lib/time';
import { CONFIDENCE_FLOOR, interpretStudent, interpretTeacher } from './understand';

interface Expect {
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
}

export interface GoldenCase {
  group: 'teacher' | 'student';
  id: string;
  message: string;
  brief?: boolean; // quoted in the assignment's pilot pack
  lang?: 'hi' | 'te'; // Hindi or Telugu, in Roman letters, in its own script or mixed with English; none means English
  guard?: boolean; // built to catch a CONFIDENT wrong reading: see the note in cases.json
  classes?: string[];
  open?: boolean;
  expect: Expect;
}

export const CASES: GoldenCase[] = [
  ...golden.teacher.map((c) => ({ ...(c as unknown as GoldenCase), group: 'teacher' as const })),
  ...golden.student.map((c) => ({ ...(c as unknown as GoldenCase), group: 'student' as const })),
];

const NOW = new Date(golden.now);
const TZ = golden.timezone;

/** `--only a,b`: the cases whose id contains one of the words ("brief" is the pilot pack's own messages). No words means all. */
export function chosen(c: GoldenCase, only: string[]): boolean {
  return !only.length || only.some((o) => c.id.includes(o));
}

/** What the model said, short enough for a log line, with the empty fields left out. */
export function reading(got: unknown, max = 420): string {
  const text = JSON.stringify(got, (_k, v) => (v === null || v === undefined || (Array.isArray(v) && !v.length) ? undefined : v)) ?? '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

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
    const due = resolveDeadline(got.deadline as DeadlineSpec | null, NOW, TZ);
    const shown = due.ok ? formatWhen(due.dueAt, TZ) : null;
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

export async function runCase(env: Env, c: GoldenCase, who: { actorUserId: number; schoolId?: number }) {
  const res = c.group === 'teacher'
    ? await interpretTeacher(env, {
        message: c.message,
        classes: c.classes ?? ['8B (Maths)'],
        now: NOW,
        tz: TZ,
        open: c.open === false ? [] : golden.open_assignments,
        ...who,
      })
    : await interpretStudent(env, { message: c.message, open: golden.open_work, ...who });
  return {
    id: c.id,
    group: c.group,
    wrong: res.ok ? score(c.expect, res.data) : [`model call failed: ${res.reason}`],
    got: res.ok ? res.data : null,
    unavailable: !res.ok && res.reason === 'unavailable',
  };
}
