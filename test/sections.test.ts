// Two sections stay apart: one task each, with the students chosen on the draft, also when two
// teachers of both sections share one phone. A teacher who takes one subject in both sections can
// give each of them a task in one go ("Both"); nobody else can.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bothSections, sectionGroups, type Principal, type TeachingGrant } from '../src/domain/access';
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
  const subject = /\benglish\b/i.test(m) ? 'English' : /\bhindi\b/i.test(m) ? 'Hindi' : null;
  const blank = { confidence: 0.95, class_name: /\b8[AB]\b/.exec(m)?.[0] ?? null, subject, title: null, instructions: null, deadline: { type: 'relative', days: 3 }, student_names: [], assignment_number: null };
  // For a change the model always guesses the first open task, as a live model might.
  if (/^move /i.test(m)) return { ...blank, intent: 'change_assignment', assignment_number: 1, deadline: { type: 'weekday', weekday: 'sun' } };
  if (/^cancel /i.test(m)) return { ...blank, intent: 'cancel_assignment', assignment_number: 1 };
  const title = m.replace(/^8[AB]:\s*/, '');
  return { ...blank, intent: 'create_assignment', title: title[0].toUpperCase() + title.slice(1), instructions: title };
}

const SECTIONS = { 'Anita Rao': ['8B'], 'Prakash Menon': ['8A'], 'Farah Khan': ['8A', '8B'], 'Pooja Mishra': ['8A', '8B'] };

/** One phone holding these teachers, each opening an invite for every section they teach. */
async function phone(...teachers: (keyof typeof SECTIONS)[]) {
  const w = await new World().setup();
  w.model = model;
  for (const name of teachers) {
    for (const cls of SECTIONS[name]) {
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

describe('both sections at once, for a teacher who takes one subject in each', () => {
  it.each([['Farah Khan', 'English'], ['Pooja Mishra', 'Hindi']] as const)('gives %s a Both button, and each section gets a task of its own', async (name, subject) => {
    const w = await phone(name);
    await w.join('aarav'); // 8B
    await w.join('kabir'); // 8A
    const [ask] = await w.say('staff', 'learn the poem');
    expect(ask.text).toBe('Which class is this for?');
    expect(labels(ask)).toEqual(['8A', '8B', 'Both']);

    const [set] = await w.press('staff', 'Both');
    expect(set.text).toContain(`Draft for 8A + 8B · ${subject}`);
    expect(set.text).toContain('8A (31) + 8B (31), whole classes');
    expect(labels(set)).toEqual(['8A', '8B', '● Both', '✅ Send to 8A and 8B (62)', '📅 +1 day', '✖ Discard', '📎 Add file']);
    expect(await tasks(w)).toMatchObject([{ cls: '8A', subject, status: 'draft' }, { cls: '8B', subject, status: 'draft' }]);

    expect(text(await w.press('staff', 'Send to 8A and 8B'))).toContain('Assigned to 62 students: 8A 31, 8B 31');
    expect(await tasks(w)).toMatchObject([{ cls: '8A', status: 'published', n: 31 }, { cls: '8B', status: 'published', n: 31 }]);
    // Everyone holds the task of their own section, once.
    expect(await w.rows(
      `SELECT 1 FROM work w JOIN enrolments e ON e.student_id = w.student_id AND e.active = 1 JOIN assignments a ON a.id = w.assignment_id WHERE a.class_id <> e.class_id`,
    )).toEqual([]);
    expect(await w.rows(`SELECT student_id FROM work GROUP BY student_id HAVING COUNT(*) > 1`)).toEqual([]);
    expect(w.inbox('aarav').filter((m) => m.text.includes('Learn the poem'))).toHaveLength(1);
    expect(w.inbox('kabir').filter((m) => m.text.includes('Learn the poem'))).toHaveLength(1);

    // What one section's student does is that section's task only.
    await w.press('aarav', 'Got it');
    expect(await w.rows(`SELECT s.name, w.status FROM work w JOIN students s ON s.id = w.student_id WHERE s.name IN ('Aarav Sharma', 'Kabir Nair') ORDER BY s.name`))
      .toEqual([{ name: 'Aarav Sharma', status: 'acknowledged' }, { name: 'Kabir Nair', status: 'assigned' }]);
  });

  it('takes "8A and 8B" or "both sections" as Both, and still asks for the date', async () => {
    const w = await phone('Farah Khan');
    const [card1] = await w.say('staff', '8A and 8B: learn the poem');
    expect(card1.text).toContain('Draft for 8A + 8B · English');
    await w.press('staff', 'Discard');
    expect(await tasks(w)).toMatchObject([{ status: 'cancelled' }, { status: 'cancelled' }]);

    // No date said: the question is asked once, and Both is remembered while the date is chosen.
    w.model = (system, user) => {
      const reply = model(system, user) as any;
      return system.startsWith('You turn one Telegram message') ? { ...reply, deadline: null } : reply;
    };
    const [ask] = await w.say('staff', 'both sections: read chapter three');
    expect(ask.text).toContain('When is it due?');
    expect(card(w, 'staff').text).toContain('Draft for 8A + 8B');
    await w.press('staff', 'In 2 days');
    expect(card(w, 'staff').text).toContain('Draft for 8A + 8B · English');
    expect(card(w, 'staff').text).toContain('read chapter three');
    expect(await tasks(w)).toHaveLength(4);
    expect(await tasks(w)).toMatchObject([{}, {}, { cls: '8A', status: 'draft' }, { cls: '8B', status: 'draft' }]);
  });

  it('moves both dates with +1 day, and puts both away with Discard', async () => {
    const w = await phone('Farah Khan');
    await w.say('staff', 'learn the poem');
    await w.press('staff', 'Both');
    const [a0, b0] = await tasks(w);
    const before = w.inbox('staff').length;
    await w.press('staff', '+1 day');
    const [a1, b1] = await tasks(w);
    expect(new Date(a1.due_at).getTime() - new Date(a0.due_at).getTime()).toBe(86400_000);
    expect(new Date(b1.due_at).getTime() - new Date(b0.due_at).getTime()).toBe(86400_000);
    expect(w.inbox('staff')).toHaveLength(before); // the same card is redrawn

    expect(text(await w.press('staff', 'Discard'))).toContain('Nothing was sent');
    expect(await tasks(w)).toMatchObject([{ status: 'cancelled', n: 0 }, { status: 'cancelled', n: 0 }]);
    expect(text(await w.press('staff', 'Send to 8A and 8B'))).toContain('was changed'); // an old card sends nothing
    expect(await tasks(w)).toMatchObject([{ status: 'cancelled' }, { status: 'cancelled' }]);
  });

  it('adds Both beside the section tabs, and a section tab takes one section back', async () => {
    const w = await phone('Farah Khan');
    await w.say('staff', '8A: read chapter three');
    expect(labels(card(w, 'staff'))).toEqual(expect.arrayContaining(['● 8A', '8B', 'Both']));
    await w.press('staff', 'Kabir'); // ticked, then dropped: Both is whole sections
    await w.press('staff', 'Both');
    expect(card(w, 'staff').text).toContain('Draft for 8A + 8B');
    expect(labels(card(w, 'staff'))).not.toContain('Kabir');
    expect((await tasks(w)).map((t) => `${t.cls} ${t.status}`)).toEqual(['8A draft', '8B draft']);
    expect(await w.rows('SELECT target_ids FROM assignments')).toEqual([{ target_ids: null }, { target_ids: null }]);

    // Choosing 8A puts the 8B draft away; Both brings the same row back, not a third task.
    await w.press('staff', '8A');
    expect(card(w, 'staff').text).toContain('Draft for 8A');
    expect(card(w, 'staff').text).not.toContain('8A + 8B');
    expect((await tasks(w)).map((t) => `${t.cls} ${t.status}`)).toEqual(['8A draft', '8B cancelled']);
    await w.press('staff', 'Both');
    expect((await tasks(w)).map((t) => `${t.cls} ${t.status}`)).toEqual(['8A draft', '8B draft']);

    // From 8B's own draft as well.
    await w.press('staff', '8B');
    expect(labels(card(w, 'staff'))).toEqual(expect.arrayContaining(['8A', '● 8B', 'Both']));
    await w.press('staff', 'Both');
    await w.press('staff', 'Send to 8A and 8B');
    expect((await tasks(w)).filter((t) => t.status === 'published').map((t) => t.cls)).toEqual(['8B', '8A']);
    expect((await tasks(w)).filter((t) => t.status === 'published').every((t) => t.n === 31)).toBe(true);
  });

  it('asking Both again after choosing one section brings back the same draft, not a new one', async () => {
    const w = await phone('Farah Khan');
    await w.say('staff', 'learn the poem');
    await w.press('staff', 'Both');
    const ids = (await w.rows<{ id: number }>('SELECT id FROM assignments ORDER BY id')).map((r) => r.id);
    await w.press('staff', '8A');
    expect((await tasks(w)).map((t) => `${t.cls} ${t.status}`)).toEqual(['8A draft', '8B cancelled']);
    await w.press('staff', 'Both');
    expect((await w.rows<{ id: number }>('SELECT id FROM assignments ORDER BY id')).map((r) => r.id)).toEqual(ids);
    expect((await tasks(w)).map((t) => `${t.cls} ${t.status}`)).toEqual(['8A draft', '8B draft']);
  });

  it('is not offered to a teacher of one section, or to two Maths teachers on one phone', async () => {
    const alone = await phone('Anita Rao');
    await alone.say('staff', '8B: exercise four');
    expect(card(alone, 'staff').buttons.some((b) => /Both|^sec/.test(`${b.text}${b.data ?? ''}`))).toBe(false);
    const [only] = await alone.say('staff', '8A and 8B: exercise five'); // 8A is not hers
    expect(only.text).toContain('You don’t teach 8A');

    // Anita has 8B and Prakash has 8A, both for Maths. One phone holding both is still two teachers.
    const w = await phone('Anita Rao', 'Prakash Menon');
    const [ask] = await w.say('staff', '8A and 8B: exercise four');
    expect(ask.text).toContain('Each section gets its own task, so choose one.');
    expect(ask.text).not.toContain('name the subject');
    expect(labels(ask)).toEqual(['8A', '8B']);
    // An old or made-up Both button gets nothing, and the attempt is logged.
    expect(text(await w.tap('staff', 'cls:0'))).toContain('isn\'t available');
    expect(await tasks(w)).toEqual([]);
    expect((await w.rows("SELECT * FROM events WHERE type = 'access_denied'")).length).toBeGreaterThan(0);

    await w.say('staff', '8A: exercise six');
    expect(labels(card(w, 'staff'))).toEqual(expect.arrayContaining(['● 8A', '8B']));
    expect(labels(card(w, 'staff'))).not.toContain('Both');
    const id = (await w.rows<{ id: number }>('SELECT id FROM assignments'))[0].id;
    expect(text(await w.tap('staff', `sec:${id}:0`))).toContain('isn\'t available');
    expect(await tasks(w)).toHaveLength(1);
  });

  it('refuses a button for two tasks that are not one teacher\'s subject in both sections', async () => {
    const w = await phone('Farah Khan', 'Pooja Mishra', 'Anita Rao');
    // Farah's English for 8A and Pooja's Hindi for 8B, sent one by one.
    await w.say('staff', '/switch');
    await w.press('staff', 'Only Farah Khan');
    await w.say('staff', '8A: read chapter three');
    await w.press('staff', 'Send to students');
    await w.say('staff', '/switch');
    await w.press('staff', 'Only Pooja Mishra');
    await w.say('staff', '8B: read chapter three');
    await w.press('staff', 'Send to students');
    await w.say('staff', '/switch');
    await w.press('staff', 'Teacher / coordinator');
    const [english, hindi] = (await w.rows<{ id: number }>('SELECT id FROM assignments ORDER BY id')).map((r) => r.id);

    for (const data of [`pubs:${english},${hindi}`, `pluss:${english},${hindi}:1`, `discs:${english},${hindi}`, `secs:${english},${hindi}:0`, `pubs:${english},${english}`, `pubs:${english}`, 'pubs:0,-1', 'pubs:']) {
      expect(text(await w.tap('staff', data)), data).toContain('isn\'t available');
    }
    expect((await tasks(w)).every((t) => t.status === 'published')).toBe(true);

    // Anita sees neither task, whatever ids a button carries.
    const anita = await phone('Anita Rao');
    expect(text(await anita.tap('staff', `pubs:${english},${hindi}`))).toContain('isn\'t available');
  });

  it('on a phone holding both English and Hindi: Both needs the subject said, or Only <teacher>', async () => {
    const w = await phone('Farah Khan', 'Pooja Mishra');
    const [ask] = await w.say('staff', '8A and 8B: learn the poem');
    expect(ask.text).toContain('Each section gets its own task, so choose one.');
    expect(ask.text).toContain('To give both at once, name the subject (English or Hindi).');
    expect(labels(ask)).toEqual(['8A', '8B']);

    const [hindi] = await w.say('staff', '8A and 8B: hindi poem');
    expect(hindi.text).toContain('Draft for 8A + 8B · Hindi');
    const [english] = await w.say('staff', 'both sections: english poem');
    expect(english.text).toContain('Draft for 8A + 8B · English');

    await w.say('staff', '/switch');
    await w.press('staff', 'Only Farah Khan');
    const [chosen] = await w.say('staff', 'learn the grammar');
    expect(labels(chosen)).toEqual(['8A', '8B', 'Both']);
  });

  it('keeps the Both card to whole sections: students named means choosing one', async () => {
    const w = await phone('Farah Khan');
    w.model = (system, user) => {
      const reply = model(system, user) as any;
      return system.startsWith('You turn one Telegram message') ? { ...reply, student_names: ['Kabir', 'Aarav'] } : reply;
    };
    const [ask] = await w.say('staff', '8A and 8B: learn the poem, only Kabir and Aarav');
    expect(ask.text).toContain('Each section gets its own task, so choose one.');
    expect(labels(ask)).toEqual(['8A', '8B']);
    expect(text(await w.tap('staff', 'cls:0'))).toContain('isn\'t available');
    expect(await tasks(w)).toEqual([]);
  });
});

describe('who may send to both sections', () => {
  const grant = (displayName: string, subject: string | null, classId: number, className: string): TeachingGrant =>
    ({ classId, className, schoolId: 1, schoolName: 'Greenfield', timezone: 'Asia/Kolkata', subject, displayName });
  const principal = (...teaching: TeachingGrant[]) => ({ teaching, coordinatorOf: [], students: [], user: { id: 1 } }) as unknown as Principal;
  const farah = [grant('Farah Khan', 'English', 1, '8A'), grant('Farah Khan', 'English', 2, '8B')];
  const pooja = [grant('Pooja Mishra', 'Hindi', 1, '8A'), grant('Pooja Mishra', 'Hindi', 2, '8B')];
  const maths = [grant('Prakash Menon', 'Maths', 1, '8A'), grant('Anita Rao', 'Maths', 2, '8B')];

  it('is the same teacher with the same subject in two sections, and nobody else', () => {
    expect(sectionGroups(principal(...farah)).map((g) => [g.teacher, g.subject, g.sections.map((s) => s.className)])).toEqual([['Farah Khan', 'English', ['8A', '8B']]]);
    expect(bothSections(principal(...farah))?.subject).toBe('English');
    expect(bothSections(principal(...pooja))?.subject).toBe('Hindi');
    expect(bothSections(principal(grant('Anita Rao', 'Maths', 2, '8B')))).toBeNull();
    expect(bothSections(principal(...maths), 'Maths')).toBeNull(); // two teachers, one phone
    expect(bothSections(principal(grant('Farah Khan', 'English', 1, '8A'), grant('Farah Khan', 'Science', 2, '8B')))).toBeNull(); // two subjects
    expect(bothSections(principal(grant('Farah Khan', null, 1, '8A'), grant('Farah Khan', null, 2, '8B')))).toBeNull(); // no subject
  });

  it('goes by the subject when a phone holds several, and never to another subject because of a guess', () => {
    const both = principal(...farah, ...pooja, ...maths);
    expect(bothSections(both)).toBeNull(); // two groups and no subject: not guessed
    expect(bothSections(both, 'hindi')?.teacher).toBe('Pooja Mishra');
    expect(bothSections(both, 'English')?.teacher).toBe('Farah Khan');
    expect(bothSections(both, 'Maths')).toBeNull();
    // Her only group, for a subject the model made up: it is not one of hers, so her group stands.
    expect(bothSections(principal(...farah), 'Geography')?.subject).toBe('English');
    // Maths in both sections but Science in one: a task said to be Science is not Maths for both.
    const mixed = principal(grant('Rao', 'Maths', 1, '8A'), grant('Rao', 'Maths', 2, '8B'), grant('Rao', 'Science', 1, '8A'));
    expect(bothSections(mixed, 'Science')).toBeNull();
    expect(bothSections(mixed, 'Maths')?.subject).toBe('Maths');
  });
});
