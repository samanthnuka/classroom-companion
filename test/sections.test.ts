// Two sections stay apart: one task each, with the students chosen on the draft, also when two
// teachers of both sections share one phone.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel } from './helpers/fake-model';
import { MONDAY_10AM, PEOPLE, studentId, World, type Sent, type Who } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const text = (sent: { text: string }[]) => sent.map((s) => s.text).join('\n');
const message = (user: string) => /<message>([\s\S]*)<\/message>/.exec(user)?.[1] ?? '';

/** The model returns what the message says: a task name, and for a change just a new day. */
function model(system: string, user: string) {
  if (!system.startsWith('You turn one Telegram message')) return fakeModel(system, user);
  const m = message(user);
  const blank = { confidence: 0.95, class_name: /\b8[AB]\b/.exec(m)?.[0] ?? null, subject: null, title: null, instructions: null, deadline: { type: 'relative', days: 3 }, student_names: [], assignment_number: null };
  // For a change the model always guesses the first open task, as a live model might.
  if (/^move /i.test(m)) return { ...blank, intent: 'change_assignment', assignment_number: 1, deadline: { type: 'weekday', weekday: 'sun' } };
  if (/^cancel /i.test(m)) return { ...blank, intent: 'cancel_assignment', assignment_number: 1 };
  const title = m.replace(/^8[AB]:\s*/, '');
  return { ...blank, intent: 'create_assignment', title: title[0].toUpperCase() + title.slice(1), instructions: title };
}

/** One phone holding these teachers, each opening an invite for every section they teach. */
async function phone(...teachers: ('Anita Rao' | 'Farah Khan' | 'Pooja Mishra')[]) {
  const w = await new World().setup();
  w.model = model;
  for (const name of teachers) {
    for (const cls of name === 'Anita Rao' ? ['8B'] : ['8A', '8B']) {
      const key = `${name}-${cls}`;
      w.add(key, { id: 1500, name: 'Shared', invite: name, class: cls });
      await w.join(key);
      w.add('staff', { id: 1500, name: 'Shared', invite: name });
    }
  }
  return w;
}

const card = (w: World, who: Who) => [...w.inbox(who)].reverse().find((s) => s.text.startsWith('📝 Draft'))!;
const labels = (s: Sent) => s.buttons.map((b) => b.text);
const tasks = (w: World) => w.rows<{ cls: string; subject: string; title: string; due_at: string; status: string; n: number }>(
  `SELECT c.name AS cls, a.subject, a.title, a.due_at, a.status, (SELECT COUNT(*) FROM work w WHERE w.assignment_id = a.id) AS n
     FROM assignments a JOIN classes c ON c.id = a.class_id ORDER BY a.id`,
);
const classOf = (w: World, name: string) => w.rows<{ name: string }>(
  `SELECT c.name FROM classes c JOIN enrolments e ON e.class_id = c.id JOIN students s ON s.id = e.student_id WHERE s.name = ?`, name,
).then((r) => r[0].name);

describe('choosing who gets a task', () => {
  it('shows a teacher of one section their students on the draft, and sends to those ticked', async () => {
    const w = await phone('Anita Rao');
    await w.join('aarav');
    await w.join('diya');
    const [first] = await w.say('staff', '8B: exercise four');
    expect(labels(first)).toContain('✅ Send to students (all 31)');
    expect(labels(first)).toEqual(expect.arrayContaining(['Aarav', 'Diya']));
    expect(labels(first)).not.toContain('Kabir'); // 8A

    const before = w.inbox('staff').length;
    await w.press('staff', 'Aarav');
    await w.press('staff', 'Diya');
    expect(card(w, 'staff').text).toContain('👥 Aarav Sharma, Diya Reddy');
    expect(labels(card(w, 'staff'))).toEqual(expect.arrayContaining(['✓ Aarav', '✓ Diya', '✅ Send to students (2 picked)']));
    await w.press('staff', '✓ Diya');
    expect(labels(card(w, 'staff'))).toContain('✅ Send to students (1 picked)');
    expect(w.inbox('staff')).toHaveLength(before); // the same card is redrawn, not sent again

    expect(text(await w.press('staff', 'Send to students'))).toContain('Assigned to 1 student');
    expect((await tasks(w))[0].n).toBe(1);
    expect(text(w.inbox('aarav'))).toContain('Exercise four');
    expect(text(w.inbox('diya'))).not.toContain('Exercise four');
  });

  it('can go back to the whole class, and does not accept a student from the other section', async () => {
    const w = await phone('Anita Rao');
    await w.say('staff', '8B: exercise four');
    const id = Number(card(w, 'staff').buttons.find((b) => b.text === 'Aarav')!.data!.split(':')[1]);
    await w.press('staff', 'Aarav');
    await w.press('staff', 'Whole class instead');
    expect(labels(card(w, 'staff'))).toContain('✅ Send to students (all 31)');

    expect(text(await w.tap('staff', `who:${id}:${await studentId(w, 'Kabir Nair')}`))).toContain('isn\'t available');
    expect(await w.rows('SELECT target_ids FROM assignments')).toEqual([{ target_ids: null }]);
  });
});

describe('a teacher of both sections', () => {
  it('moves a draft between sections, and sends it to one of them only', async () => {
    const w = await phone('Farah Khan');
    await w.say('staff', '8A: read chapter three');
    expect(labels(card(w, 'staff'))).toEqual(expect.arrayContaining(['● 8A', '8B', 'Kabir']));
    await w.press('staff', 'Kabir');
    await w.press('staff', '8B');
    // Moving drops the ticks: they were students of the other section.
    expect(card(w, 'staff').text).toContain('Draft for 8B');
    expect(labels(card(w, 'staff'))).toEqual(expect.arrayContaining(['8A', '● 8B', 'Aarav', '✅ Send to students (all 31)']));
    expect(labels(card(w, 'staff'))).not.toContain('Kabir');
    await w.press('staff', 'Send to students');
    expect(await tasks(w)).toMatchObject([{ cls: '8B', status: 'published', n: 31 }]);
  });

  it('keeps the same homework as two separate tasks, and asks which one to change', async () => {
    const w = await phone('Farah Khan');
    for (const cls of ['8A', '8B']) {
      await w.say('staff', `${cls}: learn the poem`);
      await w.press('staff', 'Send to students');
    }
    const [a, b] = await tasks(w);
    expect([a.cls, b.cls]).toEqual(['8A', '8B']);
    const other = await w.rows<{ cls: string }>(
      `SELECT DISTINCT c.name AS cls FROM work w JOIN enrolments e ON e.student_id = w.student_id JOIN classes c ON c.id = e.class_id
        JOIN assignments x ON x.id = w.assignment_id WHERE x.class_id <> e.class_id`,
    );
    expect(other).toEqual([]); // nobody holds the other section's task

    // A task that shares only one word is not offered beside the closer matches.
    await w.say('staff', '8B: learn new words');
    await w.press('staff', 'Send to students');

    // No section said: the model's guess is not enough.
    const [ask] = await w.say('staff', 'move the learn poem task to Sunday');
    expect(ask.text).toBe('Which task do you mean?');
    expect(labels(ask)).toEqual(['8A: Learn the poem', '8B: Learn the poem']);

    // Section said: only that one changes, whatever the model guessed.
    const [change] = await w.say('staff', 'move the poem in 8B to Sunday');
    expect(change.text).toContain('(8B)');
    await w.press('staff', 'Apply');
    const after = await tasks(w);
    expect(after[0].due_at).toBe(a.due_at);
    expect(after[1].due_at).not.toBe(b.due_at);

    const [cancel] = await w.say('staff', 'cancel the poem');
    expect(cancel.text).toBe('Which task do you mean?');
  });
});

describe('two teachers of both sections on one phone', () => {
  it('can chat as either, and sees only that teacher’s work', async () => {
    const w = await phone('Farah Khan', 'Pooja Mishra');
    await w.join('aarav');
    const [choose] = await w.say('staff', '/switch');
    expect(labels(choose)).toEqual(expect.arrayContaining(['Only Farah Khan (English · 8A + 8B)', 'Only Pooja Mishra (Hindi · 8A + 8B)']));

    for (const [teacher, subject] of [['Farah Khan', 'English'], ['Pooja Mishra', 'Hindi']]) {
      await w.say('staff', '/switch');
      expect(text(await w.press('staff', `Only ${teacher}`))).toContain(`Now chatting as ${teacher} only`);
      for (const cls of ['8A', '8B']) {
        await w.say('staff', `${cls}: learn the poem`);
        expect(card(w, 'staff').text).toContain(`Draft for ${cls} · ${subject}`);
        await w.press('staff', 'Send to students');
      }
      // Only their own two tasks to choose from.
      const [ask] = await w.say('staff', 'move the poem to Sunday');
      expect(labels(ask)).toEqual(['8A: Learn the poem', '8B: Learn the poem']);
    }
    expect((await tasks(w)).map((t) => `${t.cls} ${t.subject}`)).toEqual(['8A English', '8B English', '8A Hindi', '8B Hindi']);

    // As Farah, Pooja's tasks can be neither listed, changed nor opened by an old button.
    await w.say('staff', '/switch');
    await w.press('staff', 'Only Farah Khan');
    const hindi = (await w.rows<{ id: number }>(`SELECT id FROM assignments WHERE subject = 'Hindi'`))[0].id;
    expect(text(await w.tap('staff', `cxl:${hindi}`))).toContain('isn\'t available');
    expect((await tasks(w)).every((t) => t.status === 'published')).toBe(true);

    // The student sees who set each, as before.
    await w.say('staff', '/switch');
    await w.press('staff', 'Teacher / coordinator');
    expect(text(w.inbox('aarav'))).toContain('English homework');
    expect(text(w.inbox('aarav'))).toContain('Hindi homework');
  });
});
