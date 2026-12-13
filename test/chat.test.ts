// Chat behaviour that takes more than one message: classes named together, pages and photos,
// a shared phone, the coordinator's question, and the messages that used to get no answer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel } from './helpers/fake-model';
import { MONDAY_10AM, PEOPLE, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const text = (sent: { text: string }[]) => sent.map((s) => s.text).join('\n');
const between = (user: string) => /<message>([\s\S]*)<\/message>/.exec(user)?.[1] ?? '';

describe('classes named together', () => {
  const twoSections = async () => {
    const w = await new World().setup();
    w.add('farah8a', { ...PEOPLE.farah, class: '8A' }); // the same person and phone, second class
    await w.join('farah');
    await w.join('farah8a');
    let className: string | null = null;
    w.model = (system, user) => (system.startsWith('You turn one Telegram message')
      ? { intent: 'create_assignment', confidence: 0.95, class_name: className, subject: null, title: 'Poem', instructions: 'Learn the poem', deadline: { type: 'relative', days: 2 }, student_names: [], assignment_number: null }
      : fakeModel(system, user));
    const say = (message: string, modelHeard: string | null = null) => { className = modelHeard; return w.say('farah', message); };
    return { w, say };
  };

  it('gives a teacher of one subject in both sections a task for each, on one card', async () => {
    const { w, say } = await twoSections();
    for (const message of ['8A and B: learn the poem', 'both sections: learn the poem']) {
      const [card] = await say(message, '8A and 8B');
      expect(card.text).toContain('Draft for 8A + 8B · English');
      expect(card.buttons.map((b) => b.text)).toEqual(expect.arrayContaining(['8A', '8B', '● Both', '✅ Send to 8A and 8B (62)']));
    }
    // Always a task per section, never one task for two.
    expect(await w.rows('SELECT c.name FROM assignments a JOIN classes c ON c.id = a.class_id ORDER BY a.id')).toEqual(
      [{ name: '8A' }, { name: '8B' }, { name: '8A' }, { name: '8B' }]);
  });

  it('does not read a textbook exercise as two classes', async () => {
    const { w, say } = await twoSections();
    const reply = await say('Do exercise 8A and 8B from the book');
    expect(reply[0].text).toBe('Which class is this for?');
    // Farah takes English in both sections, so "Both" is one of the choices.
    expect(reply[0].buttons.map((b) => b.text)).toEqual(['8A', '8B', 'Both']);
    expect(await w.rows('SELECT id FROM assignments')).toHaveLength(0);
  });

  it('says which listed class is not theirs, and drafts only for their own', async () => {
    const w = await new World().setup();
    await w.join('anita'); // teaches 8B only
    // What the live model did: it quietly kept 8B.
    w.model = () => ({ intent: 'create_assignment', confidence: 0.95, class_name: '8B', subject: null, title: 'Poem', instructions: 'Learn the poem', deadline: { type: 'relative', days: 2 }, student_names: [], assignment_number: null });
    const [card] = await w.say('anita', '8A and 8B: learn the poem');
    expect(card.text).toContain('Draft for 8B');
    expect(card.text).toContain('You don’t teach 8A, so there is no draft for it.');
  });

  it('answers a bare thanks briefly, without the model', async () => {
    const w = await new World().setup();
    await w.join('anita');
    for (const word of ['thanks', 'Thank you mam', 'ok', '👍']) {
      expect(text(await w.say('anita', word))).toBe('👍 /today shows who to talk to.');
    }
    expect(w.modelCalls).toHaveLength(0);
  });

  it('asks, rather than refuses, when the classes come at the end', async () => {
    const { w, say } = await twoSections();
    const reply = await say('learn the poem - 8A and 8B', '8A and 8B');
    expect(reply[0].text).toContain('Which class is this for?');
    expect(reply[0].buttons.map((b) => b.text)).toEqual(['8A', '8B', 'Both']);
  });
});

/** Aarav with two open tasks, so a bare photo cannot say which one it is for. */
const twoTasks = async () => {
  const w = await new World().setup();
  await w.join('anita');
  await w.join('aarav');
  for (const task of ['8B maths: do exercise 4.2 q1 to q8, bring it day after.', '8B: lab report, submit day after']) {
    await w.say('anita', task);
    await w.press('anita', 'Send to students');
  }
  return w;
};
const handedIn = (w: World) => w.rows<{ title: string; file_id: string; status: string }>(
  `SELECT a.title, s.file_id, w.status FROM submissions s JOIN work w ON w.id = s.work_id JOIN assignments a ON a.id = w.assignment_id ORDER BY s.id`);

describe('pages and photos', () => {
  it('keeps every page sent before the task is named', async () => {
    const w = await twoTasks();
    await w.photo('aarav', 'p1', undefined, { media_group_id: 'g1' });
    expect(text(await w.photo('aarav', 'p2', undefined, { media_group_id: 'g1' }))).toContain('Got 2 files');
    expect(text(await w.press('aarav', 'Lab report'))).toContain('Received 2 files for "Lab report"');
    expect((await handedIn(w)).map((s) => s.file_id)).toEqual(['file-p1', 'file-p2']);
  });

  it('takes a typed task name instead of a tap, and does not lose the photo to an unclear one', async () => {
    const w = await twoTasks();
    w.model = (system, user) => {
      if (!system.startsWith('You classify one message') || !/lab one/.test(between(user))) return fakeModel(system, user);
      return { intent: 'unclear', item: Number(/(\d+)\.[^\n]*Lab report/.exec(user)![1]), note: null, confidence: 0.3 };
    };
    await w.photo('aarav', 'p1');
    expect(text(await w.say('aarav', 'hmm'))).toContain('Which task are your files for?');
    expect(text(await w.say('aarav', 'the lab one'))).toContain('Received for "Lab report"');
    expect(await handedIn(w)).toEqual([{ title: 'Lab report', file_id: 'file-p1', status: 'submitted' }]);
  });

  it('takes a bare task name as the answer even when the model reads a question', async () => {
    const w = await twoTasks();
    w.model = (system, user) => (system.startsWith('You classify one message') && /lab one/.test(between(user))
      ? { intent: 'question', item: Number(/(\d+)\.[^\n]*Lab report/.exec(user)![1]), note: 'asks about the lab', confidence: 0.9 }
      : fakeModel(system, user));
    await w.photo('aarav', 'p1', undefined, { media_group_id: 'g1' });
    await w.photo('aarav', 'p2', undefined, { media_group_id: 'g1' });
    expect(text(await w.say('aarav', 'lab one'))).toContain('Received 2 files for "Lab report"');
    expect((await handedIn(w)).map((s) => s.status)).toEqual(['submitted', 'submitted']);
  });

  it('shows the teacher every page that came before a question, and one tap hands them all in', async () => {
    const w = await twoTasks();
    await w.photo('aarav', 'p1');
    await w.photo('aarav', 'p2');
    await w.say('aarav', 'which page is this?');
    await w.press('aarav', 'Lab report');
    expect((await handedIn(w)).map((s) => [s.file_id, s.status])).toEqual([['file-p2', 'assigned'], ['file-p1', 'assigned']]);
    expect(text(await w.press('aarav', 'That was my finished work'))).toContain('Received 2 files for "Lab report"');
    expect((await handedIn(w)).map((s) => s.status)).toEqual(['submitted', 'submitted']);
  });

  it('sends a photo of the doubt along with the question typed after it', async () => {
    const w = await twoTasks();
    await w.photo('aarav', 'p1');
    expect(text(await w.say('aarav', 'which page is this?'))).toContain('Which task is this about?');
    await w.press('aarav', 'Lab report');
    expect(await handedIn(w)).toEqual([{ title: 'Lab report', file_id: 'file-p1', status: 'assigned' }]);
  });

  it('on a shared phone, an album does not capture what the teacher types next', async () => {
    const w = await new World().setup();
    w.add('child', { ...PEOPLE.anita, invite: 'Aarav Sharma' });
    await w.join('child');
    await w.join('anita');
    await w.say('anita', '8B maths: do exercise 4.2 q1 to q8, bring it day after.');
    await w.press('anita', 'Send to students');
    const card = w.inbox('anita').find((m) => m.buttons.some((b) => b.text.includes('Got it')))!;

    const reply = { reply_to_message: { message_id: card.messageId }, media_group_id: 'g1' };
    expect(text(await w.photo('anita', 'p1', undefined, reply))).toContain('Received for');
    expect(text(await w.photo('anita', 'p2', undefined, { media_group_id: 'g1' }))).toContain('Added to your submission');

    const asked = await w.say('anita', 'Who is at risk this week?');
    expect(asked.at(-1)!.buttons.map((b) => b.text)).toContain('Open the list');
  });
});

describe('after some or all of the work is handed in', () => {
  it('takes "done" and "half done" to be about what is still to be sent', async () => {
    const w = await twoTasks();
    await w.photo('aarav', 'p1');
    await w.press('aarav', 'Exercise 4.2');
    expect(text(await w.say('aarav', 'half done'))).toContain('"Lab report" is due');
    expect(text(await w.say('aarav', 'done'))).toContain('Send a photo or file of "Lab report"');
  });

  it('says nothing is pending instead of asking which task', async () => {
    const w = await twoTasks();
    for (const [id, task] of [['p1', 'Exercise 4.2'], ['p2', 'Lab report']]) {
      await w.photo('aarav', id);
      await w.press('aarav', task);
    }
    for (const word of ['done', 'half done', 'ok mam', 'hi']) {
      w.model = (system, user) => (system.startsWith('You classify one message') && between(user) === 'hi'
        ? { intent: 'chitchat', item: null, note: null, confidence: 0.9 } : fakeModel(system, user));
      expect(text(await w.say('aarav', word)), word).toContain('Nothing is pending');
    }
  });
});

describe('a question about one class', () => {
  it('is answered for that class, and not for a class the teacher does not have', async () => {
    const w = await new World().setup();
    w.add('farah8a', { ...PEOPLE.farah, class: '8A' });
    await w.join('farah');
    await w.join('farah8a');
    for (const cls of ['8A', '8B']) {
      await w.say('farah', `${cls}: read chapter 3 by tomorrow`);
      await w.press('farah', 'Send to students');
    }
    const all = text(await w.say('farah', 'who has not replied?'));
    // Each section is listed by itself.
    expect(all).toMatch(/━━ 8A ━━[\s\S]*31 not joined yet[\s\S]*━━ 8B ━━[\s\S]*31 not joined yet/);
    const one = text(await w.say('farah', 'who has not replied in 8-b?'));
    expect(one.startsWith('8B only')).toBe(true);
    expect(one).toContain('31 not joined yet');

    await w.join('anita');
    w.model = () => ({ intent: 'who_needs_attention', confidence: 0.95, class_name: '8A' });
    expect(text(await w.say('anita', 'how is 8A doing?'))).toContain('You don’t teach 8A');
  });
});

describe('messages the live model reads wrongly', () => {
  it('lists the work when asked what is pending, with one task or two', async () => {
    const w = await new World().setup();
    await w.join('anita');
    await w.join('aarav');
    await w.say('anita', '8B maths: do exercise 4.2 q1 to q8, bring it day after.');
    await w.press('anita', 'Send to students');
    // What the live model did with one open task: a question for the teacher.
    w.model = () => ({ intent: 'question', item: 1, note: 'asks for list of homework tasks', confidence: 0.9 });
    for (const ask of ['what is my homework?', 'what is pending?']) {
      expect(text(await w.say('aarav', ask))).toContain('Aarav, your work:');
    }
    expect(await w.rows('SELECT id FROM work WHERE flag IS NOT NULL')).toHaveLength(0);
    expect(w.modelCalls.filter((c) => c.system.startsWith('You classify'))).toHaveLength(0);
  });

  it('answers "when is it due?" with the date and leaves the teacher alone', async () => {
    const w = await twoTasks();
    expect(text(await w.say('aarav', 'when is the lab report due?'))).toMatch(/^⏰ "Lab report" is due /);
    expect(text(await w.say('aarav', 'when do we have to submit?'))).toContain('Aarav, your work:');
    expect(await w.rows('SELECT id FROM work WHERE flag IS NOT NULL')).toHaveLength(0);
    expect(await w.rows("SELECT id FROM work w WHERE status = 'acknowledged' AND student_id IN (SELECT id FROM students WHERE name = 'Aarav Sharma')")).toHaveLength(1);
  });

  it('passes a request for more time to the teacher without reading the task back', async () => {
    const w = await twoTasks();
    let item: number | null = 2;
    w.model = (system, user) => (system.startsWith('You classify one message')
      ? { intent: 'unclear', item, note: 'asks to hand it in on Tuesday', confidence: 0.3 } : fakeModel(system, user));
    const passed = /I've passed that to Anita Rao\. "Lab report" is still due/;
    expect(text(await w.say('aarav', 'sorry mam I was sick, can I submit on Tuesday?'))).toMatch(passed);
    expect(await w.rows("SELECT id FROM work WHERE flag = 'question'")).toHaveLength(1);

    item = null; // it cannot tell which task, so the student taps one
    expect(text(await w.say('aarav', 'can you extend the deadline please'))).toBe('Which task is this about?');
    expect(text(await w.press('aarav', 'Lab report'))).toMatch(passed);
  });
});

describe('one account holding two teachers of a class', () => {
  it('shows the student the name that goes with the subject', async () => {
    const w = await new World().setup();
    w.add('kavita', { ...PEOPLE.anita, invite: 'Kavita Joshi' });
    await w.join('anita');
    await w.join('kavita');
    await w.join('aarav');
    w.model = (system, user) => (system.startsWith('You turn one Telegram message')
      ? { intent: 'create_assignment', confidence: 0.95, class_name: '8B', subject: 'Science', title: 'Lab report', instructions: 'Write it up.', deadline: { type: 'relative', days: 2 } }
      : fakeModel(system, user));
    await w.say('anita', '8B science: lab report, day after');
    await w.press('anita', 'Send to students');
    expect(text(await w.say('aarav', 'stuck, not understanding'))).toContain('I\'ve told Kavita Joshi');
  });
});

describe('"I never got it"', () => {
  it('sends again only the task that is named, and everything when none is', async () => {
    const w = await twoTasks();
    const named = await w.say('aarav', 'never got the lab report');
    expect(named.map((m) => m.text.split('\n')[0])).toEqual(['Here it is again:', expect.stringContaining('Lab report')]);
    const all = await w.say('aarav', 'never got it, send again');
    expect(all).toHaveLength(3);
  });
});

describe('moving a due date', () => {
  it('says when the new date is earlier, and offers the week after', async () => {
    const w = await new World().setup();
    await w.join('anita');
    await w.join('aarav');
    await w.say('anita', '8B: lab report, submit day after'); // Wednesday
    await w.press('anita', 'Send to students');
    const card = (await w.say('anita', 'lab report moved to tuesday'))[0];
    expect(card.text).toContain('That is earlier than the date students have now.');
    const later = (await w.press('anita', 'a week later'))[0];
    expect(later.text).toContain('Tue 22 Dec');
    expect(later.text).not.toContain('earlier');
    expect(later.buttons.map((b) => b.text)).not.toContain('📅 I meant a week later');
    await w.press('anita', 'Apply');
    expect((await w.rows<{ due_at: string }>('SELECT due_at FROM assignments'))[0].due_at.startsWith('2026-12-22')).toBe(true);
  });
});

describe('"I\'ll show it in class"', () => {
  it('is not reported to the teacher as a failure to send', async () => {
    const w = await twoTasks();
    await w.press('aarav', 'show it in class');
    expect(w.inbox('anita').at(-1)!.text).toBe('📒 Aarav Sharma (8B) will show "Lab report" in class');
    const brief = text(await w.say('anita', '/today'));
    expect(brief).toContain('Will show it in class');
    expect(brief).not.toContain('cannot send');
  });
});

describe('a teacher who also coordinates', () => {
  it('gets who to talk to and how each class is doing from one /today', async () => {
    const w = await new World().setup();
    w.add('principal', { ...PEOPLE.anita, invite: 'Meera' });
    await w.join('principal');
    await w.join('anita');
    const [brief] = await w.say('anita', '/today');
    expect(brief.text).toContain('🏫 Greenfield Public School');
    expect(brief.text).toMatch(/8A[^\n]*not joined[\s\S]*8B[^\n]*not joined/);
  });
});

describe('a deadline typed in Hindi', () => {
  it('is drafted for the time that was typed, however the model read it', async () => {
    const w = await new World().setup();
    await w.join('anita');
    // What the live model made of "aaj shaam 6 baje tak" (by 6 this evening) in four runs of eight: six hours from now.
    w.model = (system, user) => (system.startsWith('You turn one Telegram message')
      ? { intent: 'create_assignment', confidence: 0.95, class_name: '8B', subject: null, title: 'Worksheet', instructions: 'Send the worksheet', deadline: { type: 'hours', hours: 6 }, student_names: [], assignment_number: null }
      : fakeModel(system, user));
    const [card] = await w.say('anita', 'aaj shaam 6 baje tak ye worksheet bhej do');
    expect(card.text).toContain('Mon 14 Dec, 6:00 pm');
    expect(card.text).not.toContain('4:00 pm');
  });

  it('asks when only "6 baje" was typed and the model made it hours', async () => {
    const w = await new World().setup();
    await w.join('anita');
    w.model = (system, user) => (system.startsWith('You turn one Telegram message')
      ? { intent: 'create_assignment', confidence: 0.95, class_name: '8B', subject: null, title: 'Worksheet', instructions: 'Send the worksheet', deadline: { type: 'hours', hours: 6 }, student_names: [], assignment_number: null }
      : fakeModel(system, user));
    const reply = await w.say('anita', 'kal 6 baje tak ye worksheet bhej do');
    expect(reply[0].text).toContain('When is it due?');
    expect(await w.rows('SELECT id FROM assignments')).toHaveLength(0);
  });
});
