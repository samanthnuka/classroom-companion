// Covering a subject nobody teaches: the coordinator ASKS a teacher of the same subject from another
// section, and nothing moves until that teacher accepts (pop-up in the app, or two buttons in the bot).
//
// What these tests protect: asking hands over nothing; accepting hands over the tasks, the alerts and the
// dashboard, and tells the section's students and the coordinator; only the teacher who was asked can
// answer; the first answer wins; and the students are told again when the cover ends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';

/** Greenfield: Meera; Anita (Maths 8B); Prakash (Maths 8A); Vikram (Science 8A); Aarav and Diya (8B), Kabir (8A) have joined. */
async function school() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  for (const who of ['meera', 'anita', 'prakash', 'vikram', 'aarav', 'diya', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'POST');
const schoolId = async (w: World) => (await w.rows<{ id: number }>('SELECT id FROM schools WHERE name = ?', GREEN))[0].id;
const classId = async (w: World, name: string) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, GREEN))[0].id;
const grant = async (w: World, name: string, className?: string) =>
  (await w.rows<{ id: number }>(
    `SELECT g.id FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.display_name = ? AND g.role = 'teacher' ${className ? 'AND c.name = ?' : ''} ORDER BY g.id`,
    ...(className ? [name, className] : [name]),
  ))[0].id;
const people = async (w: World) => (await w.api<any>('meera', `/coordinator/schools/${await schoolId(w)}/people`)).body;

let requests = 0;
async function task(w: World, who: string, className: string, title: string) {
  const r = await post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `req-${++requests}-${title}`,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
async function stuck(w: World, who: string, name: string) {
  const open = (await w.api<any>(who, `/student/${await studentId(w, name)}/work`)).body.todo[0];
  expect((await post(w, who, `/student/work/${open.workId}/action`, { action: 'block', note: 'I do not get question three' })).body.ok).toBe(true);
}

const ask = async (w: World, teacher = 'Prakash Menon', className = '8B') =>
  post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/covers`, { classId: await classId(w, className), subject: 'Maths', teacherId: await grant(w, teacher) });
const pending = async (w: World, who = 'prakash') => (await w.api<any>(who, '/covers/pending')).body.requests as any[];
const answer = async (w: World, who: string, accept: boolean, id?: number) =>
  post(w, who, `/covers/requests/${id ?? (await pending(w, who))[0].id}/${accept ? 'accept' : 'decline'}`);
const stuckAlerts = (w: World, who: string) => w.inbox(who).filter((m) => m.text.includes('is stuck on'));
const said = (w: World, who: string, part: string) => w.inbox(who).filter((m) => m.text.includes(part));

/** Anita (Maths 8B) has a task and is made inactive; Aarav is stuck on her task, and the alert waits. */
async function away() {
  const w = await school();
  await task(w, 'anita', '8B', 'Fractions');
  expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`)).status).toBe(200);
  await stuck(w, 'aarav', 'Aarav Sharma');
  await w.tick();
  return w;
}

describe('asking a teacher to cover', () => {
  it('moves nothing: no grant, no task, no alert, nothing said to the students', async () => {
    const w = await away();
    const r = await ask(w);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await w.tick();

    expect(await w.rows(`SELECT 1 FROM staff WHERE display_name = 'Prakash Menon' AND class_id = ?`, await classId(w, '8B'))).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className)).toEqual(['8A']);
    expect((await w.api<any>('prakash', '/teacher/assignments')).body.assignments).toEqual([]);
    expect(stuckAlerts(w, 'prakash')).toEqual([]);
    expect(said(w, 'aarav', 'a change for Maths')).toEqual([]);
    expect(said(w, 'diya', 'a change for Maths')).toEqual([]);
    // The subject still has nobody, and the gap card says who the answer is awaited from.
    expect((await people(w)).gaps).toMatchObject([{ className: '8B', subject: 'Maths', away: 'Anita Rao', request: { teacherName: 'Prakash Menon' } }]);
  });

  it('puts the question to that teacher in the bot, with two buttons, and in the app as a pop-up to answer', async () => {
    const w = await away();
    await ask(w);
    const msg = said(w, 'prakash', 'Can you cover Maths for 8B?').at(-1)!;
    expect(msg.text).toContain('Anita Rao is away');
    expect(msg.text).toContain('Nothing is yours until you accept');
    expect(msg.buttons.map((b) => b.text)).toEqual(expect.arrayContaining(['✅ Accept and take over', "✋ I can't"]));

    const [req] = await pending(w);
    expect(req).toMatchObject({ className: '8B', subject: 'Maths', teacherName: 'Prakash Menon', absent: 'Anita Rao', by: 'Meera', tasks: 1, waiting: 1 });
    expect(req.students).toBeGreaterThan(2);
    // Nobody else is asked anything.
    expect(await pending(w, 'anita')).toEqual([]);
    expect(await pending(w, 'vikram')).toEqual([]);
    expect(await pending(w, 'meera')).toEqual([]);
  });

  it('asking the same teacher again is not a second question', async () => {
    const w = await away();
    await ask(w);
    expect((await ask(w)).status).toBe(200);
    expect(await pending(w)).toHaveLength(1);
    expect(await w.rows(`SELECT id FROM cover_requests`)).toHaveLength(1);
    expect(said(w, 'prakash', 'Can you cover Maths')).toHaveLength(1);
  });

  it('is refused for a section that has a teacher, and for another subject', async () => {
    const w = await away();
    expect((await ask(w, 'Prakash Menon', '8A')).status).toBe(400);
    expect((await ask(w, 'Vikram Das')).status).toBe(400); // Science teacher, Maths section
    expect(await w.rows(`SELECT 1 FROM cover_requests`)).toEqual([]);
  });

  it('is open to the coordinator only', async () => {
    const w = await away();
    const body = { classId: await classId(w, '8B'), subject: 'Maths', teacherId: await grant(w, 'Prakash Menon') };
    for (const who of ['prakash', 'anita', 'aarav']) expect((await post(w, who, `/coordinator/schools/${await schoolId(w)}/covers`, body)).status).toBe(404);
    expect(await w.rows(`SELECT 1 FROM cover_requests`)).toEqual([]);
  });
});

describe('accepting', () => {
  it('hands the section over: the grant, the task, the waiting alert, and the students and coordinator are told', async () => {
    const w = await away();
    await ask(w);
    const r = await answer(w, 'prakash', true);
    expect(r.body).toMatchObject({ ok: true, result: 'ok', className: '8B', subject: 'Maths' });
    await w.tick();

    // His, now: the section, its task, and the alert that waited.
    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className).sort()).toEqual(['8A', '8B']);
    expect((await w.api<any>('prakash', '/teacher/assignments')).body.assignments.map((a: any) => a.title)).toEqual(['Fractions']);
    expect(stuckAlerts(w, 'prakash').map((m) => m.text)).toEqual([expect.stringContaining('Aarav Sharma')]);
    expect(await w.rows(`SELECT key FROM settings WHERE key LIKE 'cover:%'`)).toHaveLength(1);
    expect(await pending(w)).toEqual([]);

    // The section's students are told who has Maths, and for how long; the other section is not.
    for (const who of ['aarav', 'diya']) {
      const m = said(w, who, 'a change for Maths in 8B');
      expect(m).toHaveLength(1);
      expect(m[0].text).toContain('Anita Rao is away');
      expect(m[0].text).toContain('Prakash Menon will take Maths');
      expect(m[0].text).toContain('until Anita Rao is back');
      expect(m[0].text).toContain('homework stays exactly as it is');
    }
    expect(said(w, 'kabir', 'a change for Maths')).toEqual([]);
    // Meera hears it is done, with how many students were told.
    expect(said(w, 'meera', 'accepted Maths for 8B').at(-1)!.text).toContain('2 students have been told');
    expect((await people(w)).gaps).toEqual([]);
    expect(w.problems()).toEqual([]);
  });

  it('can be done from the bot button, and says so', async () => {
    const w = await away();
    await ask(w);
    await w.press('prakash', 'Accept and take over');
    expect(said(w, 'prakash', 'You now teach Maths for 8B')).toHaveLength(1);
    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className).sort()).toEqual(['8A', '8B']);
    expect(said(w, 'aarav', 'a change for Maths in 8B')).toHaveLength(1);
  });

  it('only once: the first answer wins and an old button or a second tap changes nothing', async () => {
    const w = await away();
    await ask(w);
    const id = (await pending(w))[0].id;
    expect((await answer(w, 'prakash', true, id)).body.result).toBe('ok');
    expect((await answer(w, 'prakash', true, id)).body).toMatchObject({ ok: false, result: 'closed' });
    expect((await answer(w, 'prakash', false, id)).body).toMatchObject({ ok: false, result: 'closed' });
    expect(await w.rows(`SELECT 1 FROM staff WHERE display_name = 'Prakash Menon' AND class_id = ?`, await classId(w, '8B'))).toHaveLength(1);
    expect(said(w, 'aarav', 'a change for Maths in 8B')).toHaveLength(1);
    await w.press('prakash', 'Accept and take over');
    expect(said(w, 'prakash', 'already been answered')).toHaveLength(1);
  });

  it('shows the section\'s teacher dashboard only after, never before', async () => {
    const w = await away();
    await ask(w);
    // Before: he cannot open the task or the roster of 8B.
    const assignmentId = (await w.rows<{ id: number }>('SELECT id FROM assignments'))[0].id;
    expect((await w.api<any>('prakash', `/teacher/assignments/${assignmentId}`)).status).toBe(404);
    await answer(w, 'prakash', true);
    expect((await w.api<any>('prakash', `/teacher/assignments/${assignmentId}`)).status).toBe(200);
  });
});

describe('declining, and who may answer', () => {
  it('a no changes nothing, tells the coordinator, and she can ask again', async () => {
    const w = await away();
    await ask(w);
    expect((await answer(w, 'prakash', false)).body.result).toBe('ok');
    await w.tick();

    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className)).toEqual(['8A']);
    expect(stuckAlerts(w, 'prakash')).toEqual([]);
    expect(said(w, 'aarav', 'a change for Maths')).toEqual([]);
    expect(said(w, 'meera', "can't take Maths for 8B")).toHaveLength(1);
    expect((await people(w)).gaps).toMatchObject([{ request: null, declined: { teacherName: 'Prakash Menon' } }]);
    expect((await ask(w)).status).toBe(200);
    expect(await pending(w)).toHaveLength(1);
  });

  it('can be said from the bot too', async () => {
    const w = await away();
    await ask(w);
    await w.press('prakash', "I can't");
    expect(said(w, 'prakash', 'Nothing has changed')).toHaveLength(1);
    expect(await pending(w)).toEqual([]);
  });

  it('only the teacher who was asked can answer: not the coordinator, not another teacher, not a student', async () => {
    const w = await away();
    await ask(w);
    const id = (await pending(w))[0].id;
    for (const who of ['meera', 'anita', 'vikram', 'aarav']) {
      expect((await answer(w, who, true, id)).status, who).toBe(404);
      expect((await answer(w, who, false, id)).status, who).toBe(404);
    }
    expect((await answer(w, 'prakash', true, 99999)).status).toBe(404);
    expect(await pending(w)).toHaveLength(1);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
    // And a button with someone else's id on it does nothing for the wrong person.
    await w.tap('vikram', `cvy:${id}`);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
  });

  it('can be taken back by the coordinator, and then cannot be accepted', async () => {
    const w = await away();
    await ask(w);
    const id = (await pending(w))[0].id;
    expect((await post(w, 'prakash', `/coordinator/covers/requests/${id}/withdraw`)).status).toBe(404);
    expect((await post(w, 'meera', `/coordinator/covers/requests/${id}/withdraw`)).status).toBe(200);
    expect(await pending(w)).toEqual([]);
    expect((await answer(w, 'prakash', true, id)).body.result).toBe('closed');
    expect((await post(w, 'meera', `/coordinator/covers/requests/${id}/withdraw`)).status).toBe(400);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
  });

  it('stops being needed when a teacher joins the section first', async () => {
    const w = await away();
    await ask(w);
    const id = (await pending(w))[0].id;
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${(await people(w)).inactiveTeachers[0].key}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    expect(await pending(w)).toEqual([]);
    expect((await answer(w, 'prakash', true, id)).body.result).toBe('not_needed');
    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className)).toEqual(['8A']);
    expect(said(w, 'aarav', 'a change for Maths')).toEqual([]);
  });
});

describe('when it ends, the students are told', () => {
  it('the teacher comes back', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${(await people(w)).inactiveTeachers[0].key}/activate`)).status).toBe(200);
    for (const who of ['aarav', 'diya']) {
      const m = said(w, who, 'is back and teaches Maths again');
      expect(m).toHaveLength(1);
      expect(m[0].text).toContain('Anita Rao is back and teaches Maths again');
      expect(m[0].text).toContain("Prakash Menon's cover is over");
    }
    expect(said(w, 'kabir', 'Maths in 8B')).toEqual([]);
  });

  it('a new teacher joins while the cover stands', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${(await people(w)).inactiveTeachers[0].key}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    const m = said(w, 'aarav', 'has joined as your new Maths teacher');
    expect(m).toHaveLength(1);
    expect(m[0].text).toContain('Nisha Menon has joined');
  });

  it('the coordinator ends it', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    expect((await post(w, 'meera', '/coordinator/covers/end', { teacherId: await grant(w, 'Prakash Menon', '8B') })).status).toBe(200);
    const m = said(w, 'aarav', 'no longer covers Maths');
    expect(m).toHaveLength(1);
    expect(m[0].text).toContain('Your school will tell you who takes it next');
  });

  it('the covering teacher is made inactive', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Prakash Menon', '8A')}/inactivate`)).status).toBe(200);
    expect(said(w, 'diya', 'no longer covers Maths')).toHaveLength(1);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
  });
});

describe('the row on People for a cover that stands', () => {
  // Meera reads "until Tue 15 Dec, or sooner if Anita Rao is back" and "...or Nisha Menon joins" off this row, in the words the students were given.
  const coverOf = async (w: World) => (await people(w)).teachers.find((t: any) => t.name === 'Prakash Menon').grants.find((g: any) => g.cover);

  it('says whose subject it is, and that the teacher being away is what ends it', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    expect(await coverOf(w)).toMatchObject({ className: '8B', subject: 'Maths', absent: 'Anita Rao', incoming: null, until: null });
  });

  it('also says who is coming when the departed teacher was replaced', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    await ask(w);
    await answer(w, 'prakash', true);
    expect(await coverOf(w)).toMatchObject({ className: '8B', subject: 'Maths', incoming: 'Nisha Menon' });
  });

  it('a section he teaches for himself is not a cover', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    const own = (await people(w)).teachers.find((t: any) => t.name === 'Prakash Menon').grants.find((g: any) => g.className === '8A');
    expect(own).toMatchObject({ cover: false, absent: null, incoming: null });
  });
});

describe('the gap card', () => {
  it('appears as soon as a teacher is away, even with no task open, and covers can be lined up', async () => {
    const w = await school();
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`)).status).toBe(200);
    const { gaps } = await people(w);
    expect(gaps).toMatchObject([{ className: '8B', subject: 'Maths', tasks: 0, waiting: 0, away: 'Anita Rao', candidates: [{ name: 'Prakash Menon' }] }]);
    expect((await ask(w)).status).toBe(200);
    expect((await answer(w, 'prakash', true)).body.result).toBe('ok');
    expect((await people(w)).gaps).toEqual([]);
  });

  it('names the teacher who is coming when the departed one was replaced', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    await ask(w);
    await answer(w, 'prakash', true);
    const m = said(w, 'aarav', 'a change for Maths in 8B')[0];
    expect(m.text).toContain('Your Maths teacher is not available');
    expect(m.text).toContain('until Nisha Menon joins');
  });
});
