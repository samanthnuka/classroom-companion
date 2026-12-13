// What a teacher sees of a student, what the coordinator sees of a student and of a teacher, and what the student keeps.
//
// What these tests protect: a teacher reads only the students of the sections they teach, and only the tasks they
// set; the coordinator reads her own school, every subject, read-only, and each look is logged (once an hour);
// nobody reads another school; the lists behind the home numbers match the numbers; a student keeps a line in a log
// for finished work, with the teacher's words for a week, and the teachers keep everything; every list is a handful
// of queries, not one per student.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInvite } from '../src/domain/onboarding';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';
const RIVER = 'Riverside High School';
const DAY = 86_400_000;

/** Greenfield: Meera; Anita (Maths 8B); Farah (English 8B); Vikram (Science 8A); Aarav and Diya (8B), Kabir (8A) have joined. */
async function school() {
  const w = await new World().setup();
  for (const who of ['meera', 'anita', 'farah', 'vikram', 'aarav', 'diya', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'POST');
const get = async (w: World, who: string, path: string, headers: Record<string, string> = {}) => w.api<any>(who, path, undefined, 'GET', headers);
const schoolId = async (w: World, name = GREEN) => (await w.rows<{ id: number }>('SELECT id FROM schools WHERE name = ?', name))[0].id;
const classId = async (w: World, name: string, school = GREEN) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, school))[0].id;
const grant = async (w: World, name: string, className?: string) =>
  (await w.rows<{ id: number }>(
    `SELECT g.id FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.display_name = ? AND g.role = 'teacher' ${className ? 'AND c.name = ?' : ''} ORDER BY g.id`,
    ...(className ? [name, className] : [name]),
  ))[0].id;

let requests = 0;
/** A task from a teacher's app form, due Friday evening. */
async function task(w: World, who: string, className: string, title: string) {
  const r = await post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `req-${++requests}-${title}`,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.assignmentId as number;
}
const workOf = async (w: World, who: string, name: string, title: string) =>
  [...(await get(w, who, `/student/${await studentId(w, name)}/work`)).body.todo, ...(await get(w, who, `/student/${await studentId(w, name)}/work`)).body.done].find((x: any) => x.title === title);
const act = async (w: World, who: string, name: string, title: string, action: string, note?: string) =>
  post(w, who, `/student/work/${(await workOf(w, who, name, title)).workId}/action`, { action, note });
async function handIn(w: World, who: string, name: string, title: string, text: string) {
  const item = await workOf(w, who, name, title);
  const r = await post(w, who, `/student/work/${item.workId}/submit`, { text, requestId: `req-sub-${++requests}` });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return item.workId as number;
}
const review = async (w: World, who: string, workId: number, decision: 'completed' | 'needs_revision', text: string) => {
  const r = await post(w, who, `/teacher/work/${workId}/feedback`, { text, decision, requestId: `req-fb-${++requests}` });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const events = (w: World, type: string) => w.rows<{ actor_user_id: number; student_id: number }>('SELECT * FROM events WHERE type = ?', type);

/** Maths and English for 8B. Aarav hands in his Maths and it is complete; Diya is stuck on it; Kabir (8A) has nothing. */
async function term() {
  const w = await school();
  await task(w, 'anita', '8B', 'Fractions worksheet');
  await task(w, 'farah', '8B', 'Poem response');
  const maths = await handIn(w, 'aarav', 'Aarav Sharma', 'Fractions worksheet', 'x = 3/4 and the rest on the sheet');
  await review(w, 'anita', maths, 'completed', 'Well done. Check the sign in question 5.');
  await act(w, 'diya', 'Diya Reddy', 'Fractions worksheet', 'block', 'I do not get question three');
  return w;
}

describe('a teacher’s students', () => {
  it('shows every student of each section as a tile, and where each one stands', async () => {
    const w = await term();
    const mine = (await get(w, 'anita', '/teacher/students')).body;
    expect(mine.classes.map((c: any) => [c.className, c.students.length, c.subjects])).toEqual([['8B', 31, ['Maths']]]);
    const tile = (name: string) => mine.classes[0].students.find((s: any) => s.name === name);
    expect(tile('Aarav Sharma')).toMatchObject({ total: 1, done: 1, state: 'ontrack' });
    expect(tile('Diya Reddy')).toMatchObject({ total: 1, stuck: 1, state: 'talk' });
    expect(tile('Diya Reddy').why).toBeTruthy();
    // Not joined: nothing to say about their work yet, but they are there to be found.
    expect(mine.classes[0].students.filter((s: any) => s.state === 'notjoined')).toHaveLength(29);
    // Each teacher's numbers are in their own subject: Farah's tile for Aarav is her English task, not Anita's Maths.
    const farah = (await get(w, 'farah', '/teacher/students')).body.classes.find((c: any) => c.className === '8B');
    expect(farah.students.find((s: any) => s.name === 'Aarav Sharma')).toMatchObject({ total: 1, done: 0 });
  });

  it('narrows to one section, and a section that is not theirs shows nothing', async () => {
    const w = await term();
    expect((await get(w, 'anita', `/teacher/students?class=${await classId(w, '8B')}`)).body.classes).toHaveLength(1);
    expect((await get(w, 'anita', `/teacher/students?class=${await classId(w, '8A')}`)).body.classes).toEqual([]);
  });

  it('opens a student: the tasks with what was handed in and said back, and what they did', async () => {
    const w = await term();
    const aarav = await studentId(w, 'Aarav Sharma');
    const record = (await get(w, 'anita', `/teacher/students/${aarav}/record`)).body;
    expect(record.person).toMatchObject({ name: 'Aarav Sharma', state: 'active', className: '8B', linked: true });
    expect(record.summary).toMatchObject({ total: 1, done: 1 });
    expect(record.person.invite).toBeNull(); // joined: nothing to send
    // Not joined: the invite is the coordinator's to send, so a teacher's record says so and carries none (invites-coordinator-only.test.ts has the rest).
    const waiting = await studentId(w, 'Abhinav Rao');
    expect((await get(w, 'anita', `/teacher/students/${waiting}/record`)).body.person).toMatchObject({ linked: false, invite: null });

    const tasks = (await get(w, 'anita', `/teacher/students/${aarav}/tasks`)).body;
    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0]).toMatchObject({ title: 'Fractions worksheet', subject: 'Maths', status: 'completed' });
    expect(tasks.tasks[0].submissions[0].text).toContain('x = 3/4');
    expect(tasks.tasks[0].feedback[0]).toMatchObject({ decision: 'completed' });
    expect(tasks.tasks[0].feedback[0].text).toContain('question 5');

    const activity = (await get(w, 'anita', `/teacher/students/${aarav}/activity`)).body;
    expect(activity.events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['submission_received', 'feedback_sent']));
    expect(activity.events.map((e: any) => e.type)).not.toContain('record_viewed'); // the audit line is nobody's history
    expect(w.problems()).toEqual([]);
  });

  it('says who did each thing by its kind, so one account playing every part still reads right', async () => {
    const w = await term();
    const aarav = await studentId(w, 'Aarav Sharma');
    // A demo on one phone: the student, the teacher and the coordinator are the same Telegram account.
    const owner = (await w.rows<{ user_id: number }>('SELECT user_id FROM students WHERE id = ?', aarav))[0].user_id;
    await w.env.DB.prepare('UPDATE events SET actor_user_id = ? WHERE student_id = ?').bind(owner, aarav).run();
    const lines = (await get(w, 'anita', `/teacher/students/${aarav}/activity`)).body.events as { type: string; by: string | null }[];
    const by = (type: string) => lines.find((e) => e.type === type)?.by;
    expect(by('submission_received')).toBe('student');
    expect(by('feedback_sent')).toBe('staff');
    expect(by('work_completed')).toBe('staff');
    expect(by('assignment_published') ?? 'staff').toBe('staff');
    // A type with no side of its own falls back to the account, and the system's own lines are nobody's.
    expect(lines.filter((e) => ['reminder_sent', 'feedback_delivered'].includes(e.type)).every((e) => e.by === null)).toBe(true);
  });

  it('shows a teacher only the tasks they set', async () => {
    const w = await term();
    const aarav = await studentId(w, 'Aarav Sharma');
    for (const path of ['record', 'tasks', 'activity']) {
      const english = JSON.stringify((await get(w, 'farah', `/teacher/students/${aarav}/${path}`)).body);
      expect(english, path).not.toContain('Fractions');
      expect(english, path).not.toContain('question 5');
      expect(english, path).not.toContain('x = 3/4');
    }
    expect((await get(w, 'farah', `/teacher/students/${aarav}/tasks`)).body.tasks.map((t: any) => t.title)).toEqual(['Poem response']);
    expect((await get(w, 'anita', `/teacher/students/${aarav}/tasks`)).body.tasks.map((t: any) => t.title)).toEqual(['Fractions worksheet']);
  });

  it('refuses a student who is not in a section they teach, another school’s, and anyone who is not a teacher', async () => {
    const w = await term();
    await w.join('joseph');
    await w.join('neha');
    const aarav = await studentId(w, 'Aarav Sharma');
    const neha = await studentId(w, 'Neha Verma');
    for (const [who, id] of [['vikram', aarav], ['joseph', aarav], ['anita', neha], ['aarav', aarav], ['diya', aarav], ['stranger', aarav], ['meera', aarav]] as const) {
      for (const path of ['record', 'tasks', 'activity']) {
        expect((await get(w, who, `/teacher/students/${id}/${path}`)).status, `${who} ${path}`).toBe(404);
      }
    }
    expect((await get(w, 'vikram', `/teacher/students/${aarav}/record`)).body).not.toHaveProperty('person');
    expect((await w.rows("SELECT * FROM events WHERE type = 'access_denied'")).length).toBeGreaterThanOrEqual(7);
  });
});

describe('what the coordinator reads', () => {
  it('opens any student of her school, in every subject, and keeps a line of it once an hour', async () => {
    const w = await term();
    const aarav = await studentId(w, 'Aarav Sharma');
    const record = (await get(w, 'meera', `/coordinator/students/${aarav}/record`)).body;
    expect(record.person).toMatchObject({ name: 'Aarav Sharma', className: '8B' });
    expect(record.subjects).toEqual(['English', 'Maths']);
    expect(record.summary.total).toBe(2);

    const all = (await get(w, 'meera', `/coordinator/students/${aarav}/tasks`)).body.tasks;
    expect(all.map((t: any) => t.subject).sort()).toEqual(['English', 'Maths']);
    expect(all.find((t: any) => t.subject === 'Maths').feedback[0].text).toContain('question 5');
    expect((await get(w, 'meera', `/coordinator/students/${aarav}/tasks?subject=Maths`)).body.tasks.map((t: any) => t.title)).toEqual(['Fractions worksheet']);
    expect((await get(w, 'meera', `/coordinator/students/${aarav}/record?subject=English`)).body.summary.total).toBe(1);

    // Narrowing to a subject is not a new look; the same afternoon, one line. An hour later, another.
    expect(await events(w, 'record_viewed')).toHaveLength(1);
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 61 * 60_000));
    await get(w, 'meera', `/coordinator/students/${aarav}/record`);
    expect(await events(w, 'record_viewed')).toHaveLength(2);
    // ...and a record is never opened through the work or the history alone, which have no audit line of their own.
    const activity = (await get(w, 'meera', `/coordinator/students/${aarav}/activity`)).body.events.map((e: any) => e.type);
    expect(activity).not.toContain('record_viewed');
    expect(activity).toEqual(expect.arrayContaining(['submission_received', 'feedback_sent']));
    expect(w.problems()).toEqual([]);
  });

  it('is for the coordinator of that school and nobody else', async () => {
    const w = await term();
    await w.join('joseph');
    await w.join('neha');
    // A coordinator for the other school, to prove it is the school that matters and not the title.
    const river = await schoolId(w, RIVER);
    await createInvite(w.env.DB, { schoolId: river, kind: 'coordinator', displayName: 'Rita Paul' });
    w.add('rita', { id: 1010, name: 'Rita', invite: 'Rita Paul' });
    await w.join('rita');

    const aarav = await studentId(w, 'Aarav Sharma');
    const neha = await studentId(w, 'Neha Verma');
    const before = (await events(w, 'record_viewed')).length;
    for (const [who, id] of [['rita', aarav], ['meera', neha], ['anita', aarav], ['joseph', neha], ['aarav', aarav], ['stranger', aarav]] as const) {
      for (const path of ['record', 'tasks', 'activity']) {
        expect((await get(w, who, `/coordinator/students/${id}/${path}`)).status, `${who} ${path}`).toBe(404);
      }
    }
    expect(await events(w, 'record_viewed')).toHaveLength(before); // a refused look leaves no "viewed" line, only the refusal
    expect((await get(w, 'rita', `/coordinator/students/${neha}/record`)).status).toBe(200);
    // A section's students, and the school's teachers.
    expect((await get(w, 'rita', `/coordinator/classes/${await classId(w, '8B')}/students`)).status).toBe(404);
    expect((await get(w, 'rita', `/coordinator/schools/${await schoolId(w)}/teachers`)).status).toBe(404);
    expect((await get(w, 'anita', `/coordinator/schools/${await schoolId(w)}/teachers`)).status).toBe(404);
  });

  it('lists a section’s students as tiles, in every subject or one', async () => {
    const w = await term();
    const eightB = await classId(w, '8B');
    const all = (await get(w, 'meera', `/coordinator/classes/${eightB}/students`)).body;
    expect(all).toMatchObject({ className: '8B', subjects: ['English', 'Maths'] });
    expect(all.students).toHaveLength(31);
    expect(all.students.find((s: any) => s.name === 'Aarav Sharma')).toMatchObject({ total: 2, done: 1 });
    const maths = (await get(w, 'meera', `/coordinator/classes/${eightB}/students?subject=Maths`)).body;
    expect(maths.students.find((s: any) => s.name === 'Aarav Sharma')).toMatchObject({ total: 1, done: 1 });
    expect((await get(w, 'meera', `/coordinator/classes/${await classId(w, '8A')}/students`)).body.students).toHaveLength(31);
  });
});

describe('what the coordinator sees of the teachers', () => {
  it('gives each teacher a tile, with the sections they take, and shows the ones who have not joined or are inactive', async () => {
    const w = await term();
    const school = await schoolId(w);
    const tiles = (await get(w, 'meera', `/coordinator/schools/${school}/teachers`)).body.teachers as any[];
    const by = (name: string) => tiles.find((t) => t.name === name);

    expect(by('Anita Rao')).toMatchObject({ state: 'active', subjects: ['Maths'], students: 31, toReview: 0 });
    expect(by('Anita Rao').classes.map((c: any) => [c.className, c.subject, c.students, c.joined])).toEqual([['8B', 'Maths', 31, 2]]);
    expect(by('Anita Rao').lastActive).toBeTruthy();
    expect(by('Vikram Das')).toMatchObject({ state: 'active', subjects: ['Science'] });
    expect(by('Prakash Menon')).toMatchObject({ state: 'invited' }); // has not joined
    expect(by('Prakash Menon').invite.code).toBeTruthy();
    expect(JSON.stringify(tiles)).not.toContain('Joseph'); // another school

    // Inactive: still a tile, with the sections that wait for them.
    expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`)).status).toBe(200);
    const after = ((await get(w, 'meera', `/coordinator/schools/${school}/teachers`)).body.teachers as any[]).find((t) => t.name === 'Anita Rao');
    expect(after).toMatchObject({ state: 'inactive' });
    expect(after.classes.map((c: any) => c.className)).toEqual(['8B']);
  });

  it('shows a teacher exactly as that teacher sees themselves, and only to the coordinator of the school', async () => {
    const w = await term();
    const anita = await grant(w, 'Anita Rao');
    const own = (await get(w, 'anita', '/teacher/today?peek=1')).body;
    const seen = (await get(w, 'meera', `/teacher/today?as=${anita}`)).body;
    expect(seen).toEqual(own);
    expect(own.needsYou.map((p: any) => p.name)).toEqual(['Diya Reddy']);
    const overview = (await get(w, 'meera', `/coordinator/teachers/${anita}/overview`)).body;
    expect(overview.triage).toEqual(own);
    expect(overview.teacher).toMatchObject({ name: 'Anita Rao', state: 'active' });
    expect((await get(w, 'meera', `/teacher/students?as=${anita}`)).body).toEqual((await get(w, 'anita', '/teacher/students')).body);

    // Looking is not the teacher using the app: nothing is counted as the morning list opened by them or by her.
    const opened = await w.rows("SELECT actor_user_id FROM events WHERE type = 'triage_viewed'");
    expect(opened).toHaveLength(0);

    // As that teacher sees a student: their subject only.
    const aarav = await studentId(w, 'Aarav Sharma');
    const asAnita = (await get(w, 'meera', `/teacher/students/${aarav}/tasks?as=${anita}`)).body.tasks.map((t: any) => t.title);
    expect(asAnita).toEqual(['Fractions worksheet']);

    // Only for the coordinator of the school the teacher is in; a teacher cannot borrow another's screen.
    await w.join('joseph');
    const joseph = await grant(w, 'Joseph Thomas');
    for (const [who, path] of [['anita', `/teacher/today?as=${anita}`], ['vikram', `/teacher/students?as=${anita}`], ['meera', `/teacher/today?as=${joseph}`],
      ['meera', `/coordinator/teachers/${joseph}/overview`], ['anita', `/coordinator/teachers/${anita}/overview`], ['aarav', `/teacher/today?as=${anita}`]] as const) {
      expect((await get(w, who, path)).status, `${who} ${path}`).toBe(404);
    }
  });
});

describe('the lists behind the home numbers', () => {
  it('opens the list for a number without counting it as opening the morning list', async () => {
    const w = await term();
    await get(w, 'anita', '/teacher/today?peek=1');
    expect(await w.rows("SELECT * FROM events WHERE type = 'triage_viewed'")).toHaveLength(0);
    await get(w, 'anita', '/teacher/today');
    expect(await w.rows("SELECT * FROM events WHERE type = 'triage_viewed'")).toHaveLength(1);
  });

  it('counts a section that has no tasks yet as not joined, not as nobody', async () => {
    const w = await school(); // Vikram's 8A has no task; one of its 31 has joined
    const today = (await get(w, 'vikram', '/teacher/today?peek=1')).body;
    expect(today.notJoined).toHaveLength(30);
    expect(today.students.notJoined).toHaveLength(30);
    expect(today.students.notJoined.every((s: any) => s.className === '8A')).toBe(true);
    expect(today.students.notJoined.map((s: any) => s.name)).not.toContain('Kabir Nair');
  });

  it('agrees with the numbers: each tile’s list has as many students as the tile says', async () => {
    const w = await term();
    const t = (await get(w, 'anita', '/teacher/today?peek=1')).body;
    expect(t.students.onTrack).toHaveLength(t.onTrack);
    expect(t.students.noReply.length).toBe(t.noReply.length);
    expect(t.students.notJoined.length).toBe(t.notJoined.length);
    const tiles = (await get(w, 'anita', '/teacher/students')).body.classes[0].students;
    expect(tiles.filter((s: any) => s.state === 'notjoined')).toHaveLength(t.notJoined.length);
    expect(tiles.filter((s: any) => s.state === 'talk')).toHaveLength(t.needsYou.length);
  });

  it('does not count a student who has left the section as on track', async () => {
    const w = await school();
    await task(w, 'vikram', '8A', 'Plants and light');
    await act(w, 'kabir', 'Kabir Nair', 'Plants and light', 'acknowledge');
    const before = (await get(w, 'vikram', '/teacher/today?peek=1')).body;
    expect(before.students.onTrack.map((s: any) => s.name)).toEqual(['Kabir Nair']);
    expect(before.onTrack).toBe(1);

    const kabir = await studentId(w, 'Kabir Nair');
    expect((await post(w, 'meera', `/coordinator/students/${kabir}/move`, { classId: await classId(w, '8B') })).status).toBe(200);
    const after = (await get(w, 'vikram', '/teacher/today?peek=1')).body;
    expect(after.students.onTrack).toEqual([]);
    expect(after.onTrack).toBe(0);
    expect(after.students.noReply.map((s: any) => s.name)).not.toContain('Kabir Nair');
  });
});

describe('what the student keeps of finished work', () => {
  it('is a line in a log and a count, with the teacher’s words for a week, then only the line', async () => {
    const w = await term();
    const sid = await studentId(w, 'Aarav Sharma');
    const mine = async () => (await get(w, 'aarav', `/student/${sid}/work`)).body;

    // Checked and complete: no task, no answer, no files. The words of the teacher, until a week has passed.
    let now = await mine();
    expect(now.todo.map((x: any) => x.title)).toEqual(['Poem response']);
    expect(now.done).toHaveLength(1);
    expect(now.done[0]).toMatchObject({ title: 'Fractions worksheet', status: 'completed', log: true, instructions: '', submissions: [], files: [] });
    expect(now.done[0].feedback).toMatchObject([{ decision: 'completed', files: [] }]);
    expect(now.done[0].feedback[0].text).toContain('question 5');
    expect(now.done[0].feedbackUntil).toBeTruthy();
    expect(now.finished).toEqual({ total: 1, bySubject: [{ subject: 'Maths', n: 1 }] });
    const feed = async () => (await get(w, 'aarav', `/alerts?for=student:${sid}`)).body.items.map((i: any) => [i.kind, i.title]);
    expect(await feed()).toContainEqual(['feedback', 'Marked complete: Fractions worksheet']);

    // Six days on, the same.
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 6 * DAY));
    now = await mine();
    expect(now.done[0].feedback).toHaveLength(1);
    expect(await feed()).toContainEqual(['feedback', 'Marked complete: Fractions worksheet']);

    // Eight days on: the line and the count stay; the words are gone from the work list and from Alerts.
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 8 * DAY));
    now = await mine();
    expect(now.done[0]).toMatchObject({ title: 'Fractions worksheet', status: 'completed', log: true, feedback: [], feedbackUntil: null });
    expect(now.finished.total).toBe(1);
    expect((await feed()).map(([kind]: string[]) => kind)).not.toContain('feedback');
    expect(JSON.stringify(now)).not.toContain('question 5');
    expect(JSON.stringify(now)).not.toContain('x = 3/4');

    // The teacher's record never loses it.
    const kept = (await get(w, 'anita', `/teacher/students/${sid}/tasks`)).body.tasks[0];
    expect(kept.feedback[0].text).toContain('question 5');
    expect(kept.submissions[0].text).toContain('x = 3/4');
    expect((await get(w, 'meera', `/coordinator/students/${sid}/tasks?subject=Maths`)).body.tasks[0].feedback[0].text).toContain('question 5');
  });

  it('keeps work that waits on a teacher, and work to redo, in full', async () => {
    const w = await term();
    const diya = await studentId(w, 'Diya Reddy');
    const sent = await handIn(w, 'diya', 'Diya Reddy', 'Fractions worksheet', 'I tried questions one and two');
    let mine = (await get(w, 'diya', `/student/${diya}/work`)).body;
    // Handed in, not checked yet: still a card with her answer.
    expect(mine.done).toHaveLength(1);
    expect(mine.done[0]).toMatchObject({ status: 'submitted', log: false });
    expect(mine.done[0].submissions[0].text).toContain('questions one and two');
    expect(mine.finished.total).toBe(0);

    // A redo is something to do: it is back on her list with the teacher's words.
    await review(w, 'anita', sent, 'needs_revision', 'Show the working for question three');
    mine = (await get(w, 'diya', `/student/${diya}/work`)).body;
    const redo = mine.todo.find((x: any) => x.title === 'Fractions worksheet');
    expect(redo).toMatchObject({ status: 'needs_revision', log: false });
    expect(redo.feedback[0].text).toContain('Show the working');
    expect(mine.done).toEqual([]);

    // Redone and complete: now a line, with the words of the teacher who closed it, not the redo note.
    await handIn(w, 'diya', 'Diya Reddy', 'Fractions worksheet', 'now with the working');
    await review(w, 'anita', sent, 'completed', 'Good, that is the method.');
    mine = (await get(w, 'diya', `/student/${diya}/work`)).body;
    expect(mine.done[0]).toMatchObject({ status: 'completed', log: true });
    expect(mine.done[0].feedback.map((f: any) => f.text)).toEqual(['Good, that is the method.']);
    expect(w.problems()).toEqual([]);
  });

  it('does not show a student anyone else’s work', async () => {
    const w = await term();
    const diya = await studentId(w, 'Diya Reddy');
    expect((await get(w, 'aarav', `/student/${diya}/work`)).status).toBe(404);
  });
});

describe('what each list costs', () => {
  it('stays well inside the limit of queries per request, however many students there are', async () => {
    const w = await term();
    const aarav = await studentId(w, 'Aarav Sharma');
    const anita = await grant(w, 'Anita Rao');
    const eightB = await classId(w, '8B');
    const school = await schoolId(w);
    const calls: [string, string][] = [
      ['anita', '/teacher/today?peek=1'], ['anita', '/teacher/students'], ['anita', `/teacher/students/${aarav}/record`], ['anita', `/teacher/students/${aarav}/tasks`],
      ['anita', `/teacher/students/${aarav}/activity`], ['meera', `/coordinator/students/${aarav}/record`], ['meera', `/coordinator/students/${aarav}/tasks`],
      ['meera', `/coordinator/students/${aarav}/activity`], ['meera', `/coordinator/classes/${eightB}/students`], ['meera', `/coordinator/schools/${school}/teachers`],
      ['meera', `/coordinator/teachers/${anita}/overview`], ['meera', `/teacher/students?as=${anita}`], ['aarav', `/student/${aarav}/work`], ['aarav', `/alerts?for=student:${aarav}`],
      // The Students tab: everyone in the school, once, and then narrowed to a subject.
      ['meera', `/coordinator/schools/${school}/students`], ['meera', `/coordinator/schools/${school}/students?subject=Maths`], ['meera', `/coordinator/schools/${school}`],
    ];
    for (const [who, path] of calls) expect((await get(w, who, path)).status, path).toBe(200);
    const cost = (path: string) => w.invocations.find((i) => i.what === `GET /api${path}` || i.what === `GET ${path}`)!.queries;
    const used = calls.map(([, path]) => [path, cost(path)] as const);
    if (process.env.SHOW_COSTS) process.stdout.write(`\n${used.map(([path, queries]) => `${String(queries).padStart(3)}  ${path}`).join('\n')}\n`);
    for (const [path, queries] of used) expect(queries, `${path} used ${queries}`).toBeLessThanOrEqual(25);
  });
});
