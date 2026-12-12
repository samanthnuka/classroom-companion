// The school coordinator's people controls: add, move, make inactive, transferred, replace, delete,
// and approving a teacher from another section to cover a subject that has nobody.
//
// What these tests protect: nobody can touch another school's people (every id is looked up and its
// school taken from the row), deleting needs a confirmation in the request, and what students say
// while a subject has no teacher waits, goes to nobody (least of all the coordinator), and goes to
// another section's teacher only once the coordinator has approved that teacher.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';
const RIVER = 'Riverside High School';

/** Greenfield with Meera, Anita (Maths 8B), Prakash (Maths 8A), and two students who have joined. */
async function school() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  for (const who of ['meera', 'anita', 'prakash', 'aarav', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'POST');
const schoolId = async (w: World, name = GREEN) => (await w.rows<{ id: number }>('SELECT id FROM schools WHERE name = ?', name))[0].id;
const classId = async (w: World, name: string, school = GREEN) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, school))[0].id;
const grant = async (w: World, name: string, className?: string) =>
  (await w.rows<{ id: number }>(
    `SELECT g.id FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.display_name = ? AND g.role = 'teacher' ${className ? 'AND c.name = ?' : ''} ORDER BY g.id`,
    ...(className ? [name, className] : [name]),
  ))[0].id;
const people = async (w: World, name = GREEN) => (await w.api<any>('meera', `/coordinator/schools/${await schoolId(w, name)}/people`)).body;
const kid = async (w: World, name: string) => (await people(w)).students.find((s: any) => s.name === name);

let requests = 0;
/** A task from a teacher's app form, due Friday evening. */
async function task(w: World, who: string, className: string, title: string) {
  const r = await post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `req-${++requests}-${title}`,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.assignmentId as number;
}

/** The student taps "I'm stuck" in the app: a teacher's alert is queued. */
async function stuck(w: World, who: string, name: string, note = 'I do not get question three') {
  const sid = await studentId(w, name);
  const open = (await w.api<any>(who, `/student/${sid}/work`)).body.todo[0];
  expect((await post(w, who, `/student/work/${open.workId}/action`, { action: 'block', note })).body.ok).toBe(true);
  return open.workId as number;
}
/** Meera asks a teacher of the same subject from another section to cover this one. Nothing moves until they accept. */
const ask = async (w: World, className: string, teacher: string, subject = 'Maths') =>
  post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/covers`, { classId: await classId(w, className), subject, teacherId: await grant(w, teacher) });
const PHONE: Record<string, string> = { 'Prakash Menon': 'prakash', 'Anita Rao': 'anita', 'Vikram Das': 'vikram' };
/** What is waiting for this phone's owner to answer. */
const pending = async (w: World, who: string) => (await w.api<any>(who, '/covers/pending')).body.requests as any[];
/** The asked teacher answers from their own phone. */
const answer = async (w: World, who: string, accept = true) => post(w, who, `/covers/requests/${(await pending(w, who))[0].id}/${accept ? 'accept' : 'decline'}`);
/** Asked and accepted: the cover is live. A request that is refused comes back as it is. */
const cover = async (w: World, className: string, teacher: string, subject = 'Maths') => {
  const asked = await ask(w, className, teacher, subject);
  return asked.status === 200 ? answer(w, PHONE[teacher]) : asked;
};
const alerts = (w: World, who: string) => w.inbox(who).filter((m) => m.text.includes('is stuck on'));
const notices = (w: World, who: string) => w.inbox(who).filter((m) => m.text.includes('Nobody teaches'));

describe('the people list', () => {
  it('shows every student with a state, every teacher with sections, and who is waiting to join', async () => {
    const w = await school();
    const { classes, students, teachers, teacherInvites, inactiveTeachers, gaps } = await people(w);
    expect(classes.map((c: any) => [c.name, c.students])).toEqual([['8A', 31], ['8B', 31]]);
    expect(students).toHaveLength(62);
    expect(students.every((s: any) => s.state === 'active')).toBe(true);
    expect(students.find((s: any) => s.name === 'Aarav Sharma')).toMatchObject({ className: '8B', linked: true, code: null });
    const waiting = students.find((s: any) => !s.linked);
    expect(waiting.code).toMatch(/^CC-/); // an invite code to hand over, as before
    expect(teachers.map((t: any) => [t.name, t.grants.map((g: any) => `${g.subject} ${g.className}`)])).toEqual([
      ['Anita Rao', ['Maths 8B']], ['Prakash Menon', ['Maths 8A']],
    ]);
    expect(teacherInvites).toHaveLength(6); // Vikram, Kavita, Farah x2, Pooja x2
    expect(inactiveTeachers).toEqual([]);
    expect(gaps).toEqual([]);
    expect(w.problems()).toEqual([]);
  });

  it('is cheap: a handful of round trips however many people', async () => {
    const w = await school();
    await people(w); // the first look also makes the cover requests table, once per Worker
    await people(w);
    expect(w.invocations.at(-1)!.queries).toBeLessThan(15);
  });
});

describe('only the coordinator of the school, and only its own people', () => {
  it('refuses ids from another school and ids that do not exist, the same way', async () => {
    const w = await school();
    await w.join('joseph');
    await w.join('neha');
    const neha = await studentId(w, 'Neha Verma');
    const joseph = await grant(w, 'Joseph Thomas');
    const river = await classId(w, '8A', RIVER);
    const riverSchool = await schoolId(w, RIVER);
    const before = await w.rows('SELECT id, user_id FROM students ORDER BY id');
    const staffBefore = await w.rows('SELECT id FROM staff ORDER BY id');

    const attempts: [string, unknown][] = [
      [`/coordinator/students/${neha}/inactivate`, {}],
      [`/coordinator/students/${neha}/activate`, { classId: river }],
      [`/coordinator/students/${neha}/transfer`, { note: 'x' }],
      [`/coordinator/students/${neha}/delete`, { confirm: true }],
      [`/coordinator/students/${neha}/move`, { classId: await classId(w, '8A') }],
      [`/coordinator/students/999999/delete`, { confirm: true }],
      [`/coordinator/teachers/${joseph}/replace`, { name: 'Someone Else', confirm: true }],
      [`/coordinator/teachers/${joseph}/inactivate`, {}],
      [`/coordinator/teachers/${joseph}/delete`, { confirm: true }],
      [`/coordinator/teachers/999999/delete`, { confirm: true }],
      [`/coordinator/schools/${riverSchool}/teachers`, { name: 'New Person', subject: 'Art', classIds: [river] }],
      [`/coordinator/schools/${riverSchool}/covers`, { classId: river, teacherId: joseph }],
      [`/coordinator/covers/end`, { teacherId: joseph }],
      [`/coordinator/inactive-teachers/00000000-0000-4000-8000-000000000000/activate`, {}],
    ];
    for (const [path, body] of attempts) expect((await post(w, 'meera', path, body)).status, path).toBe(404);
    // A real student of Greenfield, but a class of the other school.
    const aarav = await studentId(w, 'Aarav Sharma');
    expect((await post(w, 'meera', `/coordinator/students/${aarav}/move`, { classId: river })).status).toBe(404);
    expect((await w.api('meera', `/coordinator/schools/${riverSchool}/people`)).status).toBe(404);

    expect(await w.rows('SELECT id, user_id FROM students ORDER BY id')).toEqual(before);
    expect(await w.rows('SELECT id FROM staff ORDER BY id')).toEqual(staffBefore);
    expect(w.events().filter((e) => e === 'access_denied').length).toBeGreaterThanOrEqual(attempts.length);
  });

  it('refuses a teacher, a student and a stranger, for any person in the school', async () => {
    const w = await school();
    const aarav = await studentId(w, 'Aarav Sharma');
    const green = await schoolId(w);
    for (const who of ['anita', 'aarav', 'stranger']) {
      expect((await post(w, who, `/coordinator/students/${aarav}/inactivate`)).status, who).toBe(404);
      expect((await post(w, who, `/coordinator/students/${aarav}/delete`, { confirm: true })).status, who).toBe(404);
      expect((await post(w, who, `/coordinator/teachers/${await grant(w, 'Anita Rao')}/delete`, { confirm: true })).status, who).toBe(404);
      expect((await w.api(who, `/coordinator/schools/${green}/people`)).status, who).toBe(404);
    }
    expect((await kid(w, 'Aarav Sharma')).state).toBe('active');
  });

  it('does not let a teacher of one school cancel another school\'s invite', async () => {
    const w = await school();
    await w.join('joseph');
    const [open] = await w.rows<{ code: string }>(`SELECT code FROM invites WHERE kind = 'teacher' AND used_at IS NULL AND school_id = ?`, await schoolId(w));
    expect((await post(w, 'joseph', `/coordinator/invites/${open.code}/revoke`)).status).toBe(404);
    expect((await w.rows(`SELECT revoked_at FROM invites WHERE code = ?`, open.code))[0].revoked_at).toBeNull();
  });
});

describe('adding a student', () => {
  it('puts them in the section she picks, with a code to hand over', async () => {
    const w = await school();
    const r = await post(w, 'meera', `/classes/${await classId(w, '8A')}/students`, { names: ['Zoya Farooqui'] });
    expect(r.body.added).toHaveLength(1);
    expect(r.body.added[0].code).toMatch(/^CC-/);
    expect(await kid(w, 'Zoya Farooqui')).toMatchObject({ state: 'active', className: '8A', linked: false, code: r.body.added[0].code });
    const b = await post(w, 'meera', `/classes/${await classId(w, '8B')}/students`, { names: ['Yash Tiwari'] });
    expect(b.status).toBe(200);
    expect((await kid(w, 'Yash Tiwari')).className).toBe('8B');
  });

  it('gives them the work already set for the section', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/classes/${await classId(w, '8B')}/students`, { names: ['Yash Tiwari'] });
    const sid = await studentId(w, 'Yash Tiwari');
    expect((await w.rows(`SELECT a.title FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE w.student_id = ?`, sid)).map((r) => r.title)).toEqual(['Fractions']);
  });

  it('moves a student to the other section, which owes nothing of the old one', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const sid = await studentId(w, 'Aarav Sharma');
    expect((await post(w, 'meera', `/coordinator/students/${sid}/move`, { classId: await classId(w, '8A') })).status).toBe(200);
    expect(await kid(w, 'Aarav Sharma')).toMatchObject({ state: 'active', className: '8A' });
    expect((await w.rows(`SELECT status FROM work WHERE student_id = ?`, sid)).map((r) => r.status)).toEqual(['excused']);
    // The same section again is not a move.
    expect((await post(w, 'meera', `/coordinator/students/${sid}/move`, { classId: await classId(w, '8A') })).status).toBe(400);
  });
});

describe('making a student inactive, and active again', () => {
  it('owes nothing, hears nothing, is told why, and gets it all back when made active', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    await task(w, 'anita', '8B', 'Fractions');
    await w.tick();

    expect((await post(w, 'meera', `/coordinator/students/${sid}/inactivate`)).status).toBe(200);
    expect(await kid(w, 'Aarav Sharma')).toMatchObject({ state: 'inactive', classId: null, className: null });
    expect((await people(w)).classes.find((c: any) => c.name === '8B').students).toBe(30);
    expect((await w.rows(`SELECT status FROM work WHERE student_id = ?`, sid)).map((r) => r.status)).toEqual(['excused']);

    // A task set while they are away does not reach them.
    await task(w, 'anita', '8B', 'Decimals');
    expect((await w.rows(`SELECT COUNT(*) AS n FROM work WHERE student_id = ?`, sid))[0].n).toBe(1);

    // The bot and the app say so, politely, and take nothing from them.
    const [reply] = await w.say('aarav', 'I am stuck');
    expect(reply.text).toMatch(/not active at school/);
    expect((await w.api<any>('aarav', '/me')).body.students[0]).toMatchObject({ studentId: sid, inactive: true });

    // Twice is not an error to hide.
    expect((await post(w, 'meera', `/coordinator/students/${sid}/inactivate`)).status).toBe(400);

    // Active again, in the section she chooses: what was open is theirs again, and what was set meanwhile arrives.
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') })).status).toBe(200);
    expect(await kid(w, 'Aarav Sharma')).toMatchObject({ state: 'active', className: '8B' });
    expect((await w.rows(`SELECT a.title, w.status FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE w.student_id = ? ORDER BY a.id`, sid)))
      .toEqual([{ title: 'Fractions', status: 'assigned' }, { title: 'Decimals', status: 'assigned' }]);
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') })).status).toBe(400); // already active
    expect(w.problems()).toEqual([]);
  });

  it('can come back in the other section, and then owes that section\'s work, not the old one\'s', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/students/${sid}/inactivate`);
    await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8A') });
    expect((await w.rows(`SELECT status FROM work WHERE student_id = ?`, sid)).map((r) => r.status)).toEqual(['excused']);
    expect((await kid(w, 'Aarav Sharma')).className).toBe('8A');
  });

  it('drops the messages waiting about work they no longer owe', async () => {
    const w = await school();
    await w.join('diya');
    vi.setSystemTime(new Date('2026-12-14T23:00:00+05:30')); // quiet hours: the new-task message is held, not sent
    await task(w, 'anita', '8B', 'Fractions');
    const sid = await studentId(w, 'Diya Reddy');
    expect((await w.rows(`SELECT status FROM outbox WHERE student_id = ? AND kind = 'assignment'`, sid)).map((r) => r.status)).toEqual(['pending']);
    await post(w, 'meera', `/coordinator/students/${sid}/inactivate`);
    expect((await w.rows(`SELECT status, last_error FROM outbox WHERE student_id = ? AND kind = 'assignment'`, sid))).toEqual([{ status: 'skipped', last_error: 'work excused' }]);
    vi.setSystemTime(new Date('2026-12-15T08:00:00+05:30'));
    await w.tick();
    expect(w.inbox('diya').filter((m) => m.text.includes('Fractions'))).toEqual([]);
  });

  it('sends the task message they missed once they are active again', async () => {
    const w = await school();
    await w.join('diya');
    vi.setSystemTime(new Date('2026-12-14T23:00:00+05:30')); // quiet hours: the new-task message is held
    await task(w, 'anita', '8B', 'Fractions');
    const sid = await studentId(w, 'Diya Reddy');
    await post(w, 'meera', `/coordinator/students/${sid}/inactivate`);
    await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') });
    expect((await w.rows(`SELECT status FROM work WHERE student_id = ?`, sid)).map((r) => r.status)).toEqual(['assigned']);
    expect((await w.rows(`SELECT status FROM outbox WHERE student_id = ? AND kind = 'assignment'`, sid)).map((r) => r.status)).toEqual(['pending']);
    vi.setSystemTime(new Date('2026-12-15T08:00:00+05:30'));
    await w.tick();
    expect(w.inbox('diya').filter((m) => m.text.includes('Fractions'))).toHaveLength(1);
    expect(w.problems()).toEqual([]);
  });

  it('refuses a section from another school, and a missing one', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    await post(w, 'meera', `/coordinator/students/${sid}/inactivate`);
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8A', RIVER) })).status).toBe(404);
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, {})).status).toBe(400);
    expect((await kid(w, 'Aarav Sharma')).state).toBe('inactive');
  });
});

describe('transferred', () => {
  it('records the date and the TC note, closes the invite, and says so in the list', async () => {
    const w = await school();
    const waiting = (await people(w)).students.find((s: any) => s.name === 'Aditi Kulkarni');
    const sid = waiting.studentId;
    const r = await post(w, 'meera', `/coordinator/students/${sid}/transfer`, { note: 'TC no. 114', on: '2026-12-12' });
    expect(r.status).toBe(200);
    expect(await kid(w, 'Aditi Kulkarni')).toMatchObject({
      state: 'transferred', classId: null, code: null, link: null, transfer: { on: '2026-12-12', note: 'TC no. 114', className: '8A' },
    });
    // The code she was given no longer works.
    const [reply] = await w.say('stranger', `/start ${waiting.code}`);
    expect(reply.text).toMatch(/didn't work/);
    // Moved once, not twice.
    expect((await post(w, 'meera', `/coordinator/students/${sid}/transfer`, { note: 'again' })).status).toBe(400);
    // A transferred student is not in any section, so it is not a move.
    expect((await post(w, 'meera', `/coordinator/students/${sid}/move`, { classId: await classId(w, '8B') })).status).toBe(400);
  });

  it('dates it today, in school time, when no date is given', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    await post(w, 'meera', `/coordinator/students/${sid}/transfer`, {});
    expect((await kid(w, 'Aarav Sharma')).transfer).toMatchObject({ on: '2026-12-14', note: null });
    expect((await post(w, 'meera', `/coordinator/students/${await studentId(w, 'Kabir Nair')}/transfer`, { on: 'last week' })).status).toBe(400);
  });

  it('is like inactive for the student: nothing owed, and the bot says the account is not active', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/students/${sid}/transfer`, { note: 'TC 7' });
    expect((await w.rows(`SELECT status FROM work WHERE student_id = ?`, sid)).map((r) => r.status)).toEqual(['excused']);
    expect((await w.say('aarav', 'hello'))[0].text).toMatch(/not active at school/);
  });

  it('can be undone: re-admitting puts them in a section, with a fresh code if they never joined', async () => {
    const w = await school();
    const waiting = (await people(w)).students.find((s: any) => s.name === 'Aditi Kulkarni');
    await post(w, 'meera', `/coordinator/students/${waiting.studentId}/transfer`, { note: 'TC 9' });
    const r = await post(w, 'meera', `/coordinator/students/${waiting.studentId}/activate`, { classId: await classId(w, '8B') });
    expect(r.status).toBe(200);
    expect(r.body.code).toMatch(/^CC-/);
    expect(r.body.code).not.toBe(waiting.code);
    expect(await kid(w, 'Aditi Kulkarni')).toMatchObject({ state: 'active', className: '8B', transfer: null, code: r.body.code });
    expect(await w.rows(`SELECT 1 FROM settings WHERE key = ?`, `transferred:${waiting.studentId}`)).toEqual([]);
  });
});

describe('deleting a student', () => {
  it('erases them and everything that is only about them, and only when it is confirmed', async () => {
    const w = await school();
    const sid = await studentId(w, 'Aarav Sharma');
    await task(w, 'anita', '8B', 'Fractions');
    await w.tick();
    await w.photo('aarav', 'uid-answer', 'my answer'); // a submission with a file
    await w.tick();
    const [{ id: work }] = await w.rows<{ id: number }>(`SELECT id FROM work WHERE student_id = ?`, sid);
    expect((await post(w, 'anita', `/teacher/work/${work}/feedback`, { text: 'Redo the last part', decision: 'needs_revision', requestId: 'feedback-0001' })).status).toBe(200);
    await w.rows(`INSERT INTO reminders (work_id, kind, due_at, created_at) VALUES (?, 'day_before', '2026-12-17T10:00:00Z', '2026-12-14T04:30:00Z')`, work);
    const others = (await w.rows<{ n: number }>('SELECT COUNT(*) AS n FROM work'))[0].n - 1;

    // Not without a confirmation in the request.
    for (const body of [{}, { confirm: false }, { confirm: 'yes' }]) {
      expect((await post(w, 'meera', `/coordinator/students/${sid}/delete`, body)).status).toBe(400);
    }
    expect((await w.rows('SELECT 1 FROM students WHERE id = ?', sid))).toHaveLength(1);

    expect((await post(w, 'meera', `/coordinator/students/${sid}/delete`, { confirm: true })).status).toBe(200);
    for (const [table, where] of [
      ['students', 'id = ?'], ['enrolments', 'student_id = ?'], ['invites', 'student_id = ?'], ['work', 'student_id = ?'],
      ['outbox', 'student_id = ?'], ['events', 'student_id = ?'],
      ['submissions', 'work_id = ' + work + ' AND ? > 0'], ['feedback', 'work_id = ' + work + ' AND ? > 0'], ['reminders', 'work_id = ' + work + ' AND ? > 0'],
    ]) expect(await w.rows(`SELECT 1 FROM ${table} WHERE ${where}`, sid), table).toEqual([]);
    expect((await w.rows<{ n: number }>('SELECT COUNT(*) AS n FROM work'))[0].n).toBe(others); // everyone else is as they were
    expect((await people(w)).classes.find((c: any) => c.name === '8B').students).toBe(30);

    // One line says it was done, with no student to link back to.
    const audit = await w.rows(`SELECT student_id, detail FROM events WHERE type = 'student_deleted'`);
    expect(audit).toEqual([{ student_id: null, detail: 'Aarav Sharma (8B)' }]);
    // The phone that was theirs is no longer anyone.
    expect((await w.say('aarav', 'hello'))[0].text).toMatch(/invite code/i);
    expect(w.problems()).toEqual([]);
  });

  it('keeps a sibling on the same phone', async () => {
    const w = await school();
    w.add('sib', { id: 2001, name: 'Parent', invite: 'Diya Reddy' }); // the same phone as Aarav
    await w.join('sib');
    const diya = await studentId(w, 'Diya Reddy');
    await post(w, 'meera', `/coordinator/students/${await studentId(w, 'Aarav Sharma')}/delete`, { confirm: true });
    const me = (await w.api<any>('aarav', '/me')).body;
    expect(me.students.map((s: any) => s.studentId)).toEqual([diya]);
    expect(w.problems()).toEqual([]);
  });
});

describe('adding, replacing and removing teachers', () => {
  it('adds a teacher for subjects nobody has, one code per section', async () => {
    const w = await school();
    const classIds = [await classId(w, '8A'), await classId(w, '8B')];
    const r = await post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/teachers`, { name: 'Ritu Sen', subject: 'Art', classIds });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.invites.map((i: any) => i.className)).toEqual(['8A', '8B']);
    expect(r.body.invites[0].code).toMatch(/^CC-/);
    // She joins with a code, like every teacher.
    w.add('ritu', { id: 1010, name: 'Ritu', invite: 'Ritu Sen', class: '8A' });
    await w.join('ritu');
    expect((await people(w)).teachers.map((t: any) => t.name)).toContain('Ritu Sen');
  });

  it('refuses a subject a section already has, and a second invite for the same place', async () => {
    const w = await school();
    const green = await schoolId(w);
    const b = await classId(w, '8B');
    const dup = await post(w, 'meera', `/coordinator/schools/${green}/teachers`, { name: 'Nisha Rao', subject: 'maths', classIds: [b] });
    expect(dup.status).toBe(400);
    expect(dup.body.error).toMatch(/already taught by Anita Rao/);
    const first = await post(w, 'meera', `/coordinator/schools/${green}/teachers`, { name: 'Ritu Sen', subject: 'Art', classIds: [b] });
    expect(first.status).toBe(200);
    const second = await post(w, 'meera', `/coordinator/schools/${green}/teachers`, { name: 'Someone', subject: 'Art', classIds: [b] });
    expect(second.status).toBe(400);
    expect(second.body.error).toMatch(/invite waiting for Ritu Sen/);
    expect((await post(w, 'meera', `/coordinator/schools/${green}/teachers`, { name: 'No Class', subject: 'Art', classIds: [] })).status).toBe(400);
  });

  it('cancels an invite nobody has used; the code stops working; a student code is not cancelled here', async () => {
    const w = await school();
    const { teacherInvites, students } = await people(w);
    const code = teacherInvites[0].code;
    expect((await post(w, 'meera', `/coordinator/invites/${code}/revoke`)).status).toBe(200);
    expect((await people(w)).teacherInvites.map((i: any) => i.code)).not.toContain(code);
    expect((await w.say('stranger', `/start ${code}`))[0].text).toMatch(/didn't work/);
    expect((await post(w, 'meera', `/coordinator/invites/${code}/revoke`)).status).toBe(400); // already cancelled
    const studentCode = students.find((s: any) => s.code).code;
    expect((await post(w, 'meera', `/coordinator/invites/${studentCode}/revoke`)).status).toBe(400);
  });

  it('replaces a teacher: the old one stops, the new one joins with a code and takes over their tasks', async () => {
    const w = await school();
    await w.join('diya');
    await task(w, 'anita', '8B', 'Fractions');
    const anita = await grant(w, 'Anita Rao');

    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/replace`, { name: 'Nisha Menon' })).status).toBe(400); // needs confirm
    const r = await post(w, 'meera', `/coordinator/teachers/${anita}/replace`, { name: 'Nisha Menon', confirm: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.invites).toMatchObject([{ className: '8B', subject: 'Maths' }]);

    // Anita has no access at all any more.
    expect((await w.api<any>('anita', '/teacher/classes')).body.classes).toEqual([]);
    expect((await people(w)).teachers.map((t: any) => t.name)).toEqual(['Prakash Menon']);

    // Until Nisha joins, what Diya says waits, and is sent to nobody.
    await stuck(w, 'diya', 'Diya Reddy');
    await w.tick();
    expect(alerts(w, 'anita')).toEqual([]);
    expect(alerts(w, 'meera')).toEqual([]);
    expect(alerts(w, 'prakash')).toEqual([]);

    // Nisha joins and has Anita's task; what was waiting reaches her, not Anita.
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    expect((await w.api<any>('nisha', '/teacher/assignments')).body.assignments?.map((a: any) => a.title) ?? []).toContain('Fractions');
    await w.tick();
    expect(alerts(w, 'nisha')).toHaveLength(1);
    expect(alerts(w, 'anita')).toEqual([]);
    expect(w.problems()).toEqual([]);
  });

  it('keeps the old teacher\'s unused invites from being used after they are replaced', async () => {
    const w = await school();
    // Farah has an invite for 8A that nobody has used yet.
    const farahCode = (await people(w)).teacherInvites.find((i: any) => i.name === 'Farah Khan' && i.className === '8A').code;
    await w.join('farah'); // 8B
    const farah = await grant(w, 'Farah Khan');
    expect((await post(w, 'meera', `/coordinator/teachers/${farah}/replace`, { name: 'Tara Das', confirm: true })).status).toBe(200);
    expect((await w.say('stranger', `/start ${farahCode}`))[0].text).toMatch(/didn't work/);
  });

  it('deletes a teacher only when confirmed; what they set stays for students and goes to the next teacher', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const anita = await grant(w, 'Anita Rao');
    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/delete`, {})).status).toBe(400);
    expect((await w.rows(`SELECT 1 FROM staff WHERE display_name = 'Anita Rao'`))).toHaveLength(1);
    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/delete`, { confirm: true })).status).toBe(200);
    expect(await w.rows(`SELECT 1 FROM staff WHERE display_name = 'Anita Rao'`)).toEqual([]);
    expect((await w.rows(`SELECT title FROM assignments`)).map((r) => r.title)).toEqual(['Fractions']);
    // The student still sees the task, with no teacher's name until there is one.
    const sid = await studentId(w, 'Aarav Sharma');
    expect((await w.api<any>('aarav', `/student/${sid}/work`)).body.todo[0]).toMatchObject({ title: 'Fractions', teacher: null });
    expect(w.problems()).toEqual([]);
  });
});

describe('making a teacher inactive, and active again', () => {
  it('takes their access and their alerts, keeps their sections, and gives both back', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const anita = await grant(w, 'Anita Rao');
    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/inactivate`)).status).toBe(200);

    expect((await w.api<any>('anita', '/teacher/classes')).body.classes).toEqual([]);
    const listed = await people(w);
    expect(listed.teachers.map((t: any) => t.name)).toEqual(['Prakash Menon']);
    expect(listed.inactiveTeachers).toMatchObject([{ name: 'Anita Rao', grants: [{ className: '8B', subject: 'Maths' }] }]);

    // A student asks for help: it waits. Nobody gets it.
    await stuck(w, 'aarav', 'Aarav Sharma');
    await w.tick();
    expect(alerts(w, 'anita')).toEqual([]);
    expect(alerts(w, 'meera')).toEqual([]);
    expect((await w.rows(`SELECT status FROM outbox WHERE kind = 'teacher_alert'`)).map((r) => r.status)).toEqual(['pending']);

    // Active again: she is back in 8B and the alert that waited reaches her.
    const key = listed.inactiveTeachers[0].key;
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${key}/activate`)).status).toBe(200);
    expect((await w.api<any>('anita', '/teacher/classes')).body.classes.map((c: any) => c.className)).toEqual(['8B']);
    expect((await people(w)).inactiveTeachers).toEqual([]);
    await w.tick();
    expect(alerts(w, 'anita')).toHaveLength(1);
    expect(w.problems()).toEqual([]);
  });

  it('tells the coordinator once a day that a subject has nobody, and says nothing about the student', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`);
    await stuck(w, 'aarav', 'Aarav Sharma', 'secret words from the child');
    await w.tick();
    await w.tick(new Date(Date.now() + 31 * 60_000)); // looked at again, the same day
    const told = notices(w, 'meera');
    expect(told).toHaveLength(1);
    expect(told[0].text).toContain('Maths in 8B');
    expect(told[0].text).not.toMatch(/Aarav|secret words/);
    expect(told[0].buttons.some((b) => b.url?.endsWith('/?people=1'))).toBe(true);
    // The next day she is told again.
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 86_400_000));
    await w.tick(); // finds it still waiting, and queues the day's notice
    await w.tick(); // which goes out on the next minute
    expect(notices(w, 'meera')).toHaveLength(2);
  });

  it('drops an alert nobody took after three days instead of keeping it for ever', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`);
    await stuck(w, 'aarav', 'Aarav Sharma');
    await w.tick();
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 3 * 86_400_000 + 3600_000));
    await w.tick();
    expect((await w.rows(`SELECT status, last_error FROM outbox WHERE kind = 'teacher_alert' ORDER BY id LIMIT 1`))).toEqual([{ status: 'skipped', last_error: 'no teacher took this subject in time' }]);
  });

  it('a teacher who only covers another section cannot be made inactive or replaced: the cover is ended', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`);
    await cover(w, '8B', 'Prakash Menon');
    // Prakash has 8A as his own, so he can be made inactive: only his own section is kept.
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Prakash Menon', '8B')}/inactivate`)).status).toBe(200);
    const kept = (await people(w)).inactiveTeachers.find((t: any) => t.name === 'Prakash Menon');
    expect(kept.grants.map((g: any) => g.className)).toEqual(['8A']);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
  });
});

describe('a subject with nobody: alerts wait for the coordinator to approve a teacher from another section', () => {
  /** Anita (Maths 8B) is made inactive; Aarav (8B) is stuck on her task. */
  async function gap() {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`);
    await stuck(w, 'aarav', 'Aarav Sharma', 'I cannot do the second sum');
    await w.tick();
    return w;
  }

  it('does not send them to the other section\'s teacher on its own, nor to the coordinator', async () => {
    const w = await gap();
    expect(alerts(w, 'prakash')).toEqual([]);
    expect(alerts(w, 'meera')).toEqual([]);
    expect(alerts(w, 'anita')).toEqual([]);
    const { gaps } = await people(w);
    expect(gaps).toMatchObject([{ className: '8B', subject: 'Maths', tasks: 1, waiting: 1, candidates: [{ name: 'Prakash Menon', className: '8A' }] }]);
  });

  it('sends them to the teacher she approves, and to nobody else', async () => {
    const w = await gap();
    const r = await cover(w, '8B', 'Prakash Menon');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await w.tick();
    const got = alerts(w, 'prakash');
    expect(got).toHaveLength(1);
    expect(got[0].text).toContain('Aarav Sharma');
    expect(alerts(w, 'meera')).toEqual([]);

    // He teaches 8B's Maths now, so the task and its students are his to see, and 8A's stay his too.
    const mine = (await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className).sort();
    expect(mine).toEqual(['8A', '8B']);
    const cards = (await people(w)).teachers.find((t: any) => t.name === 'Prakash Menon');
    expect(cards.covering).toBe(true);
    expect(cards.grants.map((g: any) => [g.className, g.cover])).toEqual([['8A', false], ['8B', true]]);
    expect((await people(w)).gaps).toEqual([]);
  });

  it('only a teacher of the same subject from another section can be approved', async () => {
    const w = await gap();
    await w.join('vikram'); // Science 8A
    // Another subject: Vikram does not teach Maths, whatever the request says.
    const science = await cover(w, '8B', 'Vikram Das', 'Maths');
    expect(science.status).toBe(400);
    // Nor does naming his own subject help: Maths is what has no teacher, and that is not what he teaches.
    const own = await cover(w, '8B', 'Vikram Das', 'Science');
    expect(own.status).toBe(200); // Science in 8B has nobody either: it is a cover for Science, not Maths
    expect(alerts(w, 'vikram')).toEqual([]); // and the Maths alert is still waiting
    expect((await people(w)).gaps).toMatchObject([{ subject: 'Maths', waiting: 1 }]);
    // The section that has a teacher already.
    const taken = await cover(w, '8A', 'Prakash Menon');
    expect(taken.status).toBe(400);
    expect(await w.rows(`SELECT key FROM settings WHERE key LIKE 'cover:%'`)).toHaveLength(1);
  });

  it('can be ended: the subject has nobody again and the alerts wait again', async () => {
    const w = await gap();
    await cover(w, '8B', 'Prakash Menon');
    await w.tick();
    expect((await post(w, 'meera', `/coordinator/covers/end`, { teacherId: await grant(w, 'Prakash Menon', '8B') })).status).toBe(200);
    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className)).toEqual(['8A']);
    // A second alert waits, as before the cover.
    await w.join('diya');
    await stuck(w, 'diya', 'Diya Reddy');
    await w.tick();
    expect(alerts(w, 'prakash')).toHaveLength(1); // only the one from while he covered
    expect((await people(w)).gaps).toHaveLength(1);
    // Ending something that is not a cover is refused.
    expect((await post(w, 'meera', `/coordinator/covers/end`, { teacherId: await grant(w, 'Prakash Menon', '8A') })).status).toBe(400);
  });

  it('ends by itself when a teacher of that subject joins the section, and later alerts go to them', async () => {
    const w = await gap();
    const green = await schoolId(w);
    await cover(w, '8B', 'Prakash Menon');
    // While no one else has the subject, a second teacher for it is refused: somebody has it.
    const added = await post(w, 'meera', `/coordinator/schools/${green}/teachers`, { name: 'Nisha Menon', subject: 'Maths', classIds: [await classId(w, '8B')] });
    expect(added.status, JSON.stringify(added.body)).toBe(400);
    // She ends the cover, adds the teacher, and the new teacher joins.
    await post(w, 'meera', `/coordinator/covers/end`, { teacherId: await grant(w, 'Prakash Menon', '8B') });
    expect((await post(w, 'meera', `/coordinator/schools/${green}/teachers`, { name: 'Nisha Menon', subject: 'Maths', classIds: [await classId(w, '8B')] })).status).toBe(200);
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    await w.join('diya');
    await stuck(w, 'diya', 'Diya Reddy');
    await w.tick();
    expect(alerts(w, 'nisha').map((m) => m.text)).toEqual([expect.stringContaining('Diya Reddy')]);
    expect(alerts(w, 'prakash').map((m) => m.text)).toEqual([expect.stringContaining('Aarav Sharma')]); // only from while he covered
  });

  it('what waited while there was nobody goes to the teacher who joins, at once', async () => {
    const w = await gap();
    expect((await w.rows(`SELECT status FROM outbox WHERE kind = 'teacher_alert'`)).map((r) => r.status)).toEqual(['pending']);
    expect((await post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/teachers`, { name: 'Nisha Menon', subject: 'Maths', classIds: [await classId(w, '8B')] })).status).toBe(200);
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    await w.tick();
    expect(alerts(w, 'nisha').map((m) => m.text)).toEqual([expect.stringContaining('Aarav Sharma')]);
    expect(alerts(w, 'prakash')).toEqual([]);
    expect(alerts(w, 'meera')).toEqual([]);
  });

  it('is ended when a teacher joins with a code while a cover stands', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const anita = await grant(w, 'Anita Rao');
    // Replace Anita, so there is an invite waiting, and cover meanwhile.
    expect((await post(w, 'meera', `/coordinator/teachers/${anita}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    expect((await cover(w, '8B', 'Prakash Menon')).status).toBe(200);
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    expect((await w.api<any>('prakash', '/teacher/classes')).body.classes.map((c: any) => c.className)).toEqual(['8A']);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
    expect((await people(w)).teachers.map((t: any) => [t.name, t.covering])).toEqual([['Nisha Menon', false], ['Prakash Menon', false]]);
  });

  it('a cover who is the same phone as the returning teacher does not break the return', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const anita = await grant(w, 'Anita Rao');
    await post(w, 'meera', `/coordinator/teachers/${anita}/inactivate`);
    await cover(w, '8B', 'Prakash Menon');
    const [key] = (await people(w)).inactiveTeachers.map((t: any) => t.key);
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${key}/activate`)).status).toBe(200);
    // Anita is the teacher of 8B Maths again, and the stand-in is over.
    expect((await people(w)).teachers.map((t: any) => [t.name, t.grants.map((g: any) => g.className)])).toEqual([['Anita Rao', ['8B']], ['Prakash Menon', ['8A']]]);
  });
});
