// The minimum live scenario from the brief (§9), step by step.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, workId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const TASK = '8B maths: do exercise 4.2 q1 to q8, bring it day after. Those who did the extra sheet last week can skip q8.';

describe('minimum live scenario', () => {
  it('runs end to end: assign, change, blocked vs silent, submit, feedback, refusals', async () => {
    const w = await new World().setup();

    // 1. A teacher and two students of 8B; one links, one has not yet.
    await w.join('anita');
    const welcome = await w.join('aarav');
    expect(welcome![0].text).toContain('Welcome, Aarav'); // roster name, not the phone owner's

    // 2. Relative deadline, confirmed before anything is sent, then changed.
    const draft = await w.say('anita', TASK);
    expect(draft[0].text).toContain('Due Wed 16 Dec, 8:00 pm');
    expect(draft[0].text).toContain('Whole class (31) — 30 not joined yet');
    expect(w.inbox('aarav').filter((m) => m.text.includes('Exercise'))).toHaveLength(0); // nothing yet

    const published = await w.press('anita', 'Send to students');
    expect(published[0].text).toContain('Not joined yet: Abhinav Rao, Aisha Begum, Akshara Naidu and 27 more');
    expect(w.inbox('aarav').at(-1)!.text).toContain('Due Wed 16 Dec, 8:00 pm');

    await w.say('anita', 'Change of plan, maths is due Friday now');
    expect(w.inbox('anita').at(-1)!.text).toContain('Wed 16 Dec, 8:00 pm → Fri 18 Dec, 8:00 pm');
    await w.press('anita', 'Apply');
    expect(w.inbox('aarav').at(-1)!.text).toContain('Wed 16 Dec, 8:00 pm → Fri 18 Dec, 8:00 pm');

    // 3. One student reports progress then gets stuck; the other joins and stays silent.
    await w.say('aarav', 'working on it, done 3 questions');
    const stuck = await w.say('aarav', 'stuck on question 5, not understanding the formula');
    expect(stuck[0].text).toContain("I've told Anita Rao");
    expect(w.inbox('anita').at(-1)!.text).toContain('Aarav Sharma (8B) is stuck');
    await w.join('diya');
    expect(w.inbox('diya').at(-1)!.text).toContain('Due Fri 18 Dec'); // gets the corrected version

    // 4. The reminder job treats blocked and silent differently.
    const before = { aarav: w.inbox('aarav').length, diya: w.inbox('diya').length, anita: w.inbox('anita').length };
    const run = await w.api('anita', '/demo/remind', { hours: 5 });
    const byStudent = Object.fromEntries(run.body.lines.filter((l: any) => l.outcome === 'sent').map((l: any) => [l.student, l.detail]));
    expect(byStudent).toEqual({ 'Aarav Sharma': 'blocked_checkin', 'Diya Reddy': 'silent_nudge' });
    expect(run.body.summary).toContain('• 29 students, not linked yet'); // one line, not 29
    expect(run.body.summary).toContain('Diya Reddy — ');
    expect(run.body.summary).toContain('“did you see this?” nudge');
    expect(run.body.summary).not.toContain('_'); // no internal names in front of a teacher
    expect(w.inbox('aarav').slice(before.aarav)[0].text).toContain('your teacher knows you are stuck');
    expect(w.inbox('diya').slice(before.diya)[0].text).toContain('did you see this one');
    expect(w.inbox('anita').slice(before.anita)[0].text).toContain('is still stuck');

    // Running it again sends nothing twice.
    const again = await w.api('anita', '/demo/remind', { hours: 5 });
    expect(again.body.lines.filter((l: any) => l.outcome === 'sent')).toHaveLength(0);
    expect(again.body.summary).not.toContain('_');

    const triage = (await w.api('anita', '/teacher/today')).body;
    expect(triage.needsYou.map((p: any) => [p.name, p.items[0].code])).toEqual([['Aarav Sharma', 'stuck']]);

    // 5. Submit a photo; teacher gives feedback; both app views show the final state.
    const got = await w.photo('aarav', 'photo-1');
    expect(got[0].text).toContain('Received for "Exercise 4.2');
    expect(w.inbox('anita').at(-1)!.text).toContain('Aarav Sharma (8B) submitted');
    await w.press('anita', 'Give feedback');
    expect(w.inbox('anita').at(-2)!.text).toContain('[sendPhoto '); // the work itself, in the chat
    await w.say('anita', 'Good work. Check the sign in question 5.');
    await w.press('anita', 'Complete');
    const feedback = w.inbox('aarav').at(-1)!;
    expect(feedback.text).toContain('Check the sign in question 5');
    expect(feedback.text).toContain('Marked complete');

    // Checked and complete: the student keeps a line in a log and a count, not the work. The teacher's words stay beside the line for a
    // week (text only); they reached the student as the message above, too.
    const mine = (await w.api('aarav', `/student/${await studentId(w, 'Aarav Sharma')}/work`)).body;
    expect(mine.done[0]).toMatchObject({ status: 'completed', log: true, instructions: '', submissions: [], files: [] });
    expect(mine.done[0].feedback).toHaveLength(1);
    expect(mine.done[0].feedback[0]).toMatchObject({ decision: 'completed', files: [] });
    expect(mine.done[0].feedback[0].text).toContain('question 5');
    expect(mine.done[0].feedbackUntil).toBeTruthy();
    expect(mine.finished.total).toBe(1);
    // The teacher's record of the student keeps all of it: the answer and the feedback.
    const record = (await w.api('anita', `/teacher/students/${await studentId(w, 'Aarav Sharma')}/tasks`)).body;
    expect(record.tasks[0]).toMatchObject({ status: 'completed', submissions: [{ kind: 'photo' }] });
    expect(record.tasks[0].feedback[0].text).toContain('question 5');
    const assignment = (await w.rows<{ id: number }>('SELECT id FROM assignments'))[0].id;
    const detail = (await w.api('anita', `/teacher/assignments/${assignment}`)).body;
    expect(detail.work).toHaveLength(31); // the whole of 8B
    expect(detail.work.filter((x: any) => x.linked).map((x: any) => [x.name, x.status])).toEqual([['Aarav Sharma', 'completed'], ['Diya Reddy', 'assigned']]);

    // 6. Wrong people and wrong classes are refused on the server.
    await w.join('vikram'); // teaches 8A only
    await w.join('joseph'); // another school
    await w.join('kabir');
    const aaravWork = await workId(w, 'Aarav Sharma');
    const diya = await studentId(w, 'Diya Reddy');
    for (const [who, path, body] of [
      ['vikram', `/teacher/assignments/${assignment}`, undefined],
      ['joseph', `/teacher/assignments/${assignment}`, undefined],
      ['vikram', `/teacher/work/${aaravWork}/feedback`, { text: 'x', decision: 'completed', requestId: 'req-00000001' }],
      ['aarav', `/student/${diya}/work`, undefined],
      ['aarav', `/student/work/${await workId(w, 'Diya Reddy')}/submit`, { text: 'not mine', requestId: 'req-00000002' }],
      ['kabir', `/student/work/${aaravWork}/action`, { action: 'block' }],
      ['aarav', `/teacher/assignments/${assignment}`, undefined],
      ['aarav', '/demo/remind', { hours: 0 }],
    ] as const) {
      const res = await w.api(who, path, body);
      expect([who, path, res.status]).toEqual([who, path, 404]);
    }
    const refused = await w.say('vikram', TASK);
    expect(refused[0].text).toContain('You don’t teach 8B');
    const forged = await w.tap('kabir', `pub:${assignment}`);
    expect(forged[0].text).toContain("isn't available to you");
    expect((await w.api('joseph', '/teacher/today')).body.total).toBe(0);
    expect((await w.rows('SELECT * FROM assignments'))).toHaveLength(1);
    expect((await w.rows("SELECT * FROM events WHERE type = 'access_denied'")).length).toBeGreaterThanOrEqual(8);

    // The logs the brief asks for.
    expect(w.events()).toEqual(expect.arrayContaining(['assignment_created', 'reminder_sent', 'submission_received', 'feedback_sent', 'triage_viewed']));
    expect(w.problems()).toEqual([]);
  });

  it('lets a coordinator see class health for their own school only, without student work', async () => {
    const w = await new World().setup();
    await w.join('meera');
    await w.join('anita');
    await w.join('aarav');
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');

    const schools = await w.rows<{ id: number; name: string }>('SELECT id, name FROM schools ORDER BY id');
    const own = await w.api('meera', `/coordinator/schools/${schools[0].id}`);
    expect(own.status).toBe(200);
    expect(own.body.classes.map((c: any) => [c.name, c.students, c.linked])).toEqual([['8A', 31, 0], ['8B', 31, 1]]);
    expect(JSON.stringify(own.body)).not.toContain('exercise 4.2');
    expect((await w.api('meera', `/coordinator/schools/${schools[1].id}`)).status).toBe(404);
    const assignment = (await w.rows<{ id: number }>('SELECT id FROM assignments'))[0].id;
    expect((await w.api('meera', `/teacher/assignments/${assignment}`)).status).toBe(404);

    // Moving a student excuses old unfinished work and they stop appearing in the old class.
    const classes = await w.rows<{ id: number; name: string }>('SELECT id, name FROM classes WHERE school_id = ? ORDER BY name', schools[0].id);
    const aarav = await studentId(w, 'Aarav Sharma');
    expect((await w.api('meera', `/coordinator/students/${aarav}/move`, { classId: classes[0].id })).status).toBe(200);
    expect((await w.rows('SELECT status FROM work WHERE student_id = ?', aarav))[0]).toMatchObject({ status: 'excused' });
    expect((await w.api('anita', '/teacher/today')).body.needsYou.map((p: any) => p.name)).not.toContain('Aarav Sharma');
    expect(w.problems()).toEqual([]);
  });
});
