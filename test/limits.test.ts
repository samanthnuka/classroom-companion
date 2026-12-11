// The free Workers plan allows 50 D1 queries per request (a batch counts as one). This keeps
// every request and cron tick inside that with a full class, not just the two-student demo.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('free-plan limits', () => {
  it('stays within 50 database queries per request with a class of 31', async () => {
    const w = await new World().setup();
    for (const who of ['meera', 'anita', 'aarav', 'diya'] as const) await w.join(who);
    // Give the rest of 8B a Telegram account without 29 round trips through /start.
    const rest = `SELECT s.id FROM students s JOIN enrolments e ON e.student_id = s.id JOIN classes c ON c.id = e.class_id
                   WHERE c.name = '8B' AND s.user_id IS NULL AND s.school_id = 1`;
    await w.env.DB.prepare(`INSERT INTO users (tg_id, chat_id, created_at) SELECT 9000 + id, 9000 + id, 'x' FROM (${rest})`).run();
    await w.env.DB.prepare(`UPDATE students SET user_id = (SELECT id FROM users WHERE tg_id = 9000 + students.id) WHERE id IN (${rest})`).run();

    await w.say('anita', '8B maths: do exercise 4.2, bring it day after');
    await w.press('anita', 'Send to students');
    await w.tick();
    vi.setSystemTime(new Date('2026-12-14T16:00:00+05:30'));
    await w.tick(); // 31 silent students to nudge
    await w.tick();
    await w.say('anita', 'change of plan, due friday now');
    await w.press('anita', 'Apply');
    await w.tick();
    await w.api('anita', '/teacher/classes');
    await w.api('anita', '/teacher/today');
    await w.api('meera', '/coordinator/schools/1');
    await w.api('aarav', `/student/${await studentId(w, 'Aarav Sharma')}/work`);
    await w.say('aarav', 'I never got it, send again');
    vi.setSystemTime(new Date('2026-12-15T07:05:00+05:30'));
    await w.tick(); // morning digest and reminders together
    await w.say('anita', 'cancel the exercise');
    await w.press('anita', 'Yes, cancel');
    await w.tick();
    await w.tick();

    const heaviest = w.invocations.reduce((a, b) => (b.queries > a.queries ? b : a));
    expect(heaviest.queries, `heaviest request: ${heaviest.what}`).toBeLessThanOrEqual(50);
    // And everyone still got everything: 31 tasks, 31 changes, 31 cancellations.
    const sentTo = (text: string) => new Set(w.sent.filter((m) => m.text.includes(text)).map((m) => m.chatId)).size;
    expect([sentTo('new Maths homework'), sentTo('a change to'), sentTo('is cancelled')]).toEqual([31, 31, 31]);
    expect(w.problems()).toEqual([]);
  });
});
