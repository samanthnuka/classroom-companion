// What happens after the teacher answers: no false escalation, replies by swiping, recent
// activity in the briefing, and teachers who have been invited but not joined.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/index';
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
  return w;
};
const alerts = (w: World) => w.inbox('anita').filter((m) => m.text.includes('is stuck') || m.text.includes('is still stuck'));
const sentKinds = async (w: World) => (await w.rows<{ kind: string }>('SELECT kind FROM reminders')).map((r) => r.kind);

describe('after the teacher answers a stuck student', () => {
  it('does not say the teacher has not replied, and hears "still stuck" again straight away', async () => {
    const w = await classroom();
    await w.say('aarav', 'stuck on question 5, not understanding the formula');
    await w.press('anita', 'Reply to student');
    await w.say('anita', 'Look at example 3 on page 52');
    expect(w.inbox('aarav').at(-1)!.text).toContain('Look at example 3');

    await w.api('anita', '/demo/remind', { hours: 5 });
    expect(await sentKinds(w)).toEqual([]);
    expect(alerts(w)).toHaveLength(1);
    const triage = (await w.api('anita', '/teacher/today')).body;
    expect(triage.needsYou[0].items[0]).toMatchObject({ code: 'stuck_answered' });

    await w.press('aarav', 'Still stuck');
    expect(alerts(w)).toHaveLength(2); // same hour as the first one
    expect((await w.api('anita', '/teacher/today')).body.needsYou[0].items[0].code).toBe('stuck');
    await w.api('anita', '/demo/remind', { hours: 5 });
    expect(await sentKinds(w)).toEqual(['blocked_checkin']);
  });

  it('checks in on a stuck student after the deadline instead of nagging about it', async () => {
    const w = await classroom();
    await w.say('aarav', 'stuck on question 5');
    await w.api('anita', '/demo/remind', { hours: 72 }); // due in 58 hours
    expect(await sentKinds(w)).toEqual(['blocked_checkin']);
  });
});

describe('alerts within the same hour', () => {
  const quoting = (w: World, words: string) => w.inbox('anita').filter((m) => m.text.includes(words)).length;

  it('passes on the detail a student adds after tapping "I\'m stuck"', async () => {
    const w = await classroom();
    await w.press('aarav', "I'm stuck");
    await w.press('aarav', "I'm stuck"); // a double tap is still one alert
    expect(alerts(w)).toHaveLength(1);
    const reply = await w.say('aarav', 'the formula in the second part');
    expect(reply[0].text).toContain("I've told Anita Rao");
    expect(quoting(w, 'the formula in the second part')).toBe(1);
  });

  it('passes on a second, different question, and the same one only once', async () => {
    const w = await classroom();
    let note = 'Asks which page';
    w.model = () => ({ intent: 'question', item: null, note, confidence: 0.9 });
    await w.say('aarav', 'which page?');
    await w.say('aarav', 'which page??');
    note = 'Asks whether diagrams are needed';
    await w.say('aarav', 'do we draw it?');
    expect([quoting(w, 'Asks which page'), quoting(w, 'diagrams are needed')]).toEqual([1, 1]);
  });
});

describe('after asking a student for their work', () => {
  const submitted = async (w: World) => (await w.rows<{ text: string | null }>('SELECT text FROM submissions')).map((s) => s.text);
  const asked = async () => {
    const w = await classroom();
    const reply = await w.say('aarav', 'done');
    expect(reply[0].text).toContain('Send a photo or file');
    return w;
  };

  it('does not file a question as the homework', async () => {
    const w = await asked();
    const reply = await w.say('aarav', 'which page was it?');
    expect(reply[0].text).toContain("I've also passed your question to Anita Rao");
    expect(await submitted(w)).toEqual([]);
    // One tap still hands it in, in case that really was the answer.
    await w.press('aarav', 'That was my answer');
    expect(await submitted(w)).toEqual(['which page was it?']);
  });

  it('does not file "ok mam" as the homework, and still takes the answer after it', async () => {
    const w = await asked();
    await w.say('aarav', 'ok mam');
    expect(await submitted(w)).toEqual([]);
    await w.say('aarav', '1) x = 7  2) x = 9');
    expect(await submitted(w)).toEqual(['1) x = 7  2) x = 9']);
  });

  it('takes anything it cannot classify as the work', async () => {
    const w = await asked();
    await w.say('aarav', 'x is seven and y is nine');
    expect(await submitted(w)).toEqual(['x is seven and y is nine']);
  });
});

describe('replying to an alert by swiping', () => {
  it('passes the reply to the student who is stuck, not to the task writer', async () => {
    const w = await classroom();
    await w.say('aarav', 'stuck on question 5');
    const alert = alerts(w)[0];
    const calls = w.modelCalls.length;
    const answer = await w.say('anita', 'Look at example 3', { reply_to_message: { message_id: alert.messageId } });
    expect(answer[0].text).toContain('Sent to the student');
    expect(w.inbox('aarav').at(-1)!.text).toContain('Look at example 3');
    expect(w.modelCalls).toHaveLength(calls);
  });

  it('treats a reply to a submission alert as feedback', async () => {
    const w = await classroom();
    await w.say('aarav', '1) x = 7  2) x = 9');
    const alert = w.inbox('anita').find((m) => m.text.includes('submitted'))!;
    const asked = await w.say('anita', 'Neat work', { reply_to_message: { message_id: alert.messageId } });
    expect(asked[0].text).toContain('Mark it as?');
    await w.press('anita', 'Complete');
    expect(w.inbox('aarav').at(-1)!.text).toContain('Neat work');
  });
});

describe('the briefing and the views', () => {
  it('says what students did in the last 24 hours', async () => {
    const w = await classroom();
    expect((await w.say('anita', '/today'))[0].text).toContain('Last 24 h: nothing new from students');
    await w.say('aarav', 'stuck on question 5');
    expect((await w.say('anita', '/today'))[0].text).toContain('Last 24 h: 1 got stuck');
    await w.say('aarav', '1) x = 7');
    expect((await w.say('anita', '/today'))[0].text).toContain('Last 24 h: 1 handed in');
    expect((await w.api('anita', '/teacher/today')).body.recent).toEqual({ handedIn: 1, stuck: 0, asked: 0 });
  });

  it('shows the coordinator teachers who were invited but have not joined', async () => {
    const w = await classroom();
    await w.join('meera');
    const { classes } = (await w.api('meera', '/coordinator/schools/1')).body;
    const byName = Object.fromEntries(classes.map((c: any) => [c.name, c]));
    expect(byName['8B'].teachers).toBe('Anita Rao (Maths)');
    expect(byName['8B'].invited).toContain('Farah Khan (English)');
    expect(byName['8B'].invited).not.toContain('Anita Rao');
    expect(byName['8A'].invited.split(', ')).toHaveLength(4);
  });

  it('marks work handed in after the due time', async () => {
    const w = await classroom();
    vi.setSystemTime(new Date('2026-12-17T10:00:00+05:30')); // due was 16 Dec
    await w.say('aarav', '1) x = 7');
    const [{ id }] = await w.rows<{ id: number }>('SELECT id FROM assignments');
    const detail = (await w.api('anita', `/teacher/assignments/${id}`)).body;
    expect(detail.work.find((x: any) => x.name === 'Aarav Sharma')).toMatchObject({ workId: await workId(w, 'Aarav Sharma'), late: true });
    expect(detail.work.find((x: any) => x.name === 'Diya Reddy').late).toBe(false);
  });
});

describe('server logs', () => {
  it('carry no names or message text, while the Activity tab keeps them', async () => {
    const w = await classroom();
    await w.say('aarav', 'which page is it?');
    w.model = () => '{"intent": Aarav says which page';
    await w.say('aarav', 'my mother will send the photo');
    const printed = JSON.stringify(w.logs);
    for (const secret of ['Aarav', 'Anita', 'Asks which page', 'mother']) expect(printed).not.toContain(secret);
    expect(w.events()).toEqual(expect.arrayContaining(['student_linked', 'flag_question', 'model_failure']));
    const feed = (await w.api('anita', '/teacher/activity')).body.events;
    expect(feed.find((e: any) => e.type === 'flag_question').detail).toBe('Asks which page it was');
  });
});

describe('submitted files', () => {
  it('shows a photo in the app but only lets a web page be downloaded', async () => {
    const w = await classroom();
    await w.photo('aarav', 'p1');
    await w.say('aarav', '', { document: { file_id: 'f2', file_unique_id: 'u2', file_name: 'answers.html', mime_type: 'text/html' } });
    const ids = (await w.rows<{ id: number }>('SELECT id FROM submissions ORDER BY id')).map((r) => r.id);
    const served = async (id: number) => {
      const res = await app.request(`/api/submissions/${id}/file`, { headers: { authorization: `tma ${w.initData('anita')}` } }, w.env);
      return [res.status, res.headers.get('content-type'), res.headers.get('content-disposition')];
    };
    expect(await served(ids[0])).toEqual([200, 'image/jpeg', 'inline']);
    expect(await served(ids[1])).toEqual([200, 'application/octet-stream', 'attachment']);
  });
});

describe('quiet hours', () => {
  it('does not nudge about a task whose message is only being sent now', async () => {
    const w = new World();
    await w.setup();
    await w.join('anita');
    await w.join('aarav');
    vi.setSystemTime(new Date('2026-12-14T22:30:00+05:30'));
    await w.say('anita', TASK);
    await w.press('anita', 'Send to students');
    const me = (await w.api('aarav', '/me')).body.students[0].studentId;
    await w.api('aarav', `/student/${me}/work`); // sees it in the app that night
    const before = w.inbox('aarav').length;
    vi.setSystemTime(new Date('2026-12-15T07:00:00+05:30'));
    await w.tick(new Date());
    const morning = w.inbox('aarav').slice(before).map((m) => m.text);
    expect(morning).toHaveLength(1);
    expect(morning[0]).toContain('new Maths homework');
  });
});

describe('"I never got it"', () => {
  it('sends the soonest five again and says how many more there are', async () => {
    const w = await classroom(); // one task already
    for (let i = 2; i <= 7; i++) { await w.say('anita', TASK); await w.press('anita', 'Send to students'); }
    const reply = await w.say('aarav', 'My son says he never got the assignment. Please send again.');
    expect(reply[0].text).toContain('5 due soonest. 2 more are in the app');
    expect(reply).toHaveLength(6);
  });
});

describe('a photo with a caption', () => {
  it('is not counted as finished work when the caption says they are stuck', async () => {
    const w = await classroom();
    const reply = await w.photo('aarav', 'p9', 'mam stuck on this one');
    expect(reply[0].text).toContain("you're stuck");
    expect((await w.rows<{ status: string }>('SELECT status FROM work WHERE student_id IN (SELECT id FROM students WHERE name = ?)', 'Aarav Sharma'))[0].status).toBe('blocked');
    expect(alerts(w)).toHaveLength(1);
    const [{ id }] = await w.rows<{ id: number }>('SELECT id FROM assignments');
    const mine = (await w.api('anita', `/teacher/assignments/${id}`)).body.work.find((x: any) => x.name === 'Aarav Sharma');
    expect(mine.submissions).toMatchObject([{ kind: 'photo', hasFile: true }]);

    const done = await w.press('aarav', 'That was my finished work');
    expect(done[0].text).toContain('Received for');
    expect((await w.rows<{ status: string }>("SELECT status FROM work WHERE status = 'submitted'"))).toHaveLength(1);
    expect((await w.rows('SELECT id FROM submissions'))).toHaveLength(1);
  });

  it('is the submission when the caption does not ask for help', async () => {
    const w = await classroom();
    const reply = await w.photo('aarav', 'p10', 'here is my work');
    expect(reply[0].text).toContain('Received for');
  });
});
