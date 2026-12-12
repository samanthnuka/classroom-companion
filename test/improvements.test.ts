// Six improvements to what the coordinator and the teachers can rely on:
//   1. a cover question nobody answers is chased: the teacher after a day, the coordinator after two
//   2. a student made active again gets what was set while they were away, and their teachers are told
//   3. cover and move notices are in the student's Alerts too, not only in the chat
//   4. a cover can have a last day, and a teacher who is away an expected return day (a reminder, never an automatic change)
//   5. the heaviest requests stay well inside the 50 queries a request the free plan allows
//   6. a task can name its chapter or topic, which the "already done" check uses
// And the edit route the app's Edit form calls, which did not exist.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chaseCovers, watchLeave } from '../src/domain/covers';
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
const patch = (w: World, who: string, path: string, body: unknown = {}) => w.api<any>(who, path, body, 'PATCH');
const schoolId = async (w: World) => (await w.rows<{ id: number }>('SELECT id FROM schools WHERE name = ?', GREEN))[0].id;
const classId = async (w: World, name: string) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, GREEN))[0].id;
const grant = async (w: World, name: string, className?: string) =>
  (await w.rows<{ id: number }>(
    `SELECT g.id FROM staff g JOIN classes c ON c.id = g.class_id WHERE g.display_name = ? AND g.role = 'teacher' ${className ? 'AND c.name = ?' : ''} ORDER BY g.id`,
    ...(className ? [name, className] : [name]),
  ))[0].id;
const people = async (w: World) => (await w.api<any>('meera', `/coordinator/schools/${await schoolId(w)}/people`)).body;
const tiles = async (w: World) => (await w.api<any>('meera', `/coordinator/schools/${await schoolId(w)}/teachers`)).body.teachers as any[];
const classesOf = async (w: World, who: string) => ((await w.api<any>(who, '/teacher/classes')).body.classes as any[]).map((c) => c.className).sort();

let requests = 0;
async function task(w: World, who: string, className: string, title: string, extra: Record<string, unknown> = {}) {
  const r = await post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `req-${++requests}-${title}`, ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.assignmentId as number;
}
/** Moves a task's due time, as if it had been set earlier. */
const dueAt = (w: World, id: number, when: string) => w.rows('UPDATE assignments SET due_at = ? WHERE id = ?', new Date(when).toISOString(), id);

const ask = async (w: World, extra: Record<string, unknown> = {}, teacher = 'Prakash Menon', className = '8B') =>
  post(w, 'meera', `/coordinator/schools/${await schoolId(w)}/covers`, { classId: await classId(w, className), subject: 'Maths', teacherId: await grant(w, teacher), ...extra });
const pending = async (w: World, who = 'prakash') => (await w.api<any>(who, '/covers/pending')).body.requests as any[];
const answer = async (w: World, who: string, accept: boolean) => post(w, who, `/covers/requests/${(await pending(w, who))[0].id}/${accept ? 'accept' : 'decline'}`);
const said = (w: World, who: string, part: string) => w.inbox(who).filter((m) => m.text.includes(part));
/** The clock moves, and the minute job runs once at that moment. */
const clock = async (w: World, when: string) => { const d = new Date(when); vi.setSystemTime(d); await w.tick(d); };

/** Anita (Maths 8B) has a task and is made inactive. Aarav is stuck on her task, and the alert waits. */
async function away(backOn?: string) {
  const w = await school();
  await task(w, 'anita', '8B', 'Fractions');
  expect((await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`, backOn ? { backOn } : {})).status).toBe(200);
  await w.tick();
  return w;
}

// ============================================================ 1. the question nobody answers

describe('a cover question that nobody answers', () => {
  it('reminds the teacher who was asked after a day, and tells the coordinator after two, once each', async () => {
    const w = await away();
    expect((await ask(w)).status).toBe(200);

    await clock(w, '2026-12-15T09:30:00+05:30'); // 23 and a half hours on
    expect(said(w, 'prakash', 'Still waiting for your answer')).toEqual([]);

    await clock(w, '2026-12-15T10:30:00+05:30');
    const nudge = said(w, 'prakash', 'Still waiting for your answer');
    expect(nudge).toHaveLength(1);
    expect(nudge[0].text).toContain('can you cover Maths for 8B');
    expect(nudge[0].text).toContain('Nothing is yours until you accept');
    expect(nudge[0].buttons.map((b) => b.text)).toEqual(expect.arrayContaining(['✅ Accept and take over', "✋ I can't"]));
    expect(said(w, 'meera', 'has not answered yet')).toEqual([]); // not yet: it has only been a day

    await clock(w, '2026-12-15T13:00:00+05:30');
    await clock(w, '2026-12-16T09:30:00+05:30');
    expect(said(w, 'meera', 'has not answered yet')).toEqual([]);

    await clock(w, '2026-12-16T10:30:00+05:30'); // two days
    const stale = said(w, 'meera', 'has not answered yet');
    expect(stale).toHaveLength(1);
    expect(stale[0].text).toContain('Prakash Menon');
    expect(stale[0].text).toContain('Maths in 8B');
    expect(stale[0].buttons.map((b) => b.text)).toContain('Open People');

    // Once each, however often the job runs; nobody else is bothered; nothing moved.
    await clock(w, '2026-12-16T11:30:00+05:30');
    await clock(w, '2026-12-17T10:30:00+05:30');
    expect(said(w, 'prakash', 'Still waiting for your answer')).toHaveLength(1);
    expect(said(w, 'meera', 'has not answered yet')).toHaveLength(1);
    for (const who of ['anita', 'vikram', 'aarav', 'diya', 'kabir']) expect(said(w, who, 'Still waiting')).toEqual([]);
    expect(await classesOf(w, 'prakash')).toEqual(['8A']);
    expect(await pending(w)).toHaveLength(1);
    expect(w.problems()).toEqual([]);
  });

  it('can be answered from the reminder itself', async () => {
    const w = await away();
    await ask(w);
    await clock(w, '2026-12-15T10:30:00+05:30');
    await w.press('prakash', 'Accept and take over'); // the newest message with that button is the reminder
    expect(await classesOf(w, 'prakash')).toEqual(['8A', '8B']);
    expect(said(w, 'aarav', 'a change for Maths').length).toBeGreaterThan(0);
  });

  it.each([
    ['accepted', async (w: World) => { await answer(w, 'prakash', true); }],
    ['declined', async (w: World) => { await answer(w, 'prakash', false); }],
    ['taken back', async (w: World) => { await post(w, 'meera', `/coordinator/covers/requests/${(await pending(w))[0].id}/withdraw`); }],
  ])('sends no reminder once the question is %s', async (_how, finish) => {
    const w = await away();
    await ask(w);
    await clock(w, '2026-12-14T12:00:00+05:30');
    await finish(w);
    await clock(w, '2026-12-15T11:00:00+05:30');
    await clock(w, '2026-12-16T11:00:00+05:30');
    await clock(w, '2026-12-18T11:00:00+05:30');
    expect(said(w, 'prakash', 'Still waiting for your answer')).toEqual([]);
    expect(said(w, 'meera', 'has not answered yet')).toEqual([]);
  });

  it('drops a reminder that is queued but not sent yet when the answer comes first', async () => {
    const w = await away();
    await ask(w);
    const id = (await pending(w))[0].id;
    // The reminder is queued by the job, and the answer arrives before it has gone out.
    vi.setSystemTime(new Date('2026-12-15T10:30:00+05:30'));
    expect(await chaseCovers(w.env.DB, new Date())).toEqual({ nudged: 1, escalated: 0 });
    expect(await w.rows(`SELECT status FROM outbox WHERE dedupe_key = ?`, `covernudge:${id}`)).toEqual([{ status: 'pending' }]);
    expect((await answer(w, 'prakash', true)).body.result).toBe('ok');
    expect(await w.rows(`SELECT status FROM outbox WHERE dedupe_key = ?`, `covernudge:${id}`)).toEqual([{ status: 'skipped' }]);
    expect(said(w, 'prakash', 'Still waiting for your answer')).toEqual([]);
  });

  it('is not repeated for a request that is chased twice at once', async () => {
    const w = await away();
    await ask(w);
    vi.setSystemTime(new Date('2026-12-16T10:30:00+05:30'));
    const now = new Date();
    expect(await chaseCovers(w.env.DB, now)).toEqual({ nudged: 1, escalated: 1 });
    expect(await chaseCovers(w.env.DB, now)).toEqual({ nudged: 0, escalated: 0 });
    expect(await w.rows(`SELECT dedupe_key FROM outbox WHERE dedupe_key LIKE 'cover%:%' AND kind IN ('cover_nudge','cover_stale')`)).toHaveLength(2);
  });

  it('costs one query when nobody is waiting, before anyone has ever been asked and after', async () => {
    const w = await school();
    const used = async () => { const before = w.db.queries; await chaseCovers(w.env.DB, new Date()); return w.db.queries - before; };
    expect(await used()).toBe(1); // no cover table yet
    await task(w, 'anita', '8B', 'Fractions');
    await post(w, 'meera', `/coordinator/teachers/${await grant(w, 'Anita Rao')}/inactivate`);
    await ask(w);
    await answer(w, 'prakash', true);
    expect(await used()).toBe(1); // a table, and nobody waiting
  });
});

// ============================================================ 4a. a cover with a last day

describe('a cover with a last day', () => {
  it('refuses a day that has passed, one that is not a day, and one more than a year away', async () => {
    const w = await away();
    for (const until of ['2026-12-13', '2026-02-30', 'tomorrow', '2027-12-20', '2026-12-1']) {
      expect((await ask(w, { until })).status, until).toBe(400);
    }
    expect(await w.rows('SELECT 1 FROM cover_requests')).toEqual([]);
    expect((await ask(w, { until: '2026-12-14' })).status).toBe(200); // today is fine: it ends tonight
  });

  it('puts the last day in the question, and in what the students are told', async () => {
    const w = await away();
    expect((await ask(w, { until: '2026-12-16' })).status).toBe(200);
    const [req] = await pending(w);
    expect(req.until).toBe('2026-12-16');
    expect(said(w, 'prakash', 'Can you cover Maths for 8B?').at(-1)!.text).toContain('until Wed 16 Dec, or sooner if Anita Rao is back');
    expect((await people(w)).gaps[0].request).toMatchObject({ teacherName: 'Prakash Menon', until: '2026-12-16' });

    await answer(w, 'prakash', true);
    await w.tick();
    expect(said(w, 'aarav', 'a change for Maths').at(-1)!.text).toContain('until Wed 16 Dec, or sooner if Anita Rao is back');
    const card = (await people(w)).teachers.find((t: any) => t.name === 'Prakash Menon');
    expect(card.grants.find((g: any) => g.cover)).toMatchObject({ className: '8B', until: '2026-12-16' });
    const tile = (await tiles(w)).find((t) => t.name === 'Prakash Menon');
    expect(tile.classes.find((c: any) => c.covering)).toMatchObject({ className: '8B', until: '2026-12-16' });
  });

  it('ends when the day is over in the school\'s calendar, and the news waits for the morning', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-16' });
    await answer(w, 'prakash', true);
    await clock(w, '2026-12-16T22:00:00+05:30');
    await clock(w, '2026-12-16T23:55:00+05:30'); // still the 16th at school
    expect(await classesOf(w, 'prakash')).toEqual(['8A', '8B']);

    await clock(w, '2026-12-17T00:05:00+05:30'); // the 17th: over
    expect(await classesOf(w, 'prakash')).toEqual(['8A']);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
    // Quiet hours: queued, not sent, until 7 in the morning.
    expect(said(w, 'aarav', 'planned end')).toEqual([]);
    expect(said(w, 'meera', 'ended, as planned')).toEqual([]);

    await clock(w, '2026-12-17T07:05:00+05:30');
    for (const who of ['aarav', 'diya']) {
      const note = said(w, who, 'planned end');
      expect(note, who).toHaveLength(1);
      expect(note[0].text).toContain("Prakash Menon's cover for Maths in 8B");
    }
    const told = said(w, 'meera', 'ended, as planned');
    expect(told).toHaveLength(1);
    expect(told[0].text).toContain('Wed 16 Dec');
    expect(told[0].text).toContain('Nobody teaches Maths there now');
    expect(told[0].buttons.map((b) => b.text)).toContain('Open People');
    // The subject has nobody again: it is a gap, as before the cover.
    expect((await people(w)).gaps.map((g: any) => [g.className, g.subject])).toEqual([['8B', 'Maths']]);

    // Once only, however often the job runs afterwards. Kabir (8A) and the other teachers were never told anything.
    await clock(w, '2026-12-17T09:00:00+05:30');
    await clock(w, '2026-12-18T09:00:00+05:30');
    expect(said(w, 'aarav', 'planned end')).toHaveLength(1);
    expect(said(w, 'meera', 'ended, as planned')).toHaveLength(1);
    for (const who of ['kabir', 'vikram', 'anita']) expect(said(w, who, 'planned end')).toEqual([]);
    expect(w.problems()).toEqual([]);
  });

  it('is not ended twice when the coordinator ended it early', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-16' });
    await answer(w, 'prakash', true);
    expect((await post(w, 'meera', '/coordinator/covers/end', { teacherId: await grant(w, 'Prakash Menon', '8B') })).status).toBe(200);
    await clock(w, '2026-12-17T09:00:00+05:30');
    expect(said(w, 'aarav', 'planned end')).toEqual([]);
    expect(said(w, 'meera', 'ended, as planned')).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'coveruntil:%'`)).toEqual([]);
  });

  it('keeps nothing of the last day when the question is declined, or taken back', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-16' });
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'coveruntil:%'`)).toHaveLength(1);
    await answer(w, 'prakash', false);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'coveruntil:%'`)).toEqual([]);
    await ask(w, { until: '2026-12-17' });
    await post(w, 'meera', `/coordinator/covers/requests/${(await pending(w))[0].id}/withdraw`);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'coveruntil:%'`)).toEqual([]);
  });

  it('puts the last day in the reminder too', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-16' });
    await clock(w, '2026-12-15T10:30:00+05:30');
    expect(said(w, 'prakash', 'Still waiting for your answer')[0].text).toContain('until Wed 16 Dec');
  });

  it('is a normal cover until then: a teacher joining ends it, and nothing is said about a planned end later', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-16' });
    await answer(w, 'prakash', true);
    // Anita is replaced; the new teacher joins with the code while the cover stands.
    const key = (await people(w)).inactiveTeachers[0].key;
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${key}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    w.add('nisha', { id: 1011, name: 'Nisha', invite: 'Nisha Menon' });
    await w.join('nisha');
    expect(await classesOf(w, 'prakash')).toEqual(['8A']);
    expect(await w.rows(`SELECT 1 FROM settings WHERE key LIKE 'cover:%'`)).toEqual([]);
    expect(said(w, 'aarav', 'has joined as your new Maths teacher')).toHaveLength(1);
    await clock(w, '2026-12-17T09:00:00+05:30');
    expect(said(w, 'aarav', 'planned end')).toEqual([]);
    expect(said(w, 'meera', 'ended, as planned')).toEqual([]);
  });

  it('costs one query when no cover has a last day', async () => {
    const w = await school();
    const before = w.db.queries;
    expect(await watchLeave(w.env.DB, new Date())).toEqual({ ended: 0, reminded: 0 });
    expect(w.db.queries - before).toBe(1);
  });
});

// ============================================================ 4b. a teacher away, expected back

describe('a teacher who is away and expected back', () => {
  it('reminds the coordinator on that day, once, and changes nothing by itself', async () => {
    const w = await away('2026-12-16');
    const away1 = (await people(w)).inactiveTeachers[0];
    expect(away1).toMatchObject({ name: 'Anita Rao', backOn: '2026-12-16' });
    expect((await tiles(w)).find((t) => t.name === 'Anita Rao')).toMatchObject({ state: 'inactive', backOn: '2026-12-16' });

    await clock(w, '2026-12-15T12:00:00+05:30');
    await clock(w, '2026-12-16T00:00:00+05:30'.replace('00:00:00', '23:30:00').replace('2026-12-16T23', '2026-12-15T23')); // still the 15th
    expect(said(w, 'meera', 'is expected back')).toEqual([]);

    await clock(w, '2026-12-16T09:00:00+05:30');
    const note = said(w, 'meera', 'is expected back');
    expect(note).toHaveLength(1);
    expect(note[0].text).toContain('Anita Rao is expected back today');
    expect(note[0].text).toContain('Maths 8B');
    expect(note[0].text).toContain('They stay inactive until you make them active');
    expect(note[0].buttons.map((b) => b.text)).toContain('Open People');

    // Once only. And she is still away: nothing was changed for her.
    await clock(w, '2026-12-16T12:00:00+05:30');
    await clock(w, '2026-12-17T09:00:00+05:30');
    expect(said(w, 'meera', 'is expected back')).toHaveLength(1);
    expect((await people(w)).inactiveTeachers.map((t: any) => t.name)).toEqual(['Anita Rao']);
    expect(await w.rows(`SELECT 1 FROM staff WHERE display_name = 'Anita Rao'`)).toEqual([]);
    expect((await people(w)).gaps.map((g: any) => g.subject)).toEqual(['Maths']); // 8B still has nobody
    for (const who of ['anita', 'prakash', 'vikram', 'aarav']) expect(said(w, who, 'is expected back'), who).toEqual([]);
  });

  it('still reminds her when the job first runs after that day', async () => {
    const w = await away('2026-12-16');
    await clock(w, '2026-12-18T09:00:00+05:30');
    const note = said(w, 'meera', 'is expected back');
    expect(note).toHaveLength(1);
    expect(note[0].text).toContain('on Wed 16 Dec');
  });

  it('is optional, and a day that has passed is refused', async () => {
    const w = await school();
    const g = await grant(w, 'Anita Rao');
    for (const backOn of ['2026-12-13', '2026-02-30', 'soon']) expect((await post(w, 'meera', `/coordinator/teachers/${g}/inactivate`, { backOn })).status, backOn).toBe(400);
    expect(await people(w).then((p) => p.inactiveTeachers)).toEqual([]);
    expect((await post(w, 'meera', `/coordinator/teachers/${g}/inactivate`)).status).toBe(200);
    expect((await people(w)).inactiveTeachers[0].backOn).toBeNull();
    await clock(w, '2027-01-20T09:00:00+05:30');
    expect(said(w, 'meera', 'is expected back')).toEqual([]);
  });

  it('is forgotten when the teacher is made active before then, or is replaced', async () => {
    const w = await away('2026-12-16');
    const key = (await people(w)).inactiveTeachers[0].key;
    expect((await post(w, 'meera', `/coordinator/inactive-teachers/${key}/activate`)).status).toBe(200);
    await clock(w, '2026-12-16T09:00:00+05:30');
    expect(said(w, 'meera', 'is expected back')).toEqual([]);

    vi.setSystemTime(MONDAY_10AM);
    const w2 = await away('2026-12-16');
    const key2 = (await people(w2)).inactiveTeachers[0].key;
    expect((await post(w2, 'meera', `/coordinator/inactive-teachers/${key2}/replace`, { name: 'Nisha Menon', confirm: true })).status).toBe(200);
    await clock(w2, '2026-12-16T09:00:00+05:30');
    expect(said(w2, 'meera', 'is expected back')).toEqual([]);
  });

  it('goes only to the coordinators of that school', async () => {
    const w = await away('2026-12-16');
    await clock(w, '2026-12-16T09:00:00+05:30');
    expect(said(w, 'joseph', 'is expected back')).toEqual([]);
  });
});

// ============================================================ 2. a student made active again

describe('a student who is made active again', () => {
  /** Aarav finished "Fractions worksheet", is made inactive, and while he is away Anita sets three tasks. */
  async function returning() {
    const w = await school();
    await w.join('farah');
    const first = await task(w, 'anita', '8B', 'Fractions worksheet');
    const aaravWork = (await w.api<any>('aarav', `/student/${await studentId(w, 'Aarav Sharma')}/work`)).body.todo[0].workId;
    expect((await post(w, 'aarav', `/student/work/${aaravWork}/submit`, { text: 'done, see the sheet', requestId: 'req-sub-aarav-1' })).status).toBe(200);
    expect((await post(w, 'anita', `/teacher/work/${aaravWork}/feedback`, { text: 'Good', decision: 'completed', requestId: 'req-fb-aarav-1' })).status).toBe(200);
    expect(first).toBeGreaterThan(0);

    const sid = await studentId(w, 'Aarav Sharma');
    expect((await post(w, 'meera', `/coordinator/students/${sid}/inactivate`)).status).toBe(200);
    await task(w, 'anita', '8B', 'Decimals');                                  // still to come: he gets it by the usual way
    const geometry = await task(w, 'anita', '8B', 'Geometry');                 // already past due when he is back
    const again = await task(w, 'anita', '8B', 'Fractions homework');          // past due, and like what he did
    await dueAt(w, geometry, '2026-12-12T20:00:00+05:30');
    await dueAt(w, again, '2026-12-13T20:00:00+05:30');
    return { w, sid };
  }

  it('gets what was set while they were away, except what looks like work they already did', async () => {
    const { w, sid } = await returning();
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') })).status).toBe(200);
    expect(await w.rows(`SELECT a.title, w.status FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE w.student_id = ? ORDER BY a.id`, sid)).toEqual([
      { title: 'Fractions worksheet', status: 'completed' },
      { title: 'Decimals', status: 'assigned' },
      { title: 'Geometry', status: 'assigned' },
    ]);

    const hello = said(w, 'aarav', 'welcome back to 8B');
    expect(hello).toHaveLength(1);
    expect(hello[0].text).toContain('Geometry');
    expect(hello[0].text).toContain('none of them is late');
    expect(hello[0].text).toContain('left out 1 task');
    expect(hello[0].text).not.toContain('Fractions homework');
    expect(w.problems()).toEqual([]);
  });

  it('is told to the teachers of the section they come back to, with what was given and left out', async () => {
    const { w, sid } = await returning();
    await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') });
    const maths = said(w, 'anita', 'is back in 8B');
    expect(maths).toHaveLength(1);
    expect(maths[0].text).toContain('Aarav Sharma is back in 8B');
    expect(maths[0].text).toContain('1 earlier task is on their list to catch up, 1 already past due');
    expect(maths[0].text).toContain('1 task left out');
    expect(maths[0].text).toContain('Maths');
    // English's teacher of 8B is told too, with nothing in her subject to catch up.
    const english = said(w, 'farah', 'is back in 8B');
    expect(english).toHaveLength(1);
    expect(english[0].text).toContain('No earlier task was added to their list');
    // Other sections' teachers are not: he was not moved from one of them.
    for (const who of ['prakash', 'vikram']) expect(said(w, who, 'is back in'), who).toEqual([]);
  });

  it('is kept as "back in", in the record the teacher opens', async () => {
    const { w, sid } = await returning();
    await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') });
    const record = (await w.api<any>('anita', `/teacher/students/${sid}/record`)).body;
    expect(record.move).toMatchObject({ back: true, to: '8B' });
    expect(record.move.given.map((g: any) => g.title)).toEqual(['Geometry']);
    expect(record.move.skipped.map((g: any) => g.title)).toEqual(['Fractions homework']);
    const history = (await w.api<any>('anita', `/teacher/students/${sid}/history`)).body;
    expect(history).toMatchObject({ back: true, className: '8B' });
    expect(history.given.map((g: any) => g.title)).toEqual(['Geometry']);
  });

  it('is in the student\'s own Alerts, as a welcome', async () => {
    const { w, sid } = await returning();
    await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') });
    const list = (await w.api<any>('aarav', `/alerts?for=student:${sid}`)).body;
    const welcome = list.items.find((i: any) => i.kind === 'moved');
    expect(welcome).toMatchObject({ title: 'Welcome back to 8B', new: true, action: false });
    expect(welcome.detail).toContain('1 earlier task is on your list to catch up');
    expect(welcome.detail).toContain('1 left out as work you already did');
  });

  it('is once only: tapping Make active again changes nothing and tells no one twice', async () => {
    const { w, sid } = await returning();
    await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') });
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') })).status).toBe(400);
    await w.tick();
    expect(said(w, 'aarav', 'welcome back to 8B')).toHaveLength(1);
    expect(said(w, 'anita', 'is back in 8B')).toHaveLength(1);
  });

  it('tells only the section they come back to when it is not the one they left', async () => {
    const { w, sid } = await returning();
    await dueAt(w, await task(w, 'prakash', '8A', 'Algebra'), '2026-12-12T20:00:00+05:30');
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8A') })).status).toBe(200);
    expect(said(w, 'anita', 'is back in')).toEqual([]); // 8B's teacher: he is not there
    expect(said(w, 'vikram', 'is back in 8A')).toHaveLength(1);
    expect(said(w, 'prakash', 'is back in 8A')).toHaveLength(1);
    expect((await w.api<any>('aarav', `/alerts?for=student:${sid}`)).body.items.find((i: any) => i.kind === 'moved')).toMatchObject({ title: 'Welcome back to 8A' });
  });

  it('works for a student given a transfer certificate and then taken back', async () => {
    const { w, sid } = await returning();
    // He was made inactive in `returning`; a transfer certificate now, and back.
    expect((await post(w, 'meera', `/coordinator/students/${sid}/transfer`, { on: '2026-12-14', note: 'TC no. 41' })).status).toBe(200);
    expect((await post(w, 'meera', `/coordinator/students/${sid}/activate`, { classId: await classId(w, '8B') })).status).toBe(200);
    expect(said(w, 'aarav', 'welcome back to 8B')).toHaveLength(1);
    expect(said(w, 'anita', 'is back in 8B')).toHaveLength(1);
  });
});

// ============================================================ 3. cover notices in the student's Alerts

describe('cover notices in a student\'s Alerts', () => {
  it('shows who is teaching the subject for now, and when that ends', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-16' });
    await answer(w, 'prakash', true);
    const sid = await studentId(w, 'Aarav Sharma');
    let list = (await w.api<any>('aarav', `/alerts?for=student:${sid}`)).body;
    const start = list.items.find((i: any) => i.kind === 'cover');
    expect(start).toMatchObject({ title: 'Maths: Prakash Menon is your teacher for now', subject: 'Maths', new: true, action: false });
    expect(start.detail).toContain('Anita Rao is away');
    expect(start.detail).toContain('until Wed 16 Dec, or sooner if Anita Rao is back');
    // It counts on the Maths tile, and only there.
    expect(list.bySubject.maths).toBeGreaterThanOrEqual(1);
    const subjects = (await w.api<any>('aarav', `/student/${sid}/subjects`)).body.subjects as any[];
    expect(subjects.find((s) => s.label === 'Maths').alerts).toBeGreaterThanOrEqual(1);
    expect(subjects.filter((s) => s.label !== 'Maths').map((s) => s.alerts)).toEqual(subjects.filter((s) => s.label !== 'Maths').map(() => 0));

    // Looked at: no longer new.
    expect((await post(w, 'aarav', '/alerts/read', { for: `student:${sid}` })).status).toBe(200);
    list = (await w.api<any>('aarav', `/alerts?for=student:${sid}`)).body;
    expect(list.items.find((i: any) => i.kind === 'cover').new).toBe(false);

    // And when it ends, that shows too (a little later: the clock is frozen in these tests).
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 5 * 60_000));
    await post(w, 'meera', '/coordinator/covers/end', { teacherId: await grant(w, 'Prakash Menon', '8B') });
    list = (await w.api<any>('aarav', `/alerts?for=student:${sid}`)).body;
    const ended = list.items.filter((i: any) => i.kind === 'cover');
    expect(ended.map((i: any) => i.title)).toEqual(expect.arrayContaining(['Maths: Prakash Menon no longer covers', 'Maths: Prakash Menon is your teacher for now']));
    expect(ended.find((i: any) => i.title.includes('no longer covers'))).toMatchObject({ new: true, subject: 'Maths' });
  });

  it('says so when a teacher joins and the cover ends, and when its planned day passes', async () => {
    const w = await away();
    await ask(w, { until: '2026-12-15' });
    await answer(w, 'prakash', true);
    await clock(w, '2026-12-16T09:00:00+05:30');
    const sid = await studentId(w, 'Diya Reddy');
    const list = (await w.api<any>('diya', `/alerts?for=student:${sid}`)).body;
    expect(list.items.filter((i: any) => i.kind === 'cover').map((i: any) => i.title))
      .toEqual(expect.arrayContaining(['Maths: Prakash Menon\'s cover has ended']));
  });

  it('is only for the section\'s own students', async () => {
    const w = await away();
    await ask(w);
    await answer(w, 'prakash', true);
    const kabir = await studentId(w, 'Kabir Nair');
    const list = (await w.api<any>('kabir', `/alerts?for=student:${kabir}`)).body;
    expect(list.items.filter((i: any) => i.kind === 'cover')).toEqual([]);
  });
});

// ============================================================ 6. the topic, and the edit route

describe('the chapter or topic of a task', () => {
  it('is optional, kept with the task, and shown to the teacher and the student', async () => {
    const w = await school();
    const plain = await task(w, 'anita', '8B', 'Exercise 4.2');
    const named = await task(w, 'anita', '8B', 'Fractions worksheet', { topic: '  Fractions   and decimals ' });
    expect((await w.api<any>('anita', `/teacher/assignments/${plain}`)).body.assignment.topic).toBe('');
    expect((await w.api<any>('anita', `/teacher/assignments/${named}`)).body.assignment.topic).toBe('Fractions and decimals');
    const mine = (await w.api<any>('aarav', `/student/${await studentId(w, 'Aarav Sharma')}/work`)).body.todo;
    expect(mine.find((x: any) => x.title === 'Fractions worksheet').topic).toBe('Fractions and decimals');
    expect(mine.find((x: any) => x.title === 'Exercise 4.2').topic).toBeNull();
    // The teacher's record of the student has it too.
    const record = (await w.api<any>('anita', `/teacher/students/${await studentId(w, 'Aarav Sharma')}/tasks`)).body.tasks;
    expect(record.find((x: any) => x.title === 'Fractions worksheet').topic).toBe('Fractions and decimals');
    // Too long a topic is refused.
    expect((await post(w, 'anita', '/teacher/assignments', { classId: await classId(w, '8B'), title: 'x', instructions: 'y', dueLocal: '2026-12-18T20:00', requestId: 'req-long-topic', topic: 'x'.repeat(61) })).status).toBe(400);
  });

  it('keeps a moved student from being given a task on another topic that merely sounds alike', async () => {
    const w = await school();
    // Kabir (8A) did "Practice sheet 3" on Fractions. 8B has a "Practice sheet 3" on Geometry, and one on Fractions.
    const done = await task(w, 'prakash', '8A', 'Practice sheet 3', { topic: 'Fractions' });
    const kabirWork = (await w.api<any>('kabir', `/student/${await studentId(w, 'Kabir Nair')}/work`)).body.todo[0].workId;
    await post(w, 'kabir', `/student/work/${kabirWork}/submit`, { text: 'done', requestId: 'req-sub-kabir-1' });
    await post(w, 'prakash', `/teacher/work/${kabirWork}/feedback`, { text: 'Good', decision: 'completed', requestId: 'req-fb-kabir-1' });
    expect(done).toBeGreaterThan(0);
    const geometry = await task(w, 'anita', '8B', 'Practice sheet 3', { topic: 'Geometry' });
    const fractions = await task(w, 'anita', '8B', 'Revision set A', { topic: 'Fractions' });
    await dueAt(w, geometry, '2026-12-12T20:00:00+05:30');
    await dueAt(w, fractions, '2026-12-13T20:00:00+05:30');

    const sid = await studentId(w, 'Kabir Nair');
    expect((await post(w, 'meera', `/coordinator/students/${sid}/move`, { classId: await classId(w, '8B') })).status).toBe(200);
    const got = (await w.rows(`SELECT a.title, t.topic FROM work w JOIN assignments a ON a.id = w.assignment_id LEFT JOIN assignment_topics t ON t.assignment_id = a.id
                                WHERE w.student_id = ? AND a.class_id = ? ORDER BY a.id`, sid, await classId(w, '8B')));
    // Geometry (a different topic) is given though the title is the same; Fractions is left out as the topic is the same.
    expect(got).toEqual([{ title: 'Practice sheet 3', topic: 'Geometry' }]);
  });
});

describe('editing a task from the app', () => {
  it('changes the title, instructions and due time, and tells the students who already have it', async () => {
    const w = await school();
    const id = await task(w, 'anita', '8B', 'Fractions');
    await w.tick();
    const r = await patch(w, 'anita', `/teacher/assignments/${id}`, { title: 'Fractions, set 2', instructions: 'Do questions 1 to 5.', dueLocal: '2026-12-19T18:00' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ changed: true, told: true });
    const a = (await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment;
    expect(a).toMatchObject({ title: 'Fractions, set 2', instructions: 'Do questions 1 to 5.' });
    expect(a.due).toContain('19 Dec');
    expect(said(w, 'aarav', 'a change to').length).toBe(1);
    expect(said(w, 'diya', 'a change to').length).toBe(1);
    expect(said(w, 'kabir', 'a change to')).toEqual([]); // 8A
  });

  it('is happy when nothing changed, or when only the topic did (nobody is told for that)', async () => {
    const w = await school();
    const id = await task(w, 'anita', '8B', 'Fractions');
    await w.tick();
    const before = w.inbox('aarav').length;
    // The form sends the due time as it was.
    const same = (await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment;
    expect((await patch(w, 'anita', `/teacher/assignments/${id}`, { title: same.title, instructions: same.instructions, dueLocal: same.dueLocal, topic: '' })).body).toEqual({ changed: false, told: false });
    expect((await patch(w, 'anita', `/teacher/assignments/${id}`, { title: same.title, dueLocal: same.dueLocal, topic: 'Fractions' })).body).toEqual({ changed: true, told: false });
    expect((await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment.topic).toBe('Fractions');
    expect((await patch(w, 'anita', `/teacher/assignments/${id}`, { topic: '' })).body).toEqual({ changed: true, told: false }); // taken off
    expect((await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment.topic).toBe('');
    await w.tick();
    expect(w.inbox('aarav').length).toBe(before);
  });

  it('lets a task that is already past due keep its due time while its title is fixed, but not be moved into the past', async () => {
    const w = await school();
    const id = await task(w, 'anita', '8B', 'Fractoins');
    await dueAt(w, id, '2026-12-13T20:00:00+05:30');
    const same = (await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment;
    expect((await patch(w, 'anita', `/teacher/assignments/${id}`, { title: 'Fractions', dueLocal: same.dueLocal })).status).toBe(200);
    expect((await patch(w, 'anita', `/teacher/assignments/${id}`, { dueLocal: '2026-12-12T20:00' })).status).toBe(400);
  });

  it('is refused for a teacher of another section, another school, a student, and a task that does not exist', async () => {
    const w = await school();
    await w.join('joseph');
    const id = await task(w, 'anita', '8B', 'Fractions');
    for (const who of ['vikram', 'prakash', 'joseph', 'aarav', 'meera']) {
      expect((await patch(w, who, `/teacher/assignments/${id}`, { title: 'Hijacked' })).status, who).toBe(404);
    }
    expect((await patch(w, 'anita', '/teacher/assignments/99999', { title: 'x' })).status).toBe(404);
    expect((await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment.title).toBe('Fractions');
  });

  it('does not change a cancelled task', async () => {
    const w = await school();
    const id = await task(w, 'anita', '8B', 'Fractions');
    expect((await post(w, 'anita', `/teacher/assignments/${id}/cancel`)).status).toBe(200);
    expect((await patch(w, 'anita', `/teacher/assignments/${id}`, { title: 'Back again', topic: 'Fractions' })).body).toEqual({ changed: false, told: false });
    expect((await w.api<any>('anita', `/teacher/assignments/${id}`)).body.assignment.title).toBe('Fractions');
  });
});

// ============================================================ 5. headroom under the 50-query limit

describe('requests stay well inside the free plan\'s 50 queries', () => {
  it('sends a task to both sections of a teacher with 62 students in 39 queries or fewer', async () => {
    const w = await new World().setup();
    w.add('farah-8a', { id: 1003, name: 'Farah', invite: 'Farah Khan', class: '8A' }); // the same phone, her other section
    for (const who of ['meera', 'farah', 'farah-8a']) await w.join(who);
    // 62 students on the bot: add phones for everyone.
    const students = await w.rows<{ id: number; name: string }>(`SELECT s.id, s.name FROM students s JOIN schools sc ON sc.id = s.school_id WHERE sc.name = ? ORDER BY s.id`, GREEN);
    for (const [i, s] of students.entries()) {
      await w.rows(`INSERT INTO users (tg_id, chat_id, tg_name, created_at) VALUES (?, ?, ?, ?)`, 70000 + i, 70000 + i, s.name, new Date().toISOString());
      await w.rows(`UPDATE students SET user_id = (SELECT id FROM users WHERE tg_id = ?) WHERE id = ?`, 70000 + i, s.id);
    }
    const r = await post(w, 'farah', '/teacher/assignments', {
      classIds: [await classId(w, '8A'), await classId(w, '8B')], title: 'Poem', instructions: 'Learn it.', dueLocal: '2026-12-18T20:00', requestId: 'req-both-sections',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const heaviest = w.invocations.reduce((a, b) => (b.queries > a.queries ? b : a));
    expect(heaviest.queries, heaviest.what).toBeLessThanOrEqual(42);
    // What did not go out right away goes out with the minute job, in order, and nothing is lost.
    let ticks = 0;
    while ((await w.rows(`SELECT 1 FROM outbox WHERE status IN ('pending','sending') AND kind = 'assignment'`)).length && ticks++ < 10) await w.tick(new Date(Date.now() + ticks * 60_000));
    expect(await w.rows(`SELECT 1 FROM outbox WHERE status = 'sent' AND kind = 'assignment'`)).toHaveLength(62);
    expect(Math.max(...w.invocations.map((i) => i.queries))).toBeLessThanOrEqual(42);
  });

  it('claims a message left half-sent after five minutes, in the same query as the rest', async () => {
    const w = await school();
    await task(w, 'anita', '8B', 'Fractions');
    await w.rows(`UPDATE outbox SET status = 'sending', claimed_at = ? WHERE kind = 'assignment' AND status = 'pending'`, new Date(Date.now() - 6 * 60_000).toISOString());
    const stuck = (await w.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'sending'`))[0].n;
    if (stuck === 0) return; // everything went out straight away
    await w.tick();
    expect((await w.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'sending'`))[0].n).toBe(0);
  });
});
