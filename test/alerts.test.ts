// The Alerts tab and the numbers on it: a student's subject tiles, a teacher's things to act on, and
// the coordinator's subjects with no teacher and classes falling behind.
//
// What these tests protect: a number means something (it counts what is new or still waits on the
// person, and goes down when they deal with it), a student only ever sees their own, a teacher only
// sees students in what they teach (even on a shared phone), and the coordinator never sees what a
// child wrote.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';
const RIVER = 'Riverside High School';

/** Greenfield with Meera, Anita (Maths 8B), Prakash (Maths 8A), Kavita (Science 8B), Farah (English 8B), and two students. */
async function school() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  w.add('kavita', { id: 1007, name: 'Kavita', invite: 'Kavita Joshi' });
  for (const who of ['meera', 'anita', 'prakash', 'kavita', 'farah', 'aarav', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}, headers: Record<string, string> = {}) => w.api<any>(who, path, body, 'POST', headers);
const schoolId = async (w: World, name = GREEN) => (await w.rows<{ id: number }>('SELECT id FROM schools WHERE name = ?', name))[0].id;
const classId = async (w: World, name: string) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, GREEN))[0].id;
const grant = async (w: World, name: string, className?: string) =>
  (await w.rows<{ id: number }>(
    `SELECT g.id FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.display_name = ? AND g.role = 'teacher' ${className ? 'AND c.name = ?' : ''} ORDER BY g.id`,
    ...(className ? [name, className] : [name]),
  ))[0].id;

let requests = 0;
const rid = (what: string) => `req-${++requests}-${what}`;

/** A task from a teacher's app form, due Friday evening. */
async function task(w: World, who: string, className: string, title: string, headers: Record<string, string> = {}) {
  const r = await post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: rid(title),
  }, headers);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.assignmentId as number;
}
const dueAt = (id: number, w: World, when: string) => w.rows(`UPDATE assignments SET due_at = ? WHERE id = ?`, new Date(when).toISOString(), id);

const sid = (w: World, name = 'Aarav Sharma') => studentId(w, name);
const alertsFor = async (w: World, who: string, forWhom: string, extra = '', headers: Record<string, string> = {}) =>
  (await w.api<any>(who, `/alerts?for=${forWhom}${extra}`, undefined, 'GET', headers)).body;
const mine = async (w: World, name = 'Aarav Sharma', who = 'aarav') => alertsFor(w, who, `student:${await sid(w, name)}`);
const tiles = async (w: World, name = 'Aarav Sharma', who = 'aarav') => (await w.api<any>(who, `/student/${await sid(w, name)}/subjects`)).body;
const tile = (t: any, label: string) => t.subjects.find((s: any) => s.label === label);
const workOf = async (w: World, name = 'Aarav Sharma', who = 'aarav') => (await w.api<any>(who, `/student/${await sid(w, name)}/work`)).body.todo[0].workId as number;
const kinds = (list: any) => list.items.map((i: any) => i.kind);
const read = async (w: World, who: string, forWhom: string, subject?: string) => post(w, who, '/alerts/read', { for: forWhom, ...(subject ? { subject } : {}) });

describe('a student\'s subject tiles', () => {
  it('has a tile for each subject of the section, with the teacher, and nothing waiting before any task', async () => {
    const w = await school();
    const t = await tiles(w);
    expect(t.subjects.map((s: any) => [s.label, s.teacher, s.alerts, s.open])).toEqual([
      ['English', 'Farah Khan', 0, 0], ['Maths', 'Anita Rao', 0, 0], ['Science', 'Kavita Joshi', 0, 0],
    ]);
    expect(t.count).toBe(0);
    expect(t.latest).toEqual([]);
    expect(w.problems()).toEqual([]);
  });

  it('puts a number on the tile of the subject that has something new, and on no other', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const t = await tiles(w);
    expect(tile(t, 'Maths')).toMatchObject({ alerts: 1, open: 1, next: { title: 'Fractions' } });
    expect(tile(t, 'Science').alerts).toBe(0);
    expect(tile(t, 'English').alerts).toBe(0);
    expect(t.count).toBe(1);
    expect(t.latest[0]).toMatchObject({ kind: 'new_task', title: 'New Maths homework: Fractions', new: true });
    expect(t.latest[0].detail).toContain('From Anita Rao');
    expect(w.problems()).toEqual([]);
  });

  it('goes down when they answer it, and the notice stays in the list', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    expect(tile(await tiles(w), 'Maths').alerts).toBe(1);
    await post(w, 'aarav', `/student/work/${await workOf(w)}/action`, { action: 'acknowledge' });
    const t = await tiles(w);
    expect(tile(t, 'Maths').alerts).toBe(0);
    expect(t.count).toBe(0);
    const list = await mine(w);
    expect(list.items.find((i: any) => i.kind === 'new_task')).toMatchObject({ new: false, action: false });
  });

  it('is cleared for one subject by looking at that subject, and for all by looking at the list', async () => {
    const w = await school();
    const id = await sid(w);
    await task(w, 'anita', '8B', 'Fractions');
    await task(w, 'kavita', '8B', 'Plants');
    let t = await tiles(w);
    expect([tile(t, 'Maths').alerts, tile(t, 'Science').alerts, t.count]).toEqual([1, 1, 2]);

    expect((await read(w, 'aarav', `student:${id}`, 'Maths')).status).toBe(200);
    t = await tiles(w);
    expect([tile(t, 'Maths').alerts, tile(t, 'Science').alerts, t.count]).toEqual([0, 1, 1]);

    await read(w, 'aarav', `student:${id}`);
    t = await tiles(w);
    expect([tile(t, 'Science').alerts, t.count]).toEqual([0, 0]);
    // A task set after they looked is new again.
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 3600_000));
    await task(w, 'kavita', '8B', 'Magnets');
    expect(tile(await tiles(w), 'Science').alerts).toBe(1);
  });

  it('counts a redo until it is redone, and feedback until it is read', async () => {
    const w = await school();
    const id = await sid(w);
    await task(w, 'anita', '8B', 'Fractions');
    const wid = await workOf(w);
    await post(w, 'aarav', `/student/work/${wid}/submit`, { text: 'x = 7', requestId: rid('answer') });
    await post(w, 'anita', `/teacher/work/${wid}/feedback`, { text: 'Show the steps please', decision: 'needs_revision', requestId: rid('redo') });

    let list = await mine(w);
    expect(list.items[0]).toMatchObject({ kind: 'redo', tone: 'amber', title: 'Please redo: Fractions', action: true });
    expect(tile(await tiles(w), 'Maths').alerts).toBe(1);
    await read(w, 'aarav', `student:${id}`); // looking does not do the redo
    expect(tile(await tiles(w), 'Maths').alerts).toBe(1);

    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 3600_000));
    await post(w, 'aarav', `/student/work/${wid}/submit`, { text: 'x = 7 because 2x = 14', requestId: rid('again') });
    await post(w, 'anita', `/teacher/work/${wid}/feedback`, { text: 'Well done', decision: 'completed', requestId: rid('done') });
    list = await mine(w);
    expect(list.items.filter((i: any) => i.action)).toEqual([]); // the redo is no longer waiting on them
    expect(list.items[0]).toMatchObject({ kind: 'feedback', tone: 'green', title: 'Marked complete: Fractions', new: true });
    expect(tile(await tiles(w), 'Maths').alerts).toBe(1);
    await read(w, 'aarav', `student:${id}`, 'Maths');
    expect(tile(await tiles(w), 'Maths').alerts).toBe(0);
  });

  it('lists a reminder and a message from the teacher, new until looked at', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const wid = await workOf(w);
    await post(w, 'anita', `/teacher/work/${wid}/nudge`);
    await post(w, 'anita', `/teacher/work/${wid}/message`, { text: 'Try question two first', requestId: rid('note') });
    const list = await mine(w);
    expect(kinds(list)).toEqual(expect.arrayContaining(['reminder', 'message', 'new_task']));
    expect(list.items.find((i: any) => i.kind === 'message')).toMatchObject({ title: 'Anita Rao sent you a message', new: true });
    expect(list.items.find((i: any) => i.kind === 'message').detail).toContain('Try question two first');
    expect(list.items.find((i: any) => i.kind === 'reminder')).toMatchObject({ new: true, subject: 'Maths' });
    await read(w, 'aarav', `student:${await sid(w)}`);
    expect((await mine(w)).items.filter((i: any) => i.new)).toEqual([]);
  });

  it('counts overdue and due-soon work as waiting on them, once each', async () => {
    const w = await school();
    const late = await task(w, 'anita', '8B', 'Fractions');
    await dueAt(late, w, '2026-12-14T09:00:00+05:30'); // an hour ago
    let list = await mine(w);
    expect(list.items[0]).toMatchObject({ kind: 'overdue', tone: 'red', action: true, title: 'Overdue: Fractions' });
    expect(list.items.find((i: any) => i.kind === 'new_task').new).toBe(false); // the overdue item says it
    expect(list.count).toBe(1);

    await dueAt(late, w, '2026-12-14T15:00:00+05:30'); // this afternoon
    list = await mine(w);
    expect(list.items[0]).toMatchObject({ kind: 'due_soon', tone: 'amber', action: true });
    expect(list.count).toBe(1);

    await post(w, 'aarav', `/student/work/${await workOf(w)}/submit`, { text: 'done', requestId: rid('done') });
    expect((await mine(w)).count).toBe(0);
  });

  it('shows a cancelled task as a notice, not as something to do', async () => {
    const w = await school();
    const id = await task(w, 'anita', '8B', 'Fractions');
    expect((await post(w, 'anita', `/teacher/assignments/${id}/cancel`)).status).toBe(200);
    const list = await mine(w);
    expect(list.items[0]).toMatchObject({ kind: 'cancelled', tone: 'grey', action: false, new: true });
    expect(list.items.some((i: any) => i.kind === 'new_task')).toBe(false);
  });

  it('shows one subject on its own, and the counts stay for all', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await task(w, 'kavita', '8B', 'Plants');
    const only = await alertsFor(w, 'aarav', `student:${await sid(w)}`, '&subject=Science');
    expect(only.items.map((i: any) => i.title)).toEqual(['New Science homework: Plants']);
    expect(only.count).toBe(2);
    const summary = await alertsFor(w, 'aarav', `student:${await sid(w)}`, '&summary=1');
    expect(summary).toEqual({ count: 2, bySubject: { maths: 1, science: 1 } });
  });

  it('opens one subject\'s work, and marks only that subject\'s work as seen', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await task(w, 'kavita', '8B', 'Plants');
    const r = await w.api<any>('aarav', `/student/${await sid(w)}/work?subject=Maths`);
    expect(r.body.todo.map((x: any) => x.title)).toEqual(['Fractions']);
    const seen = await w.rows<{ title: string; seen_at: string | null }>(
      `SELECT a.title, w.seen_at FROM work w JOIN assignments a ON a.id = w.assignment_id JOIN students s ON s.id = w.student_id WHERE s.name = 'Aarav Sharma' ORDER BY a.title`);
    expect(seen.map((x) => [x.title, x.seen_at != null])).toEqual([['Fractions', true], ['Plants', false]]);
  });

  it('shows a subject with tasks but no teacher honestly', async () => {
    const w = await school();
    await task(w, 'kavita', '8B', 'Plants');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Kavita Joshi')}/inactivate`);
    const t = await tiles(w);
    expect(tile(t, 'Science')).toMatchObject({ teacher: null, open: 1 });
  });
});

describe('who may see what', () => {
  it('keeps every request to the person it is for', async () => {
    const w = await school();
    const kabir = await sid(w, 'Kabir Nair');
    const green = await schoolId(w);
    const refused = [
      ['aarav', `/alerts?for=student:${kabir}`], ['aarav', `/student/${kabir}/subjects`], ['aarav', `/student/${kabir}/work?subject=Maths`],
      ['aarav', '/alerts?for=teacher'], ['aarav', `/alerts?for=coordinator:${green}`],
      ['anita', `/alerts?for=coordinator:${green}`], ['anita', `/alerts?for=student:${kabir}`],
      ['meera', `/alerts?for=coordinator:${await schoolId(w, RIVER)}`], ['meera', '/alerts?for=teacher'], ['stranger', '/alerts?for=teacher'],
    ];
    for (const [who, path] of refused) expect((await w.api(who, path)).status, `${who} ${path}`).toBe(404);
    for (const body of [{ for: `student:${kabir}` }, { for: `coordinator:${await schoolId(w, RIVER)}` }, { for: 'teacher' }]) {
      expect((await post(w, 'aarav', '/alerts/read', body)).status, JSON.stringify(body)).toBe(404);
    }
    expect(w.events()).toContain('access_denied');
    expect((await w.api('aarav', '/alerts?for=student:abc')).status).toBe(400); // not a person at all
    expect((await w.api('aarav', '/alerts')).status).toBe(400);
    expect(w.problems()).toEqual([]);
  });

  it('keeps who has looked per person: one child looking does not clear another\'s number', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await task(w, 'prakash', '8A', 'Chapter six');
    await read(w, 'kabir', `student:${await sid(w, 'Kabir Nair')}`);
    expect(tile(await tiles(w), 'Maths').alerts).toBe(1); // Aarav has not looked
    expect(tile(await tiles(w, 'Kabir Nair', 'kabir'), 'Maths').alerts).toBe(0);
  });
});

describe('a teacher\'s alerts', () => {
  it('lists who is stuck in their own classes, with what they said, and nobody else\'s', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const wid = await workOf(w);
    await post(w, 'aarav', `/student/work/${wid}/action`, { action: 'block', note: 'I do not get question three' });
    const a = await alertsFor(w, 'anita', 'teacher');
    expect(a.count).toBe(1);
    expect(a.items[0]).toMatchObject({ kind: 'stuck', tone: 'red', title: 'Aarav Sharma is stuck', new: true, action: true, workId: wid });
    expect(a.items[0].detail).toContain('Fractions');
    expect(a.items[0].detail).toContain('8B');
    expect(a.items[0].detail).toContain('I do not get question three');
    // Prakash teaches Maths in 8A, Kavita teaches Science: neither is told about Aarav.
    expect((await alertsFor(w, 'prakash', 'teacher')).items).toEqual([]);
    expect((await alertsFor(w, 'kavita', 'teacher')).items).toEqual([]);
    expect(w.problems()).toEqual([]);
  });

  it('keeps counting what is waiting after they look, and drops it once it is dealt with', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    const wid = await workOf(w);
    await post(w, 'aarav', `/student/work/${wid}/action`, { action: 'block', note: 'stuck' });
    await read(w, 'anita', 'teacher');
    let a = await alertsFor(w, 'anita', 'teacher');
    expect(a.items[0]).toMatchObject({ kind: 'stuck', new: false });
    expect(a.count).toBe(1);

    // They hand it in: it is no longer "stuck", it is work to check.
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 3600_000));
    await post(w, 'aarav', `/student/work/${wid}/submit`, { text: 'x = 7', requestId: rid('answer') });
    a = await alertsFor(w, 'anita', 'teacher');
    expect(a.items.map((i: any) => [i.kind, i.title, i.new])).toEqual([['review', 'Aarav Sharma handed in work', true]]);

    await post(w, 'anita', `/teacher/work/${wid}/feedback`, { text: 'Good', decision: 'completed', requestId: rid('good') });
    expect((await alertsFor(w, 'anita', 'teacher')).count).toBe(0);
  });

  it('lists a question, and a file that would not send, each as its own kind', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await task(w, 'prakash', '8A', 'Chapter six');
    await w.say('aarav', 'which page was it?');
    const a = await alertsFor(w, 'anita', 'teacher');
    expect(a.items.map((i: any) => [i.kind, i.title, i.tone])).toEqual([['question', 'Aarav Sharma asked a question', 'amber']]);
    expect(a.items[0].new).toBe(true);

    await w.rows(`UPDATE work SET flag = 'cant_upload', flag_at = ?, note = ? WHERE id = ?`, new Date().toISOString(), 'Will show it in class', await workOf(w, 'Kabir Nair', 'kabir'));
    const b = await alertsFor(w, 'prakash', 'teacher');
    expect(b.items.map((i: any) => [i.kind, i.title])).toEqual([['cant_upload', 'Kabir Nair will show it in class']]);
    expect(b.items[0].detail).not.toContain('Will show it in class'); // said once, in the title
  });

  it('shows each teacher on a shared phone only their own students', async () => {
    const w = await new World().setup();
    for (const [key, invite] of [['anita', 'Anita Rao'], ['kavita', 'Kavita Joshi']] as const) {
      w.add(`shared-${key}`, { id: 1500, name: 'Shared phone', invite });
      await w.join(`shared-${key}`);
    }
    await w.join('aarav');
    const as = (name: string) => ({ 'x-teacher': encodeURIComponent(name) });
    await task(w, 'shared-anita', '8B', 'Fractions', as('Anita Rao'));
    await post(w, 'aarav', `/student/work/${await workOf(w)}/action`, { action: 'block', note: 'stuck' });

    expect((await alertsFor(w, 'shared-anita', 'teacher', '', as('Anita Rao'))).count).toBe(1);
    expect((await alertsFor(w, 'shared-anita', 'teacher', '', as('Kavita Joshi'))).items).toEqual([]);
    expect((await alertsFor(w, 'shared-anita', 'teacher', '', as('*'))).count).toBe(1);
    // Looking as one teacher does not clear the other's.
    await post(w, 'shared-anita', '/alerts/read', { for: 'teacher' }, as('Anita Rao'));
    expect((await alertsFor(w, 'shared-anita', 'teacher', '', as('Anita Rao'))).items[0].new).toBe(false);
    expect((await alertsFor(w, 'shared-anita', 'teacher', '', as('*'))).items[0].new).toBe(true);
  });
});

describe('the coordinator\'s alerts', () => {
  it('starts empty, then names a subject with no teacher until the teacher she asks accepts', async () => {
    const w = await school();
    const school1 = await schoolId(w);
    expect((await alertsFor(w, 'meera', `coordinator:${school1}`)).items).toEqual([]);

    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`);
    await post(w, 'aarav', `/student/work/${await workOf(w)}/action`, { action: 'block', note: 'a private worry' });
    const a = await alertsFor(w, 'meera', `coordinator:${school1}`);
    expect(a.count).toBe(1);
    expect(a.items[0]).toMatchObject({ kind: 'vacancy', tone: 'red', title: 'Maths in 8B has no teacher', link: 'people', action: true });
    expect(a.items[0].detail).toMatch(/1 task open, 1 alert waiting/);
    // Counts and subjects only: nothing a child said.
    expect(JSON.stringify(a)).not.toMatch(/private worry|Aarav/);

    // Asking is not enough: until Prakash accepts, the subject still has nobody, and the alert says who it waits for.
    expect((await post(w, 'meera', `/coordinator/schools/${school1}/covers`, { classId: await classId(w, '8B'), subject: 'Maths', teacherId: await grant(w, 'Prakash Menon') })).status).toBe(200);
    const asked = (await alertsFor(w, 'meera', `coordinator:${school1}`)).items;
    expect(asked).toHaveLength(1);
    expect(asked[0].detail).toMatch(/Waiting for Prakash Menon to accept/);

    const request = (await w.api<any>('prakash', '/covers/pending')).body.requests[0];
    expect((await post(w, 'prakash', `/covers/requests/${request.id}/accept`)).body.result).toBe('ok');
    expect((await alertsFor(w, 'meera', `coordinator:${school1}`)).items).toEqual([]);
  });

  it('names a class that is falling behind', async () => {
    const w = await school();
    const id = await task(w, 'prakash', '8A', 'Chapter six');
    await dueAt(id, w, '2026-12-13T20:00:00+05:30'); // came due yesterday, nobody handed in
    const a = await alertsFor(w, 'meera', `coordinator:${await schoolId(w)}`);
    expect(a.items.map((i: any) => [i.kind, i.title, i.link])).toEqual([['behind', '8A is falling behind', 'classes']]);
    expect(a.items[0].detail).toMatch(/0% of due work handed in/);
  });
});

describe('cost', () => {
  it('stays a handful of round trips, however many students and tasks', async () => {
    const w = await school();
    for (let i = 0; i < 4; i++) { await task(w, 'anita', '8B', `Task ${i}`); await task(w, 'kavita', '8B', `Science ${i}`); }
    const id = await sid(w);
    const green = await schoolId(w);
    const cost = async (go: () => Promise<unknown>) => { await go(); return w.invocations.at(-1)!.queries; };
    const before = await cost(() => tiles(w));
    for (let i = 4; i < 8; i++) await task(w, 'anita', '8B', `More ${i}`);
    expect(await cost(() => tiles(w))).toBe(before); // twice the tasks, the same round trips
    expect(before).toBeLessThan(15);
    expect(await cost(() => mine(w))).toBeLessThan(15);
    expect(await cost(() => alertsFor(w, 'anita', 'teacher'))).toBeLessThan(15);
    expect(await cost(() => alertsFor(w, 'meera', `coordinator:${green}`))).toBeLessThan(15);
    expect(await cost(() => read(w, 'aarav', `student:${id}`))).toBeLessThan(15);
  });
});
