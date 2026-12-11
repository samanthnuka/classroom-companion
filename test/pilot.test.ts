// The pilot school in the brief: Grade 8, sections 8A and 8B, 62 students, six subject teachers,
// two teachers sharing 8B for English and Hindi, and a coordinator.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listOpenInvites } from '../src/admin/setup';
import { app } from '../src/index';
import { MONDAY_10AM, ORIGIN, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the pilot school', () => {
  it('is seeded at the size in the brief', async () => {
    const w = await new World().setup();
    const sizes = await w.rows(
      `SELECT c.name, COUNT(*) AS students FROM enrolments e JOIN classes c ON c.id = e.class_id JOIN schools s ON s.id = c.school_id
        WHERE s.name = 'Greenfield Public School' AND e.active = 1 GROUP BY c.name ORDER BY c.name`,
    );
    expect(sizes).toEqual([{ name: '8A', students: 31 }, { name: '8B', students: 31 }]);

    const invites = (await listOpenInvites(w.env.DB)).filter((i) => i.school === 'Greenfield Public School');
    expect(invites.filter((i) => i.role === 'student')).toHaveLength(62);
    expect(new Set(invites.filter((i) => i.role === 'teacher').map((i) => i.name)).size).toBe(6);
    expect(invites.filter((i) => i.role === 'teacher' && i.class === '8B').map((i) => i.subject).sort())
      .toEqual(['English', 'Hindi', 'Maths', 'Science']);
  });

  it('gives a teacher of two classes both of them from one account', async () => {
    const w = await new World().setup();
    const mine = (await listOpenInvites(w.env.DB)).filter((i) => i.name === 'Farah Khan');
    expect(mine.map((i) => i.class)).toEqual(['8A', '8B']);
    for (const invite of mine) {
      await w.say('farah', `/start ${invite.code}`);
      const welcome = await w.press('farah', 'Yes');
      expect(welcome[0].text).not.toContain('/switch'); // a second class is not a second role
    }
    const classes = (await w.api('farah', '/teacher/classes')).body.classes;
    expect(classes.map((c: any) => c.className)).toEqual(['8A', '8B']);
  });

  it('copes with the whole school joined and both classes busy, within the free plan', async () => {
    const w = await new World().setup();
    for (const who of ['anita', 'vikram', 'meera'] as const) await w.join(who);
    // Everyone gets a Telegram account without 62 round trips through /start.
    await w.env.DB.prepare(`INSERT INTO users (tg_id, chat_id, created_at) SELECT 9000 + id, 9000 + id, 'x' FROM students WHERE school_id = 1`).run();
    await w.env.DB.prepare(`UPDATE students SET user_id = (SELECT id FROM users WHERE tg_id = 9000 + students.id) WHERE school_id = 1`).run();
    const drain = async () => {
      for (let i = 0; i < 12; i++) await w.tick(); // the job sends 20 a minute
    };

    await w.say('anita', '8B maths: do exercise 4.2, bring it day after');
    await w.press('anita', 'Send to students');
    await w.say('vikram', '8A science: lab report, bring it day after');
    await w.press('vikram', 'Send to students');
    await drain();
    expect(new Set(w.sent.filter((m) => m.text.includes('homework')).map((m) => m.chatId)).size).toBe(62);
    vi.setSystemTime(new Date('2026-12-15T07:05:00+05:30'));
    await drain(); // morning digests and 62 reminders
    expect(new Set(w.sent.filter((m) => m.text.startsWith('🔔')).map((m) => m.chatId)).size).toBe(62);
    await w.api('meera', '/coordinator/schools/1');
    await w.say('anita', 'who is at risk this week?');

    const heaviest = w.invocations.reduce((a, b) => (b.queries > a.queries ? b : a));
    expect(heaviest.queries, `heaviest request: ${heaviest.what}`).toBeLessThanOrEqual(50);
    expect(Math.max(...w.sent.map((m) => m.text.length))).toBeLessThan(4096); // Telegram's limit
    expect(w.problems()).toEqual([]);
  });

  it('resets from the setup page within the free plan query limit', async () => {
    const w = await new World().setup();
    const before = w.db.queries;
    const res = await app.request(`${ORIGIN}/admin/setup`, { method: 'POST', body: JSON.stringify({ secret: 'setup-secret', action: 'reset' }) }, w.env);
    const used = w.db.queries - before; // the whole request, model check included
    expect(res.status).toBe(200);
    expect(used).toBeLessThanOrEqual(45); // the free plan allows 50
    expect(await w.rows('SELECT COUNT(*) AS n FROM students')).toEqual([{ n: 63 }]); // 62 and one at the other school
  });
});
