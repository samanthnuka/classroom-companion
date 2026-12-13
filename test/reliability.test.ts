// Real-world conditions: retries, double taps, quiet hours, restarts, Telegram failures,
// bad codes and forged sign-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listOpenInvites, runSetup } from '../src/admin/setup';
import { validateInitData } from '../src/api/auth';
import { app } from '../src/index';
import { POLICY } from '../src/policy';
import { MONDAY_10AM, ORIGIN, PEOPLE, TOKEN, workId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const TASK = '8B maths: do exercise 4.2 q1 to q8, bring it day after.';
const classroom = async () => {
  const w = await new World().setup();
  await w.join('anita');
  await w.join('aarav');
  await w.join('diya');
  return w;
};
const assigned = (w: World, who: 'aarav' | 'diya') => w.inbox(who).filter((m) => m.text.includes('Exercise 4.2'));

describe('duplicates', () => {
  it('ignores a redelivered update and a double-tapped send', async () => {
    const w = await classroom();
    const update = w.update('anita', { text: TASK });
    await w.deliver(update);
    await w.deliver(update); // Telegram retry
    expect(await w.rows('SELECT id FROM assignments')).toHaveLength(1);
    expect(w.events()).toContain('duplicate_ignored');

    await w.press('anita', 'Send to students');
    const second = await w.press('anita', 'Send to students');
    expect(second[0].text).toContain('Already sent');
    expect(assigned(w, 'aarav')).toHaveLength(1);
  });

  it('sends what a request queued before that request ends, as the clock moves during it', async () => {
    const w = await classroom();
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    w.env.DB.prepare = (sql: string) => { vi.setSystemTime(Date.now() + 5); return prepare(sql); };
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    expect(assigned(w, 'aarav')).toHaveLength(1);
  });

  it('adds each demo school once, however often setup is run', async () => {
    const w = await new World().setup();
    const before = await listOpenInvites(w.env.DB);
    await runSetup(w.env, 'seed', ORIGIN);
    expect(await listOpenInvites(w.env.DB)).toEqual(before);
    expect(await w.rows('SELECT id FROM schools')).toHaveLength(2);
  });

  it('keeps one copy of a photo sent twice and pings the teacher once', async () => {
    const w = await classroom();
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    await w.photo('aarav', 'same');
    const again = await w.photo('aarav', 'same');
    expect(again[0].text).toContain('already sent');
    expect(await w.rows('SELECT id FROM submissions')).toHaveLength(1);
    await w.photo('diya', 'other');
    expect(w.inbox('anita').filter((m) => m.text.includes('submitted'))).toHaveLength(1);
  });
});

describe('quiet hours and background jobs', () => {
  it('holds messages from 9pm to 7am, then sends the corrected version once', async () => {
    const w = await classroom();
    vi.setSystemTime(new Date('2026-12-14T22:30:00+05:30'));
    await w.say('anita', TASK);
    const reply = await w.press('anita', 'Send to students');
    expect(reply[0].text).toContain('quiet hours');
    expect(assigned(w, 'aarav')).toHaveLength(0);

    await w.say('anita', 'Change of plan, due Friday now'); // changed before anyone received it
    await w.press('anita', 'Apply');
    await w.tick(new Date('2026-12-15T06:59:00+05:30'));
    expect(assigned(w, 'aarav')).toHaveLength(0);

    vi.setSystemTime(new Date('2026-12-15T07:01:00+05:30'));
    await w.tick();
    await w.tick();
    expect(assigned(w, 'aarav')).toHaveLength(1);
    expect(assigned(w, 'aarav')[0].text).toContain('Fri 18 Dec'); // rendered at send time
    expect(w.problems()).toEqual([]);
  });

  it('releases held messages when the coordinator changes quiet hours', async () => {
    const w = await classroom();
    await w.join('meera');
    vi.setSystemTime(new Date('2026-12-14T23:00:00+05:30'));
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    expect(assigned(w, 'aarav')).toHaveLength(0);
    const school = (await w.rows<{ id: number }>("SELECT id FROM schools WHERE name LIKE 'Greenfield%'"))[0].id;
    expect((await w.api('meera', `/coordinator/schools/${school}/settings`, { quietStart: '00:00', quietEnd: '00:00' })).status).toBe(200);
    expect(assigned(w, 'aarav')).toHaveLength(1);
  });

  it('carries on from the database after a restart without repeating reminders', async () => {
    const w = await classroom();
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');

    // Task sent Monday 10am, due Wednesday 8pm. The Worker keeps no memory between runs,
    // so every tick below is also the "after a restart" case.
    const reminders = () => w.inbox('aarav').filter((m) => m.text.startsWith('🔔'));
    for (const [time, total, why] of [
      ['2026-12-14T16:00', 1, 'silent for four hours'],
      ['2026-12-15T17:00', 1, 'only one early nudge per deadline'],
      ['2026-12-16T08:00', 2, 'due today'],
      ['2026-12-16T20:30', 3, 'just overdue'],
      ['2026-12-17T09:00', 3, 'no repeats'],
    ] as const) {
      vi.setSystemTime(new Date(`${time}:00+05:30`));
      await w.tick();
      await w.tick();
      expect([why, reminders().length]).toEqual([why, total]);
    }
    expect(reminders().at(-1)!.text).toContain('Was due');
  });

  it('never exceeds two reminders a day, however many tasks are open', async () => {
    const w = await classroom();
    for (const n of [1, 2, 3]) {
      await w.say('anita', `8B maths: worksheet ${n}, bring it tomorrow`);
      await w.press('anita', 'Send to students');
    }
    for (const hour of ['15', '16', '19', '20']) {
      vi.setSystemTime(new Date(`2026-12-14T${hour}:30:00+05:30`));
      await w.tick();
    }
    expect(w.inbox('aarav').filter((m) => m.text.startsWith('🔔'))).toHaveLength(2);
  });

  it('does not remind about finished or cancelled work', async () => {
    const w = await classroom();
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    await w.photo('aarav', 'done');
    await w.say('anita', 'cancel the maths exercise');
    await w.press('anita', 'Yes, cancel it');
    expect(w.inbox('diya').at(-1)!.text).toContain('is cancelled');
    vi.setSystemTime(new Date('2026-12-15T17:00:00+05:30'));
    await w.tick();
    expect(w.inbox('diya').filter((m) => m.text.startsWith('🔔'))).toHaveLength(0);
  });
});

describe('Telegram failures', () => {
  it('retries a failed send and delivers it exactly once', async () => {
    const w = await classroom();
    let failures = 1;
    w.failSend = (chat) => (chat === PEOPLE.aarav.id && failures-- > 0 ? 500 : null);
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    expect(assigned(w, 'aarav')).toHaveLength(0);
    expect(assigned(w, 'diya')).toHaveLength(1);

    vi.setSystemTime(new Date('2026-12-14T10:05:00+05:30'));
    await w.tick();
    await w.tick();
    expect(assigned(w, 'aarav')).toHaveLength(1);
  });

  it('does not count a student who has never replied as on track', async () => {
    const w = await classroom();
    await w.say('anita', TASK); // due in two days, so nothing is urgent yet
    await w.press('anita', 'Send to students');
    await w.say('aarav', 'got it');
    const triage = (await w.api('anita', '/teacher/today')).body;
    expect(triage).toMatchObject({ needsYou: [], noReply: ['Diya Reddy'], onTrack: 1 });
    expect((await w.say('anita', '/today'))[0].text).toContain('No reply yet, nothing due soon: Diya Reddy');
  });

  it('tells the teacher when a student has blocked the bot', async () => {
    const w = await classroom();
    w.failSend = (chat) => (chat === PEOPLE.diya.id ? 403 : null);
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    const triage = (await w.api('anita', '/teacher/today')).body;
    expect(triage.needsYou[0]).toMatchObject({ name: 'Diya Reddy' });
    expect(triage.needsYou[0].items[0].code).toBe('unreachable');
    expect(w.events()).toContain('send_failed');
  });
});

describe('identity and access', () => {
  it('refuses used, expired and guessed codes, then rate limits', async () => {
    const w = await new World().setup();
    const code = await w.code('aarav');
    await w.join('aarav');
    expect((await w.say('stranger', `/start ${code}`))[0].text).toContain("didn't work");

    const diyaCode = await w.code('diya');
    vi.setSystemTime(new Date('2027-01-15T10:00:00+05:30')); // past the 14-day expiry
    expect((await w.say('stranger', diyaCode))[0].text).toContain("didn't work");
    for (let i = 0; i < 4; i++) await w.say('stranger', 'CC-AAAA-BBBB');
    expect((await w.say('stranger', 'CC-AAAA-BBBB'))[0].text).toContain('Too many wrong codes');
  });

  it('tells a linked child who taps their invite link again that they are already linked, and does not count it as a wrong code', async () => {
    const w = await new World().setup();
    const code = await w.code('aarav');
    await w.join('aarav');
    for (let i = 0; i < 7; i++) {
      const reply = await w.say('aarav', `/start ${code}`);
      expect(reply[0].text).toContain('already linked');
      expect(reply[0].text).not.toContain("didn't work");
    }
    expect(w.events()).not.toContain('invite_failed');
    expect((await w.say('aarav', 'ok got it'))[0].text).not.toContain('Too many');
    // Another phone with the same, used code is still refused, and it counts against that phone.
    expect((await w.say('stranger', code))[0].text).toContain("didn't work");
    expect(await w.rows('SELECT user_id FROM students WHERE name = ?', 'Aarav Sharma')).not.toEqual([{ user_id: null }]);
  });

  it('answers the second tap of a double-tapped "Yes, that is me" with "already linked", and links once', async () => {
    const w = await new World().setup();
    await w.say('aarav', `/start ${await w.code('aarav')}`);
    await w.press('aarav', 'Yes');
    const second = await w.press('aarav', 'Yes');
    expect(second[0].text).toContain('already linked');
    expect(await w.rows(`SELECT id FROM events WHERE type = 'student_linked'`)).toHaveLength(1);
    expect(await w.rows(`SELECT id FROM events WHERE type = 'invite_failed'`)).toHaveLength(0);
  });

  it('does not say "already linked" once the coordinator has reset the link', async () => {
    const w = await new World().setup();
    await w.join('meera');
    const code = await w.code('aarav');
    await w.join('aarav');
    const studentId = (await w.rows<{ id: number }>('SELECT id FROM students WHERE name = ?', 'Aarav Sharma'))[0].id;
    expect((await w.api('meera', `/students/${studentId}/reinvite`, {})).status).toBe(200);
    expect((await w.say('aarav', `/start ${code}`))[0].text).toContain("didn't work");
  });

  it('lets the person reject the wrong invite and warns the teacher', async () => {
    const w = await new World().setup();
    await w.join('anita');
    await w.say('stranger', `/start ${await w.code('aarav')}`);
    await w.press('stranger', 'No');
    expect(w.inbox('anita').at(-1)!.text).toContain("that's not me");
    expect(await w.rows('SELECT user_id FROM students WHERE name = ?', 'Aarav Sharma')).toEqual([{ user_id: null }]);
  });

  it('keeps a subject teacher out of another subject, even in a shared class', async () => {
    const w = await classroom();
    await w.join('farah'); // English, also 8B
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    await w.photo('aarav', 'page');
    const [{ id }] = await w.rows<{ id: number }>('SELECT id FROM assignments');
    const [{ id: file }] = await w.rows<{ id: number }>('SELECT id FROM submissions');
    const work = await workId(w, 'Aarav Sharma');

    expect((await w.api('farah', '/teacher/assignments')).body.assignments).toEqual([]);
    expect((await w.api('farah', '/teacher/today')).body.total).toBe(0);
    for (const res of [
      await w.api('farah', `/teacher/assignments/${id}`),
      await w.api('farah', `/teacher/assignments/${id}/cancel`, {}),
      await w.api('farah', `/teacher/work/${work}/feedback`, { text: 'ok', decision: 'completed', requestId: 'forged-request-1' }),
      await w.api('farah', `/submissions/${file}/file`),
    ]) expect(res.status).toBe(404);
    await w.tap('farah', `cxl:${id}`); // a forged button does nothing either
    expect(await w.rows('SELECT status FROM assignments')).toEqual([{ status: 'published' }]);
    expect((await w.api('anita', `/teacher/assignments/${id}`)).status).toBe(200);
  });

  it('says whose chat it has become when an account gains a second role', async () => {
    const w = await classroom();
    expect(w.inbox('anita').some((m) => m.text.includes('more than one role'))).toBe(false);
    await w.say('anita', `/start ${await w.code('kabir')}`);
    const linked = await w.press('anita', 'Yes');
    expect(linked[0].text).toContain("This chat is now Kabir's. Send /switch to change.");
  });

  it('handles one family phone with two students', async () => {
    const w = await classroom();
    await w.say('aarav', `/start ${await w.code('kabir')}`); // sibling on the same phone
    await w.press('aarav', 'Yes');
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    await w.say('aarav', '/switch');
    expect(w.inbox('aarav').at(-1)!.buttons.map((b) => b.text).join()).toContain('Kabir Nair');
    // A reply to Aarav's homework message is about Aarav, even while chatting as Kabir.
    const homework = assigned(w, 'aarav')[0];
    await w.say('aarav', 'stuck, not understanding', { reply_to_message: { message_id: homework.messageId } });
    const status = await w.rows<{ status: string }>('SELECT status FROM work WHERE id = ?', await workId(w, 'Aarav Sharma'));
    expect(status[0].status).toBe('blocked');
  });

  it("takes feedback typed after the teacher's button as the teacher's, even while chatting as a child", async () => {
    const w = await classroom();
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    await w.say('aarav', '1) x = 7  2) x = 9');
    await w.say('anita', `/start ${await w.code('kabir')}`); // the teacher's own child
    await w.press('anita', 'Yes');
    await w.press('anita', 'Give feedback');
    const asked = await w.say('anita', 'Good work, show your steps');
    expect(asked[0].text).toContain('Mark it as?');
    await w.press('anita', 'Complete');
    expect(w.inbox('aarav').at(-1)!.text).toContain('Good work, show your steps');
  });

  it('does not chase a student who asked a question or said they will show it in class', async () => {
    const w = await classroom();
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    await w.say('diya', 'stuck on question 5, not understanding the formula');
    await w.press('diya', 'show it in class');
    await w.say('aarav', 'which page was it?');

    const reminders = () => ['aarav', 'diya'].flatMap((who) => w.inbox(who as 'aarav').filter((m) => m.text.startsWith('🔔')));
    await w.api('anita', '/demo/remind', { hours: 5 });
    expect(reminders()).toEqual([]);
    expect(w.inbox('anita').some((m) => m.text.includes('still stuck'))).toBe(false);
    const list = (await w.say('anita', '/today'))[0].text;
    expect(list).toContain('Diya Reddy (8B) — Will show it in class');
    expect(list).not.toContain('Stuck: Will show it in class');

    // The teacher's answer clears the question; the student still counts as having replied.
    await w.press('anita', 'Reply');
    await w.say('anita', 'Page 42');
    await w.api('anita', '/demo/remind', { hours: 5 });
    expect(reminders()).toEqual([]);
    expect(await w.rows("SELECT w.id FROM work w JOIN students s ON s.id = w.student_id WHERE w.status = 'assigned' AND s.user_id IS NOT NULL")).toHaveLength(0);
  });

  it('rejects a webhook without the secret and a forged or stale Mini App sign-in', async () => {
    const w = await new World().setup();
    expect((await w.deliver(w.update('stranger', { text: 'hi' }), 'wrong')).status).toBe(403);

    const good = w.initData('aarav');
    expect(await validateInitData(good, TOKEN)).toMatchObject({ id: PEOPLE.aarav.id });
    expect(await validateInitData(good.replace(String(PEOPLE.aarav.id), String(PEOPLE.anita.id)), TOKEN)).toBeNull();
    expect(await validateInitData(w.initData('aarav', { token: '999:OTHER' }), TOKEN)).toBeNull();
    expect(await validateInitData(w.initData('aarav', { authDate: Math.floor(Date.now() / 1000) - 90_000 }), TOKEN)).toBeNull();
    expect((await app.request('/api/me', {}, w.env)).status).toBe(401);
    const setup = await app.request('/admin/setup', { method: 'POST', body: JSON.stringify({ secret: 'nope', action: 'reset' }) }, w.env);
    expect(setup.status).toBe(403);
  });
});

describe('policy numbers', () => {
  it('chase a cover request in order: the teacher first, the coordinator later, and keep a week of feedback', () => {
    expect(POLICY.coverNudgeAfterHours).toBeGreaterThan(0);
    expect(POLICY.coverEscalateAfterHours).toBeGreaterThan(POLICY.coverNudgeAfterHours);
    expect(POLICY.feedbackVisibleDays).toBe(7);
  });
});

describe('growth', () => {
  it('still reminds about the newest task when old overdue work fills the reminder pass', async () => {
    const w = await classroom();
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    const days = (n: number) => new Date(Date.now() + n * 86400_000).toISOString();
    // 1,100 old tasks, all long overdue, left open for one student.
    await w.env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100)
       INSERT INTO assignments (school_id, class_id, teacher_id, subject, title, instructions, due_at, status, created_at, source_key)
       SELECT a.school_id, a.class_id, a.teacher_id, a.subject, 'Old ' || n.i, '', ?, 'published', ?, 'old:' || n.i
         FROM n, assignments a WHERE a.id = 1`,
    ).bind(days(-4), days(-6)).run();
    await w.env.DB.prepare(
      `INSERT INTO work (assignment_id, student_id, status, delivered_at, updated_at)
       SELECT a.id, s.id, 'assigned', ?, ? FROM assignments a, students s WHERE a.title LIKE 'Old %' AND s.name = 'Aarav Sharma'`,
    ).bind(days(-6), days(-6)).run();

    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 5 * 3600_000));
    await w.tick();
    expect(w.inbox('diya').at(-1)!.text).toContain('Exercise 4.2');
    const sent = await w.rows<{ title: string }>('SELECT a.title FROM reminders r JOIN work wk ON wk.id = r.work_id JOIN assignments a ON a.id = wk.assignment_id');
    expect(sent.map((r) => r.title.startsWith('Exercise 4.2'))).toEqual([true, true]); // one per student
  });

  it('gets every teacher a morning briefing, however many teachers there are', async () => {
    const w = await classroom();
    const at = new Date('2026-12-15T07:00:00+05:30');
    vi.setSystemTime(at);
    const stamp = at.toISOString();
    await w.env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
       INSERT INTO users (tg_id, chat_id, tg_name, created_at) SELECT 50000 + i, 50000 + i, 'T' || i, ? FROM n`,
    ).bind(stamp).run();
    await w.env.DB.prepare(
      `INSERT INTO staff (school_id, user_id, role, class_id, subject, display_name, created_at)
       SELECT c.school_id, u.id, 'teacher', c.id, 'Subject ' || u.id, u.tg_name, ? FROM users u, classes c
        WHERE u.tg_id > 50000 AND c.id = (SELECT MIN(id) FROM classes)`,
    ).bind(stamp).run();
    // One briefing a minute, inside a three-hour morning window: 101 teachers take under two hours, so all get one.
    for (let i = 0; i < 110; i++) await w.tick(new Date(at.getTime() + i * 60_000));
    const done = await w.rows<{ n: number }>("SELECT COUNT(DISTINCT dedupe_key) AS n FROM outbox WHERE kind = 'digest'");
    expect(done[0].n).toBe(101); // Anita and the 100 added here
  });
});
