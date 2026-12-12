// A student moves to the other section: every teacher of both sections is told, what they did stays theirs,
// they get the new section's earlier tasks to catch up on, and work like what they already did is not given
// again.
//
// What these tests protect: nothing the student handed in is lost or repeated; old unfinished work does not
// follow them; the same message goes to nobody twice; work for a subject goes to that subject's teacher's
// count; and one message for what has already fallen due, not one per task.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

const FRIDAY_10AM = new Date('2026-12-18T10:00:00+05:30');

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';

/**
 * Greenfield: Meera; Anita (Maths 8B); Prakash (Maths 8A); Vikram (Science 8A);
 * Kabir (8A) is the student who will move. Aarav (8B) is already there.
 */
async function school() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  for (const who of ['meera', 'anita', 'prakash', 'vikram', 'aarav', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'POST');
const classId = async (w: World, name: string) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, GREEN))[0].id;

let requests = 0;
/** A task from a teacher's app form. */
async function task(w: World, who: string, className: string, title: string, due: string, studentIds?: number[]) {
  const r = await post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: due, requestId: `req-${++requests}-${title}`,
    ...(studentIds ? { studentIds } : {}),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.assignmentId as number;
}
const todo = async (w: World, who: string, name: string) => (await w.api<any>(who, `/student/${await studentId(w, name)}/work`)).body;
const said = (w: World, who: string, part: string) => w.inbox(who).filter((m) => m.text.includes(part));
const moveKabir = async (w: World, to = '8B') => post(w, 'meera', `/coordinator/students/${await studentId(w, 'Kabir Nair')}/move`, { classId: await classId(w, to) });

/**
 * Monday: Prakash sets 8A two Maths tasks, Kabir hands one in and not the other. Anita sets 8B three, one of them
 * like the one Kabir did. Friday: the first two of 8B have fallen due and the third has not.
 */
async function week(opts: { extra?: (w: World) => Promise<void> } = {}) {
  const w = await school();
  await task(w, 'prakash', '8A', 'Fractions worksheet', '2026-12-16T18:00');
  await task(w, 'prakash', '8A', 'Decimals chapter 3', '2026-12-24T18:00');
  const mine = (await todo(w, 'kabir', 'Kabir Nair')).todo;
  const fractions = mine.find((x: any) => x.title === 'Fractions worksheet');
  expect((await post(w, 'kabir', `/student/work/${fractions.workId}/submit`, { text: 'done, sir', requestId: 'kabir-fractions-1' })).status).toBe(200);

  await task(w, 'anita', '8B', 'Fractions homework', '2026-12-16T18:00'); // like the one he did
  await task(w, 'anita', '8B', 'Algebra chapter 4', '2026-12-16T18:00');
  await task(w, 'anita', '8B', 'Geometry chapter 3', '2026-12-22T18:00'); // not due yet
  await opts.extra?.(w);
  vi.setSystemTime(FRIDAY_10AM);
  return w;
}

describe('what the student gets in the new section', () => {
  it('every earlier task, except work like what they already did', async () => {
    const w = await week();
    const r = await moveKabir(w);
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    const mine = await todo(w, 'kabir', 'Kabir Nair');
    const titles = mine.todo.map((x: any) => x.title).sort();
    // The new section's Algebra (already due: to catch up) and Geometry (still to come). Not the Fractions one he did in 8A.
    expect(titles).toEqual(['Algebra chapter 4', 'Geometry chapter 3']);
    expect(titles).not.toContain('Fractions homework');
    // What he handed in stays on his record, and the 8A task he had not done is closed, not carried over.
    expect(mine.done.map((x: any) => [x.title, x.status]).sort()).toEqual([['Decimals chapter 3', 'excused'], ['Fractions worksheet', 'submitted']]);
    expect(w.problems()).toEqual([]);
  });

  it('is not given work again that they have already done, whether it is due or not', async () => {
    const w = await week();
    await task(w, 'anita', '8B', 'Fractions practice sheet', '2026-12-23T18:00'); // not due, and like the Fractions one
    await task(w, 'anita', '8B', 'Fractions worksheet', '2026-12-21T18:00'); // the very same title
    await moveKabir(w);
    const titles = (await todo(w, 'kabir', 'Kabir Nair')).todo.map((x: any) => x.title).sort();
    expect(titles).toEqual(['Algebra chapter 4', 'Geometry chapter 3']);
  });

  it('keeps chapter 3 and chapter 4 apart', async () => {
    const w = await week();
    await task(w, 'anita', '8B', 'Decimals chapter 4', '2026-12-22T18:00'); // he did chapter 3 (closed unfinished, so not "done"), not 4
    await moveKabir(w);
    expect((await todo(w, 'kabir', 'Kabir Nair')).todo.map((x: any) => x.title)).toContain('Decimals chapter 4');
  });

  it('only what was handed in counts as done: an unfinished task of the old section does not hide a like one', async () => {
    const w = await week();
    await task(w, 'anita', '8B', 'Decimals homework', '2026-12-22T18:00'); // he never finished "Decimals chapter 3" in 8A
    await moveKabir(w);
    expect((await todo(w, 'kabir', 'Kabir Nair')).todo.map((x: any) => x.title)).toContain('Decimals homework');
  });

  it('leaves out a task that was set for only some of the class', async () => {
    const w = await week({ extra: async (x) => { await task(x, 'anita', '8B', 'Extra practice', '2026-12-22T18:00', [await studentId(x, 'Aarav Sharma')]); } });
    await moveKabir(w);
    expect((await todo(w, 'kabir', 'Kabir Nair')).todo.map((x: any) => x.title)).not.toContain('Extra practice');
  });

  it('leaves out a cancelled task', async () => {
    const w = await week({ extra: async (x) => {
      const id = await task(x, 'anita', '8B', 'Cancelled quiz', '2026-12-22T18:00');
      expect((await post(x, 'anita', `/teacher/assignments/${id}/cancel`)).status).toBe(200);
    } });
    await moveKabir(w);
    expect((await todo(w, 'kabir', 'Kabir Nair')).todo.map((x: any) => x.title)).not.toContain('Cancelled quiz');
  });

  it('leaves out what fell due more than a month ago: that is for the teacher to decide, not a list of 40 late tasks', async () => {
    const w = await week();
    vi.setSystemTime(new Date('2027-01-30T10:00:00+05:30')); // 8B\'s last task fell due on 22 December
    await moveKabir(w);
    expect((await todo(w, 'kabir', 'Kabir Nair')).todo).toEqual([]);
    expect(said(w, 'kabir', 'welcome to 8B')).toEqual([]); // nothing given and nothing left out: nothing to say
    expect(said(w, 'anita', 'has joined 8B')[0].text).toContain('No earlier task was added');
  });

  it('gives no more than the most recent forty', async () => {
    const w = await week();
    vi.setSystemTime(MONDAY_10AM);
    for (let i = 1; i <= 45; i++) await task(w, 'anita', '8B', `Reading log ${i}`, `2026-12-${String(16 + (i % 6)).padStart(2, '0')}T18:00`);
    vi.setSystemTime(FRIDAY_10AM);
    await moveKabir(w);
    expect((await todo(w, 'kabir', 'Kabir Nair')).todo.length).toBe(40);
  });

  it('tells the student once about the tasks that have already fallen due, not once per task', async () => {
    const w = await week({ extra: async (x) => { await task(x, 'anita', '8B', 'Poem recitation', '2026-12-17T18:00'); } });
    await moveKabir(w);
    const welcome = said(w, 'kabir', 'welcome to 8B');
    expect(welcome).toHaveLength(1);
    expect(welcome[0].text).toContain('Algebra chapter 4');
    expect(welcome[0].text).toContain('Poem recitation');
    expect(welcome[0].text).not.toContain('Geometry chapter 3');
    expect(welcome[0].text).toContain('I left out 1 task that looks like work you already did in 8A');
    // The task still to come arrives the usual way, and the late ones do not.
    expect(said(w, 'kabir', 'new Maths homework').map((m) => m.text).join('\n')).toContain('Geometry chapter 3');
    expect(said(w, 'kabir', 'new Maths homework').map((m) => m.text).join('\n')).not.toContain('Algebra chapter 4');
  });

  it('does not close or touch the work the student handed in', async () => {
    const w = await week();
    await moveKabir(w);
    const id = await studentId(w, 'Kabir Nair');
    const rows = await w.rows(`SELECT w.status FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE a.title = 'Fractions worksheet' AND w.student_id = ?`, id);
    expect(rows).toEqual([{ status: 'submitted' }]);
    expect(await w.rows('SELECT COUNT(*) AS n FROM submissions WHERE work_id IN (SELECT id FROM work WHERE student_id = ?)', id)).toEqual([{ n: 1 }]);
  });
});

describe('who is told', () => {
  it('each teacher of the new section, with the count for their own subject', async () => {
    const w = await week();
    await moveKabir(w);
    const m = said(w, 'anita', 'has joined 8B from 8A');
    expect(m).toHaveLength(1);
    expect(m[0].text).toContain('Kabir Nair');
    expect(m[0].text).toContain('In 8A they had finished 1 task in your subject');
    expect(m[0].text).toContain('2 earlier tasks are on their list to catch up, 1 already past due');
    expect(m[0].text).toContain('1 task left out, because it looks like work they already did');
    expect(m[0].text).toContain('set it as a new task');
    expect(m[0].text).toContain('help them get on track');
  });

  it('each teacher of the old section, that they have left', async () => {
    const w = await week();
    await moveKabir(w);
    for (const who of ['prakash', 'vikram']) {
      const m = said(w, who, 'has moved from 8A to 8B');
      expect(m, who).toHaveLength(1);
      expect(m[0].text).toContain('Kabir Nair');
      expect(m[0].text).toContain('unfinished 8A work is closed');
    }
    // Only the maths teacher is told about what they handed in for maths.
    expect(said(w, 'prakash', 'has moved from 8A')[0].text).toContain('What they handed in (1 task) stays on record');
    expect(said(w, 'vikram', 'has moved from 8A')[0].text).not.toContain('handed in');
  });

  it('nobody else: not the coordinator, not the other students, not a teacher of another school', async () => {
    const w = await week();
    await moveKabir(w);
    expect(said(w, 'meera', 'moved from')).toEqual([]);
    expect(said(w, 'meera', 'joined 8B')).toEqual([]);
    expect(said(w, 'aarav', 'Kabir')).toEqual([]);
  });

  it('a teacher of both sections is told once', async () => {
    const w = await week();
    await w.join('farah'); // English in 8B (and 8A, with the second code)
    const code8A = (await w.rows<{ code: string }>(`SELECT i.code FROM invites i JOIN classes c ON c.id = i.class_id WHERE i.display_name = 'Farah Khan' AND c.name = '8A' AND i.used_at IS NULL`))[0].code;
    await w.say('farah', `/start ${code8A}`);
    await w.press('farah', 'Yes');
    await moveKabir(w);
    const m = said(w, 'farah', 'Kabir Nair');
    expect(m).toHaveLength(1);
    expect(m[0].text).toContain('has joined 8B from 8A');
    expect(m[0].text).toContain('You teach both sections');
  });

  it('only once however many times the same move is asked for', async () => {
    const w = await week();
    expect((await moveKabir(w)).status).toBe(200);
    expect((await moveKabir(w)).status).toBe(400); // already there
    expect(said(w, 'anita', 'has joined 8B from 8A')).toHaveLength(1);
    expect(said(w, 'kabir', 'welcome to 8B')).toHaveLength(1);
    expect(await w.rows(`SELECT COUNT(*) AS n FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE w.student_id = ? AND a.class_id = ?`, await studentId(w, 'Kabir Nair'), await classId(w, '8B')))
      .toEqual([{ n: 2 }]);
  });

  it('a student who has not joined yet still gets the work, and the teachers are still told', async () => {
    const w = await week();
    const name = 'Aditi Kulkarni'; // 8A, not joined
    const moved = await post(w, 'meera', `/coordinator/students/${await studentId(w, name)}/move`, { classId: await classId(w, '8B') });
    expect(moved.status).toBe(200);
    expect(said(w, 'anita', 'Aditi Kulkarni has joined 8B from 8A')).toHaveLength(1);
    expect(await w.rows(`SELECT COUNT(*) AS n FROM work WHERE student_id = ?`, await studentId(w, name))).toEqual([{ n: 5 }]); // 2 in 8A (closed) + 3 in 8B
  });
});

describe('a student who moves before they have joined the bot', () => {
  it('is told about the work still to come when they join, and not about each earlier task, which wait on their list', async () => {
    const w = await week();
    const name = 'Aditi Kulkarni'; // 8A, not joined
    expect((await post(w, 'meera', `/coordinator/students/${await studentId(w, name)}/move`, { classId: await classId(w, '8B') })).status).toBe(200);
    w.add('aditi', { id: 3999, name: 'Aditi', invite: name });
    await w.join('aditi');
    const text = w.inbox('aditi').map((m) => m.text).join('\n');
    expect(text).toContain('Geometry chapter 3'); // not due yet: announced as usual
    expect(text).not.toContain('Algebra chapter 4'); // fell due before they came
    expect(text).not.toContain('Fractions homework');
    const mine = (await w.api<any>('aditi', `/student/${await studentId(w, name)}/work`)).body;
    expect(mine.todo.map((x: any) => [x.title, x.catchUp]).sort()).toEqual([['Algebra chapter 4', true], ['Fractions homework', true], ['Geometry chapter 3', false]]);
  });
});

describe('moving back', () => {
  it('gets the old section\'s still-open work back, and does not double anything', async () => {
    const w = await week();
    await moveKabir(w);
    await moveKabir(w, '8A');
    const mine = await todo(w, 'kabir', 'Kabir Nair');
    // "Decimals chapter 3" is still open in 8A (due Dec 24), so it is his again. The 8B work is closed.
    expect(mine.todo.map((x: any) => x.title)).toEqual(['Decimals chapter 3']);
    expect(await w.rows(`SELECT COUNT(*) AS n FROM work WHERE student_id = ? AND assignment_id IN (SELECT id FROM assignments WHERE title = 'Decimals chapter 3')`, await studentId(w, 'Kabir Nair')))
      .toEqual([{ n: 1 }]);
    expect(w.problems()).toEqual([]);
  });
});

describe('a record of it', () => {
  it('is kept for the teachers: what was given, what was left out and why', async () => {
    const w = await week();
    await moveKabir(w);
    const raw = (await w.rows<{ value: string }>(`SELECT value FROM settings WHERE key = ?`, `moved:${await studentId(w, 'Kabir Nair')}`))[0].value;
    const rec = JSON.parse(raw);
    expect(rec).toMatchObject({ from: '8A', to: '8B' });
    expect(rec.caughtUp.map((x: any) => x.title).sort()).toEqual(['Algebra chapter 4', 'Geometry chapter 3']);
    expect(rec.skipped).toEqual([{ title: 'Fractions homework', subject: 'Maths', because: 'Fractions worksheet' }]);
    expect(w.events()).toContain('student_moved');
  });

  it('goes with the student when they are deleted', async () => {
    const w = await week();
    await moveKabir(w);
    const id = await studentId(w, 'Kabir Nair');
    expect((await post(w, 'meera', `/coordinator/students/${id}/delete`, { confirm: true })).status).toBe(200);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key = ?`, `moved:${id}`)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM outbox WHERE student_id = ?`, id)).toEqual([]);
  });
});

describe('a student who moved in is not chased about what fell due before they came', () => {
  it('no overdue reminder for catch-up work, though a classmate is reminded about the same task', async () => {
    const w = await week();
    await moveKabir(w);
    await todo(w, 'kabir', 'Kabir Nair'); // opening the list counts as having received it
    vi.setSystemTime(new Date('2026-12-18T15:30:00+05:30'));
    await w.tick();
    const nudges = (who: string) => w.inbox(who).filter((m) => m.text.startsWith('🔔'));
    expect(nudges('aarav').length).toBeGreaterThan(0); // who has been in 8B all along: the task is overdue for him
    expect(nudges('kabir').filter((m) => m.text.includes('Algebra'))).toEqual([]);
    // The task still to come is nudged like anyone's ("did you see this one?"); the one that fell due before he came is not: no "was due".
    expect(nudges('kabir').filter((m) => m.text.includes('Was due') || m.text.includes('was due') || m.text.includes('late'))).toEqual([]);
    expect(nudges('aarav').some((m) => /was due|late/i.test(m.text))).toBe(true);
  });

  it('shows it as catch-up on his own lists, not as overdue', async () => {
    const w = await week();
    await moveKabir(w);
    const id = await studentId(w, 'Kabir Nair');
    const mine = await todo(w, 'kabir', 'Kabir Nair');
    // What is still ahead comes first, then what he is catching up on.
    expect(mine.todo.map((x: any) => [x.title, x.catchUp])).toEqual([['Geometry chapter 3', false], ['Algebra chapter 4', true]]);

    const tiles = (await w.api<any>('kabir', `/student/${id}/subjects`)).body.subjects.find((t: any) => t.subject === 'Maths');
    expect(tiles).toMatchObject({ open: 2, overdue: 0, catchUp: 1 });

    const alerts = (await w.api<any>('kabir', `/alerts?for=student:${id}`)).body.items;
    const row = alerts.find((i: any) => i.id.startsWith('overdue:'));
    expect(row.title).toBe('Catch up: Algebra chapter 4');
    expect(row.detail).toContain('Not late');

    // A classmate who was always there sees the same task as overdue.
    const aarav = await studentId(w, 'Aarav Sharma');
    const theirs = (await w.api<any>('aarav', `/student/${aarav}/subjects`)).body.subjects.find((t: any) => t.subject === 'Maths');
    expect(theirs.overdue).toBeGreaterThan(0);
    expect(theirs.catchUp).toBe(0);
  });
});

describe('the new teacher\'s Talk to list', () => {
  const talkTo = async (w: World, who: string) => (await w.api<any>(who, '/teacher/today')).body.needsYou as any[];
  const kabirIn = async (w: World, who = 'anita') => (await talkTo(w, who)).find((p) => p.name === 'Kabir Nair');

  it('puts him near the top, with what there is to catch up on', async () => {
    const w = await week();
    await moveKabir(w);
    const list = await talkTo(w, 'anita');
    expect(list[0].name).toBe('Kabir Nair');
    expect(list[0].items[0]).toMatchObject({ code: 'moved_in', label: 'Moved in from 8A', title: '1 earlier task to catch up', workId: 0 });
    // His catch-up work is not also listed as overdue.
    expect(list[0].items.map((i: any) => i.code)).toEqual(['moved_in']);
    // A student who was always there and has not replied to the same task is still listed, below him.
    expect(list.some((p) => p.name === 'Aarav Sharma')).toBe(true);
    expect(list.findIndex((p) => p.name === 'Aarav Sharma')).toBeGreaterThan(0);
  });

  it('is only for the teachers of the section he joined', async () => {
    const w = await week();
    await moveKabir(w);
    expect(await kabirIn(w, 'prakash')).toBeUndefined();
    expect(await kabirIn(w, 'vikram')).toBeUndefined();
  });

  it('is not shown for a student who was simply added, or one who has been in the section all along', async () => {
    const w = await week();
    expect(await kabirIn(w)).toBeUndefined();
    expect((await talkTo(w, 'anita')).find((p) => p.items.some((i: any) => i.code === 'moved_in'))).toBeUndefined();
  });

  it('goes by itself: once he has handed in what he was catching up on and two days have passed', async () => {
    const w = await week();
    await moveKabir(w);
    const kabir = await todo(w, 'kabir', 'Kabir Nair');
    const algebra = kabir.todo.find((x: any) => x.title === 'Algebra chapter 4');
    expect((await post(w, 'kabir', `/student/work/${algebra.workId}/submit`, { text: 'done', requestId: 'kabir-algebra' })).status).toBe(200);
    expect(await kabirIn(w)).toBeDefined(); // still new: the first two days
    vi.setSystemTime(new Date('2026-12-21T10:00:00+05:30'));
    expect(await kabirIn(w)).toBeUndefined();
  });

  it('stays while there is catch-up work open, and then goes after two weeks anyway', async () => {
    const w = await week();
    await moveKabir(w);
    vi.setSystemTime(new Date('2026-12-21T10:00:00+05:30')); // three days later, still not handed in
    expect((await kabirIn(w))?.items[0]).toMatchObject({ code: 'moved_in', title: '1 earlier task to catch up' });
    vi.setSystemTime(new Date('2027-01-05T10:00:00+05:30')); // 18 days
    expect(await kabirIn(w)).toBeUndefined();
  });

  it('is on the Alerts tab and in the morning briefing, and a tap goes to his history', async () => {
    const w = await week();
    await moveKabir(w);
    const alerts = (await w.api<any>('anita', '/alerts?for=teacher')).body.items;
    const row = alerts.find((i: any) => i.kind === 'moved');
    expect(row).toMatchObject({ title: 'Kabir Nair moved in from 8A', studentId: await studentId(w, 'Kabir Nair'), action: true });
    expect(row.detail).toContain('1 earlier task to catch up');
  });

  it('still lists him first if he is stuck on something, with both reasons', async () => {
    const w = await week();
    await moveKabir(w);
    const geometry = (await todo(w, 'kabir', 'Kabir Nair')).todo.find((x: any) => x.title === 'Geometry chapter 3');
    expect((await post(w, 'kabir', `/student/work/${geometry.workId}/action`, { action: 'block', note: 'I do not get angles' })).status).toBe(200);
    const k = await kabirIn(w);
    expect(k.items.map((i: any) => i.code)).toEqual(['stuck', 'moved_in']);
    expect((await talkTo(w, 'anita'))[0].name).toBe('Kabir Nair');
  });
});

describe('what the new teacher can see of his earlier work', () => {
  const history = (w: World, who: string, studentName = 'Kabir Nair') => studentId(w, studentName).then((id) => w.api<any>(who, `/teacher/students/${id}/history`));

  it('is the work in her subject from the other section, what was given, and what was left out', async () => {
    const w = await week();
    await moveKabir(w);
    const r = await history(w, 'anita');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: 'Kabir Nair', className: '8B', from: '8A' });
    expect(r.body.earlier.map((e: any) => [e.title, e.className]).sort()).toEqual([['Decimals chapter 3', '8A'], ['Fractions worksheet', '8A']]);
    expect(r.body.given.map((g: any) => g.title).sort()).toEqual(['Algebra chapter 4', 'Geometry chapter 3']);
    expect(r.body.skipped).toEqual([{ title: 'Fractions homework', subject: 'Maths', because: 'Fractions worksheet' }]);
  });

  it('shows titles and status, never what the student wrote', async () => {
    const w = await week();
    await moveKabir(w);
    const text = JSON.stringify((await history(w, 'anita')).body);
    expect(text).not.toContain('done, sir');
    expect(Object.keys((await history(w, 'anita')).body.earlier[0]).sort()).toEqual(['className', 'due', 'status', 'subject', 'title']);
  });

  it('is limited to her own subject: the English teacher sees none of the Maths', async () => {
    const w = await week();
    await w.join('farah');
    await moveKabir(w);
    const r = await history(w, 'farah');
    expect(r.status).toBe(200);
    expect(r.body.earlier).toEqual([]);
    expect(r.body.given).toEqual([]);
    expect(r.body.skipped).toEqual([]);
  });

  it('is only for a teacher of the section he is in now', async () => {
    const w = await week();
    await moveKabir(w);
    for (const who of ['prakash', 'vikram', 'meera', 'aarav', 'kabir']) expect((await history(w, who)).status, who).toBe(404);
    expect((await w.api<any>('anita', '/teacher/students/999999/history')).status).toBe(404);
    expect((await w.api<any>('anita', '/teacher/students/abc/history')).status).toBeGreaterThanOrEqual(400);
  });

  it('is not shown for a section he has since left', async () => {
    const w = await week();
    await moveKabir(w);
    await moveKabir(w, '8A');
    expect((await history(w, 'anita')).status).toBe(404);
    const back = await history(w, 'prakash');
    expect(back.status).toBe(200);
    expect(back.body.from).toBe('8B'); // the record belongs to the latest move
  });
});

describe('a student who leaves the section for good, or for now', () => {
  it('is a transfer certificate: each teacher of the section is told, and nobody else', async () => {
    const w = await week();
    const id = await studentId(w, 'Kabir Nair');
    expect((await post(w, 'meera', `/coordinator/students/${id}/transfer`, { note: 'TC no. 114', on: '2026-12-18' })).status).toBe(200);
    for (const who of ['prakash', 'vikram']) {
      const m = said(w, who, 'transfer certificate');
      expect(m, who).toHaveLength(1);
      expect(m[0].text).toContain('Kabir Nair');
      expect(m[0].text).toContain('left 8A');
    }
    expect(said(w, 'anita', 'Kabir')).toEqual([]); // 8B never had him
    expect(said(w, 'meera', 'transfer certificate')).toEqual([]);
    expect((await post(w, 'meera', `/coordinator/students/${id}/transfer`, { note: 'again' })).status).toBe(400);
    expect(said(w, 'prakash', 'transfer certificate')).toHaveLength(1); // the second tap told nobody twice
  });

  it('is made inactive: told as well, and again if it happens a second time', async () => {
    const w = await week();
    const id = await studentId(w, 'Kabir Nair');
    expect((await post(w, 'meera', `/coordinator/students/${id}/inactivate`)).status).toBe(200);
    expect(said(w, 'prakash', 'not active in 8A for now')).toHaveLength(1);
    expect((await post(w, 'meera', `/coordinator/students/${id}/activate`, { classId: await classId(w, '8A') })).status).toBe(200);
    expect((await post(w, 'meera', `/coordinator/students/${id}/inactivate`)).status).toBe(200);
    expect(said(w, 'prakash', 'not active in 8A for now')).toHaveLength(2);
  });

  it('is told for a student who was already inactive only once: making them transferred later says nothing more', async () => {
    const w = await week();
    const id = await studentId(w, 'Kabir Nair');
    await post(w, 'meera', `/coordinator/students/${id}/inactivate`);
    await post(w, 'meera', `/coordinator/students/${id}/transfer`, { note: 'TC' });
    expect(said(w, 'prakash', 'not active in 8A for now')).toHaveLength(1);
    expect(said(w, 'prakash', 'transfer certificate')).toEqual([]);
  });
});

describe('it stays cheap', () => {
  it('a move is a handful of round trips, whatever the size of the sections', async () => {
    const w = await week();
    await moveKabir(w);
    expect(w.invocations.at(-1)!.queries).toBeLessThan(40);
  });
});
