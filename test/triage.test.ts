// "Who should I talk to first?" with every situation side by side in one full class.
// The order here is the one the README states; change both together.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
const ahead = (hours: number) => ago(-hours);

/** Anita's class of 31, everyone linked, three tasks, and every copy finished until a test says otherwise. */
async function classroom() {
  const w = await new World().setup();
  await w.join('anita');
  const run = (sql: string, ...params: unknown[]) => w.env.DB.prepare(sql).bind(...params).run();

  const unlinked = `SELECT s.id FROM students s JOIN enrolments e ON e.student_id = s.id JOIN classes c ON c.id = e.class_id
                     WHERE c.name = '8B' AND s.school_id = 1 AND s.user_id IS NULL`;
  await run(`INSERT INTO users (tg_id, chat_id, created_at) SELECT 9000 + id, 9000 + id, 'x' FROM (${unlinked})`);
  await run(`UPDATE students SET user_id = (SELECT id FROM users WHERE tg_id = 9000 + students.id) WHERE id IN (${unlinked})`);

  const [{ classId }] = (await w.api('anita', '/teacher/classes')).body.classes;
  const task: Record<string, number> = {};
  for (const title of ['later', 'tonight', 'yesterday']) {
    const res = await w.api('anita', '/teacher/assignments', {
      classId, title, instructions: title, dueLocal: '2026-12-31T20:00', requestId: `triage-${title}`,
    });
    task[title] = res.body.assignmentId;
  }
  await run('UPDATE assignments SET due_at = ? WHERE id = ?', ahead(10), task.tonight);
  await run('UPDATE assignments SET due_at = ? WHERE id = ?', ago(20), task.yesterday);
  await run(`UPDATE work SET status = 'completed', delivered_at = ?, seen_at = ?`, ago(30), ago(30));

  const set = (student: string, title: string, fields: Record<string, unknown>) => run(
    `UPDATE work SET ${Object.keys(fields).map((k) => `${k} = ?`).join(', ')}
      WHERE assignment_id = ? AND student_id = (SELECT id FROM students WHERE name = ? AND school_id = 1)`,
    ...Object.values(fields), task[title], student,
  );
  const silent = { status: 'assigned', seen_at: null };
  const read = async () => (await w.api('anita', '/teacher/today')).body;
  return { w, run, set, silent, read };
}

describe('who the teacher should talk to first', () => {
  it('ranks every kind of risk in the documented order', async () => {
    const { run, set, silent, read } = await classroom();
    // Entered in roll order, which is deliberately not the order of urgency.
    await set('Aarav Sharma', 'later', { status: 'needs_revision' });
    await set('Diya Reddy', 'later', { status: 'blocked', blocked_at: null }); // answered, still has time
    await set('Abhinav Rao', 'tonight', { status: 'assigned' }); // saw it, silent
    await set('Aisha Begum', 'tonight', silent);
    await set('Akshara Naidu', 'tonight', { status: 'assigned', flag: 'cant_upload' });
    await set('Anirudh Verma', 'yesterday', { status: 'in_progress' });
    await set('Ayesha Siddiqua', 'yesterday', { status: 'blocked', blocked_at: null }); // answered, now late
    await set('Bhargavi Goud', 'yesterday', silent);
    await set('Chaitanya Chowdary', 'yesterday', { status: 'assigned' });
    await set('Daniel Joseph', 'later', { status: 'assigned', flag: 'not_received' });
    await set('Eshaan Malhotra', 'later', silent);
    await run(`UPDATE users SET reachable = 0 WHERE id = (SELECT user_id FROM students WHERE name = 'Eshaan Malhotra')`);
    await set('Faizan Ahmed', 'later', { status: 'assigned', flag: 'question' });
    await set('Harika Reddy', 'later', { status: 'blocked', blocked_at: ago(1) });
    // Not for the list: silent with days to spare, working with days to spare, and a message still on its way.
    await set('Harpreet Kaur', 'later', silent);
    await set('Ishaan Nair', 'later', { status: 'in_progress' });
    await set('Kavya Pillai', 'tonight', { status: 'assigned', delivered_at: null, seen_at: null });

    const triage = await read();
    expect(triage.needsYou.map((p: any) => [p.name.split(' ')[0], p.items[0].code])).toEqual([
      ['Harika', 'stuck'],
      ['Faizan', 'question'],
      ['Eshaan', 'unreachable'],
      ['Daniel', 'not_received'],
      ['Chaitanya', 'overdue_silent'],
      ['Bhargavi', 'overdue_unseen'],
      ['Anirudh', 'overdue'],
      ['Ayesha', 'overdue_stuck'],
      ['Akshara', 'cant_upload'],
      ['Aisha', 'not_seen'],
      ['Abhinav', 'seen_silent'],
      ['Diya', 'stuck_answered'],
      ['Aarav', 'redo'],
    ]);
    expect(triage.noReply).toEqual(['Harpreet Kaur']);
    // Students, not tasks: 31 less the 13 above, the silent one and the one whose message has not arrived.
    expect(triage.onTrack).toBe(16);
  });

  it('describes each student by their most urgent task, and puts the one with more of them first', async () => {
    const { set, silent, read, w } = await classroom();
    // The lesser problem is on the task the database happens to return first.
    await set('Aarav Sharma', 'tonight', { status: 'needs_revision' });
    await set('Aarav Sharma', 'later', { status: 'blocked', blocked_at: ago(2) });
    await set('Diya Reddy', 'later', { status: 'blocked', blocked_at: ago(1) });

    const triage = await read();
    expect(triage.needsYou.map((p: any) => [p.name, p.items.map((i: any) => i.code)])).toEqual([
      ['Aarav Sharma', ['stuck', 'redo']],
      ['Diya Reddy', ['stuck']],
    ]);
    const [reply] = await w.say('anita', '/today');
    expect(reply.text).toContain('1. Aarav Sharma (8B) — Stuck · later (+1 more)');
  });
});

describe('on track', () => {
  it('does not count a student whose handed-in work is waiting for a check, so the tile and its list agree', async () => {
    // The case seen on the live app: one done, two handed in. The tile said "1 on track" and its list was empty.
    const { w, set, read } = await classroom();
    expect((await read()).onTrack).toBe(31);

    await set('Aarav Sharma', 'tonight', { status: 'submitted', submitted_at: ago(2) });
    await set('Aarav Sharma', 'yesterday', { status: 'submitted', submitted_at: ago(1) });

    const t = await read();
    expect(t.toReview.map((r: any) => r.name)).toEqual(['Aarav Sharma', 'Aarav Sharma']);
    expect(t.onTrack).toBe(30);
    expect(t.students.onTrack).toHaveLength(30);
    expect(t.students.onTrack.map((s: any) => s.name)).not.toContain('Aarav Sharma');

    // The students screen names him by the work to check, and lists him under "to review" with both pieces counted.
    const tile = (await w.api('anita', '/teacher/students')).body.classes[0].students.find((s: any) => s.name === 'Aarav Sharma');
    expect(tile).toMatchObject({ state: 'review', toReview: 2, done: 1 });
  });
});

describe('which classes the coordinator sees as falling behind', () => {
  it('flags a class only when under 60% of the work that came due this week is handed in', async () => {
    const { w, run } = await classroom();
    await w.join('meera');
    const class8B = async () =>
      (await w.api('meera', '/coordinator/schools/1')).body.classes.find((c: any) => c.name === '8B');
    // One task has come due: 31 copies, all handed in. Excuse one, which leaves 30.
    const due = `(SELECT id FROM assignments WHERE title = 'yesterday')`;
    const move = (to: string, count: number) => run(
      `UPDATE work SET status = ? WHERE id IN (SELECT id FROM work WHERE assignment_id = ${due} AND status = 'completed' LIMIT ?)`,
      to, count,
    );
    await move('excused', 1);

    await move('assigned', 12); // 18 of 30 handed in
    expect(await class8B()).toMatchObject({ completionRate: 60, fallingBehind: false });

    await move('needs_revision', 1); // 17 of 30: work sent back does not count
    expect(await class8B()).toMatchObject({ completionRate: 57, fallingBehind: true });
  });
});
