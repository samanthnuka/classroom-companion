// evals/cases.json is data, and a wrong case costs a model run or, worse, hides a real miss: a
// misspelt key is silently ignored by the scorer, and a date typed by hand can have the wrong weekday.
// These checks need no model. They read the file and make sure
//   - every case is well formed and only uses keys the scorer knows,
//   - every date a case expects is a real day after "now" with the right weekday, and
//   - it is the date the app's own calendar code gives for what a person would say the words mean.
import { describe, expect, it } from 'vitest';
import golden from '../evals/cases.json';
import { CASES, chosen, reading } from '../src/llm/golden';
import { formatDay, formatWhen, resolveDeadline, type DeadlineSpec } from '../src/lib/time';
import { STUDENT_INTENTS } from '../src/llm/understand';

const NOW = new Date(golden.now);
const TZ = golden.timezone;
const TEACHER_INTENTS = ['create_assignment', 'change_assignment', 'cancel_assignment', 'who_needs_attention', 'other'];

const CASE_KEYS = ['id', 'message', 'lang', 'guard', 'brief', 'classes', 'open', 'expect'];
const EXPECT_KEYS = ['intent', 'low_confidence_ok', 'due', 'said_next', 'class_name', 'assignment_number', 'item', 'ask_ok',
  'student_names', 'instructions_required', 'instructions_match', 'instructions_not_match'];

const intents = (c: (typeof CASES)[number]) => (Array.isArray(c.expect.intent) ? c.expect.intent : [c.expect.intent]);

describe('the golden set is well formed', () => {
  it('has unique ids and messages, and only keys the scorer reads', () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    expect(new Set(CASES.map((c) => c.message)).size).toBe(CASES.length);
    for (const c of CASES) {
      expect(c.id, c.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(c.message.trim(), c.id).not.toBe('');
      expect(Object.keys(c).filter((k) => k !== 'group' && !CASE_KEYS.includes(k)), `${c.id}: unknown key`).toEqual([]);
      expect(Object.keys(c.expect).filter((k) => !EXPECT_KEYS.includes(k)), `${c.id}: unknown expect key`).toEqual([]);
    }
  });

  it('names real intents for the right group, and patterns that compile', () => {
    for (const c of CASES) {
      const valid = c.group === 'teacher' ? TEACHER_INTENTS : [...STUDENT_INTENTS];
      for (const i of intents(c)) expect(valid, `${c.id}: ${i} is not a ${c.group} intent`).toContain(i);
      for (const p of [...(c.expect.instructions_match ?? []), ...(c.expect.instructions_not_match ? [c.expect.instructions_not_match] : [])]) {
        expect(() => new RegExp(p, 'i'), `${c.id}: /${p}/`).not.toThrow();
      }
    }
  });

  it('points only at things the case can see: its classes, the open tasks, plain first names', () => {
    const numbers = (list: { n: number }[]) => list.map((x) => x.n);
    for (const c of CASES) {
      const e = c.expect;
      if (c.group === 'student') {
        expect(c.classes, `${c.id}: classes are for teachers`).toBeUndefined();
        expect(e.item === undefined || numbers(golden.open_work).includes(e.item), `${c.id}: item`).toBe(true);
        continue;
      }
      for (const label of c.classes ?? []) expect(label, c.id).toMatch(/^\d+[A-Z] \([A-Za-z ]+\)$/);
      if (e.class_name) expect((c.classes ?? ['8B (Maths)']).map((l) => l.split(' ')[0]), `${c.id}: class_name`).toContain(e.class_name);
      if (e.assignment_number) {
        expect(c.open, `${c.id}: no open assignments to point at`).not.toBe(false);
        expect(numbers(golden.open_assignments), `${c.id}: assignment_number`).toContain(e.assignment_number);
      }
      for (const n of e.student_names ?? []) expect(n, c.id).toMatch(/^[a-z]+$/);
    }
  });

  it('covers Hindi and Telugu, in Roman letters and in their own script, for teachers and students', () => {
    const inOwnScript = (m: string) => /[ऀ-ॿఀ-౿]/.test(m);
    for (const group of ['teacher', 'student'] as const) {
      for (const lang of ['hi', 'te']) {
        const mine = CASES.filter((c) => c.group === group && c.lang === lang);
        expect(mine.length, `${group} ${lang}`).toBeGreaterThanOrEqual(4);
        expect(mine.some((c) => inOwnScript(c.message)), `${group} ${lang}: one in its own script`).toBe(true);
        expect(mine.some((c) => !inOwnScript(c.message)), `${group} ${lang}: one in Roman letters`).toBe(true);
      }
    }
    // A message in a native script is always marked with its language, so it is counted above.
    for (const c of CASES.filter((x) => inOwnScript(x.message))) expect(c.lang, `${c.id}: mark its language`).toMatch(/^(hi|te)$/);
  });

  it('keeps the cases built to catch a confident wrong reading: unsure is fine, the harmful reading is not', () => {
    const guards = CASES.filter((c) => c.guard);
    expect(guards.length).toBeGreaterThanOrEqual(6);
    for (const c of guards) {
      // A date trap names the one right date; the date check is the guard.
      if (c.expect.due !== undefined) continue;
      // Otherwise asking the person must be fine, or the case would punish the safe behaviour...
      expect(c.expect.low_confidence_ok, `${c.id}: asking must be an accepted outcome`).toBe(true);
      // ...and the reading that does harm must not be among those accepted: a task made or changed from a
      // teacher's remark, or a student's "not yet" told to the teacher as done or submitted as the work.
      const harmful = c.group === 'teacher' ? ['create_assignment', 'change_assignment', 'cancel_assignment'] : ['says_done', 'answer'];
      expect(intents(c).filter((i) => harmful.includes(i)), `${c.id}: accepts a harmful reading`).toEqual([]);
    }
  });
});

// What a person would say the words mean, as the deadline description the model is asked to give. The app's
// calendar code turns it into a date; the case must expect exactly that date.
const SAYS: Record<string, DeadlineSpec> = {
  'brief-maths-task': { type: 'relative', days: 2 },
  'brief-science-change': { type: 'weekday', weekday: 'mon' },
  'next-friday': { type: 'weekday', weekday: 'fri', said_next: true },
  'tomorrow-evening': { type: 'relative', days: 1, part_of_day: 'evening' },
  'by-the-18th': { type: 'date', day: 18 },
  'two-students': { type: 'relative', days: 3 },
  'which-class': { type: 'weekday', weekday: 'thu', time: '18:00' },
  'two-sections': { type: 'weekday', weekday: 'fri' },
  'no-deadline': { type: 'none' },
  'add-requirement': { type: 'none' },
  'extend': { type: 'weekday', weekday: 'fri' },
  'nothing-added': { type: 'weekday', weekday: 'fri' },
  // Hindi, Hinglish and Telugu
  'hinglish': { type: 'relative', days: 1 },
  'hindi-term': { type: 'weekday', weekday: 'fri' },
  'hi-parso': { type: 'relative', days: 2 },
  'hi-devanagari-kal': { type: 'relative', days: 1 },
  'hi-shukravar': { type: 'weekday', weekday: 'fri' },
  'hi-agle-somvar': { type: 'weekday', weekday: 'mon', said_next: true },
  'hi-18-tarikh': { type: 'date', day: 18 },
  'hi-aaj-shaam': { type: 'relative', days: 0, time: '18:00' },
  'hi-kal-subah': { type: 'relative', days: 1, time: '09:00' },
  'hi-devanagari-shaam': { type: 'relative', days: 0, time: '18:00' },
  'te-ivvala-sayantram': { type: 'relative', days: 0, time: '18:00' },
  'hi-teen-din': { type: 'relative', days: 3 },
  'hi-two-sections': { type: 'relative', days: 1 },
  'hi-exception': { type: 'relative', days: 2 },
  'hi-extend': { type: 'weekday', weekday: 'fri' },
  'hi-change-not-friday': { type: 'weekday', weekday: 'mon' },
  'te-repu': { type: 'relative', days: 1 },
  'te-sukravaram': { type: 'weekday', weekday: 'fri' },
  'te-rendu-rojullo': { type: 'relative', days: 2 },
  'te-script-repu': { type: 'relative', days: 1 },
};

describe('every date a case expects', () => {
  const dated = CASES.filter((c) => c.expect.due !== undefined);

  it('is a real day after "now", with the right weekday', () => {
    for (const c of dated) {
      if (c.expect.due === null) continue;
      const m = /^([A-Z][a-z]{2}) (\d{1,2}) ([A-Z][a-z]{2}), (\d{1,2}):(\d{2}) (am|pm)$/.exec(c.expect.due as string);
      expect(m, `${c.id}: "${c.expect.due}" is not in the form Fri 18 Dec, 8:00 pm`).not.toBeNull();
      const [, weekday, day, month, hour, minute, half] = m!;
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const year = NOW.getUTCFullYear();
      const iso = `${year}-${String(months.indexOf(month) + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
      expect(formatDay(iso), `${c.id}: that weekday does not fall on that date`).toBe(`${weekday} ${day} ${month}`);
      expect(Number(hour) >= 1 && Number(hour) <= 12 && Number(minute) < 60, `${c.id}: clock`).toBe(true);
      const at = new Date(`${iso}T${String((Number(hour) % 12) + (half === 'pm' ? 12 : 0)).padStart(2, '0')}:${minute}:00+05:30`);
      expect(at.getTime(), `${c.id}: not after now`).toBeGreaterThan(NOW.getTime());
    }
  });

  it('is what the app works out from what a person would say the words mean', () => {
    // Writing the reading down is part of adding a case that expects a date.
    expect(Object.keys(SAYS).sort(), 'a reading for every case that expects a date, and none for others').toEqual(dated.map((c) => c.id).sort());
    for (const c of dated) {
      const r = resolveDeadline(SAYS[c.id], NOW, TZ);
      const shown = r.ok ? formatWhen(r.dueAt, TZ) : null;
      expect(shown, `${c.id}: "${c.message}"`).toBe(c.expect.due);
    }
  });
});

// The pattern that says a diagram was kept must not fire on one that was dropped: the model's answer
// "Write up the experiment. Do not include a diagram." was right, and a stricter pattern called it wrong.
describe('"forget the diagram"', () => {
  it('tells instructions that still ask for a diagram from ones that dropped it', () => {
    for (const id of ['brief-science-change', 'hi-change-not-friday']) {
      const pattern = new RegExp(CASES.find((c) => c.id === id)!.expect.instructions_not_match!, 'i');
      for (const kept of ['Write up the experiment. Include a labelled diagram.', 'Write up the experiment with a labelled diagram.', 'Write up the experiment. Draw a diagram.']) {
        expect(pattern.test(kept), `${id}: ${kept}`).toBe(true);
      }
      for (const dropped of ['Write up the experiment.', 'Write up the experiment. Do not include a diagram.', "Write up the experiment. Don't draw a diagram.",
        'Write up the experiment. No diagram needed.', 'Write up the experiment, without a diagram.', 'Write up the experiment. Skip the diagram.']) {
        expect(pattern.test(dropped), `${id}: ${dropped}`).toBe(false);
      }
    }
  });
});

// A message that sometimes misses is measured by running it many times, not judged on one run.
describe('a run of chosen messages', () => {
  const ids = (only: string[]) => CASES.filter((c) => chosen(c, only)).map((c) => c.id);

  it('chooses by part of an id, by several words, or the pilot pack, and everything when none are given', () => {
    expect(ids([])).toHaveLength(CASES.length);
    expect(ids(['no-homework'])).toEqual(expect.arrayContaining(['hi-no-homework-today', 'te-no-homework-today']));
    expect(ids(['hi-aaj-shaam', 'te-cancel'])).toEqual(['hi-aaj-shaam', 'te-cancel']);
    expect(ids(['brief']).sort()).toEqual(CASES.filter((c) => c.brief).map((c) => c.id).sort());
    expect(ids(['brief']).length).toBeGreaterThan(0);
    expect(ids(['no-such-message'])).toEqual([]);
  });

  it('shows what the model said without the empty fields, and cuts a long answer', () => {
    expect(reading({ intent: 'other', confidence: 0.4, title: null, student_names: [], deadline: { type: 'none', days: null } }))
      .toBe('{"intent":"other","confidence":0.4,"deadline":{"type":"none"}}');
    expect(reading({ instructions: 'x'.repeat(500) }, 100)).toHaveLength(101);
  });
});
