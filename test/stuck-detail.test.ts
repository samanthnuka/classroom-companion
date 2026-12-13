// A student who says they are stuck (by voice, by a button or in the app), then adds what part is confusing.
// What the teacher is told, what the history says, and what the numbers count.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, workId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const TASK = '8B maths: do exercise 4.2 q1 to q8, bring it day after.';
const classroom = async () => {
  const w = await new World().setup();
  await w.join('anita');
  await w.join('aarav');
  await w.say('anita', TASK);
  await w.press('anita', 'Send to students');
  // The model reads the voice note as "stuck", in its own short words.
  w.model = () => ({ intent: 'blocked', item: null, note: 'Student stuck on the maths task', confidence: 0.9 });
  return w;
};

const lines = async (w: World) => (await w.rows<{ type: string }>(`SELECT type FROM events WHERE type IN ('work_blocked','stuck_detail') ORDER BY id`)).map((e) => e.type);
const alertsTo = (w: World, who: 'anita') => w.inbox(who).filter((m) => m.text.includes('is stuck') || m.text.includes('is still stuck'));
const today = async (w: World) => (await w.api('anita', '/teacher/today')).body;
const noteOf = async (w: World) => (await w.rows<{ note: string | null }>('SELECT note FROM work'))[0].note;

describe('a stuck student adds detail', () => {
  it('says how to answer and what to write, and keeps the history to one "Stuck" and one "Added detail"', async () => {
    const w = await classroom();
    const told = await w.voice('aarav', 'mujhe yeh samajh nahi aa raha');
    expect(told[0].text).toBe('🎙 I heard: “mujhe yeh samajh nahi aa raha”'); // shown back first
    expect(told[1].text).toContain("I've told Anita Rao you're stuck");
    expect(told[1].buttons.map((b) => b.text)).toContain('Add more detail');

    const ask = await w.press('aarav', 'Add more detail');
    expect(ask[0].text).toContain('What part is confusing?');
    expect(ask[0].text).toContain('voice note'); // how: typed or spoken
    expect(ask[0].text).toContain("I don't know how to start"); // what: an example of a good answer
    expect(await lines(w)).toEqual(['work_blocked']); // asking for the detail is not a second "stuck"
    expect(alertsTo(w, 'anita')).toHaveLength(1);

    const reply = await w.say('aarav', 'how to write and what to write');
    expect(reply[0].text).toContain("I've told Anita Rao: “how to write and what to write”");
    expect(await lines(w)).toEqual(['work_blocked', 'stuck_detail']);
    expect(await noteOf(w)).toBe('how to write and what to write');
    // What was added still reaches the teacher, once.
    expect(alertsTo(w, 'anita')).toHaveLength(2);
    expect(w.inbox('anita').filter((m) => m.text.includes('how to write and what to write'))).toHaveLength(1);
  });

  it('takes a voice note as the detail, not as the finished work', async () => {
    const w = await classroom();
    await w.voice('aarav', 'mujhe yeh samajh nahi aa raha');
    await w.press('aarav', 'Add more detail');
    const reply = await w.voice('aarav', "I can't think of what to write");
    expect(reply[0].text).toBe("🎙 I heard: “I can't think of what to write”");
    expect(reply[1].text).toContain("I've told Anita Rao: “I can't think of what to write”");
    expect(await noteOf(w)).toBe("I can't think of what to write");
    expect(await w.rows('SELECT id FROM submissions')).toEqual([]);
    expect((await w.rows<{ status: string }>('SELECT status FROM work'))[0].status).toBe('blocked');
    expect(await lines(w)).toEqual(['work_blocked', 'stuck_detail']);
    // Asked once: the next message is not taken as more detail.
    expect(await w.rows('SELECT user_id FROM chat_state')).toEqual([]);
  });

  it('does not hand in a voice note that cannot be read while it is waiting for the detail', async () => {
    const w = await classroom();
    await w.voice('aarav', 'mujhe yeh samajh nahi aa raha');
    await w.press('aarav', 'Add more detail');
    const reply = await w.voice('aarav', ''); // cannot be read
    expect(reply[0].text).toContain('Please type what is confusing');
    expect(await w.rows('SELECT id FROM submissions')).toEqual([]);
    // Still waiting: typing it works.
    expect((await w.say('aarav', 'the second question'))[0].text).toContain('“the second question”');
    expect(await noteOf(w)).toBe('the second question');
  });

  it('cuts a long voice note short when it shows it back', async () => {
    const w = await classroom();
    const reply = await w.voice('aarav', 'word '.repeat(200));
    expect(reply[0].text.startsWith('🎙 I heard: “word word')).toBe(true);
    expect(reply[0].text.endsWith('…”')).toBe(true);
    expect(reply[0].text.length).toBeLessThan(330);
  });

  it('does not say it heard a voice note that could not be read', async () => {
    const w = await classroom();
    const reply = await w.voice('aarav', '');
    expect(reply.some((m) => m.text.includes('I heard'))).toBe(false);
    // The recording is kept as the answer instead of being lost.
    expect((await w.rows<{ kind: string }>('SELECT kind FROM submissions')).map((s) => s.kind)).toEqual(['voice']);
  });

  it('counts a double tap once, and the detail after it as added detail', async () => {
    const w = await classroom();
    await w.press('aarav', "I'm stuck");
    await w.press('aarav', "I'm stuck");
    expect(await lines(w)).toEqual(['work_blocked']);
    expect(alertsTo(w, 'anita')).toHaveLength(1);
    await w.say('aarav', 'the formula in the second part');
    expect(await lines(w)).toEqual(['work_blocked', 'stuck_detail']);
    expect(alertsTo(w, 'anita')).toHaveLength(2);
  });

  it('is the same in the app: the button twice is one stuck, a new note is added detail', async () => {
    const w = await classroom();
    const id = await workId(w, 'Aarav Sharma');
    await w.api('aarav', `/student/work/${id}/action`, { action: 'block' });
    await w.api('aarav', `/student/work/${id}/action`, { action: 'block' });
    await w.api('aarav', `/student/work/${id}/action`, { action: 'block', note: 'question 5' });
    expect(await lines(w)).toEqual(['work_blocked', 'stuck_detail']);
    expect(await noteOf(w)).toBe('question 5');
  });

  it('shows the teacher and the coordinator "Added detail" as the student\'s own', async () => {
    const w = await classroom();
    await w.join('meera');
    await w.press('aarav', "I'm stuck");
    await w.say('aarav', 'the formula in the second part');
    const aarav = (await w.rows<{ id: number }>('SELECT id FROM students WHERE name = ?', 'Aarav Sharma'))[0].id;
    for (const [who, path] of [['anita', `/teacher/students/${aarav}/activity`], ['meera', `/coordinator/students/${aarav}/activity`]] as const) {
      const events = (await w.api(who, path)).body.events as { type: string; by: string | null }[];
      expect(events.filter((e) => e.type === 'work_blocked')).toHaveLength(1);
      expect(events.find((e) => e.type === 'stuck_detail')).toMatchObject({ by: 'student' });
    }
  });
});

describe('what the numbers count', () => {
  it('counts students, not messages: a student already on the list stays one, and the stuck count is one task', async () => {
    const w = await classroom();
    await w.say('aarav', 'stuck on question 5, not understanding the formula');
    await w.press('anita', 'Reply to student');
    await w.say('anita', 'Look at example 3 on page 52');
    // Stuck, answered: still waiting to hear back, so they are on the list, but not "got stuck" in the last 24 hours.
    let t = await today(w);
    expect(t.needsYou.map((p: any) => [p.name, p.items[0].code])).toEqual([['Aarav Sharma', 'stuck_answered']]);
    expect(t.recent.stuck).toBe(0);

    // They say it by voice, still stuck: the same one student, now at the top with their words.
    await w.voice('aarav', 'I still do not get it');
    await w.press('aarav', 'Add more detail');
    await w.say('aarav', 'how to write and what to write');
    t = await today(w);
    expect(t.needsYou).toHaveLength(1);
    expect(t.needsYou[0].items).toHaveLength(1);
    expect(t.needsYou[0].items[0]).toMatchObject({ code: 'stuck', label: 'Stuck: how to write and what to write' });
    expect(t.recent.stuck).toBe(1);
    // Said once more, in new words: still one student, one task, one "got stuck", and not another "Stuck" line.
    await w.say('aarav', 'still not clear');
    t = await today(w);
    expect([t.needsYou.length, t.needsYou[0].items.length, t.recent.stuck]).toEqual([1, 1, 1]);
    expect(await lines(w)).toEqual(['work_blocked', 'work_blocked', 'stuck_detail', 'stuck_detail']);
  });

  it('does not push back the clock the check-in runs on when a stuck student adds detail', async () => {
    const w = await classroom();
    await w.say('aarav', 'stuck on question 5');
    const first = (await w.rows<{ blocked_at: string }>('SELECT blocked_at FROM work'))[0].blocked_at;
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 2 * 3600_000));
    await w.say('aarav', 'it is the second part');
    expect((await w.rows<{ blocked_at: string }>('SELECT blocked_at FROM work'))[0].blocked_at).toBe(first);
  });
});
