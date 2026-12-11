// A scripted stand-in for the language model, used by the tests and the local end-to-end
// run. It only knows the sample messages; it says nothing about how good a real model is
// (that is what `npm run eval` is for).

const between = (s: string) => /<message>([\s\S]*)<\/message>/.exec(s)?.[1] ?? '';

const teacherBase = {
  confidence: 0.95, class_name: null, subject: null, title: null, instructions: null,
  deadline: null, student_names: [] as string[], assignment_number: null,
};

function teacher(message: string) {
  const m = message.toLowerCase();
  const classMatch = /\b(8[ab]|9[ab])\b/i.exec(message);
  if (/who is at risk|who needs|who has ?n.t replied|how is 8/.test(m)) return { ...teacherBase, intent: 'who_needs_attention' };
  if (/cancel/.test(m)) return { ...teacherBase, intent: 'cancel_assignment', assignment_number: 1 };
  if (/change of plan|due .* now|moved to|instead of|not friday/.test(m)) {
    const day = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*/.exec(m)?.[1] ?? 'fri';
    return { ...teacherBase, intent: 'change_assignment', assignment_number: 1, deadline: { type: 'weekday', weekday: day } };
  }
  if (/exercise|worksheet|lab report|homework|revise|read chapter/.test(m)) {
    const deadline =
      /day after/.test(m) ? { type: 'relative', days: 2 }
      : /tomorrow/.test(m) ? { type: 'relative', days: 1, part_of_day: /evening/.test(m) ? 'evening' : null }
      : /next fri/.test(m) ? { type: 'weekday', weekday: 'fri', said_next: true }
      : { type: 'none' };
    const title = /lab report/.test(m) ? 'Lab report' : /exercise 4\.2/.test(m) ? 'Exercise 4.2, Q1 to Q8' : 'Homework';
    return {
      ...teacherBase, intent: 'create_assignment', class_name: classMatch?.[1].toUpperCase() ?? null,
      title, instructions: message.replace(/^\s*(8[ab]|9[ab])[^:]*:\s*/i, '').replace(/^./, (c) => c.toUpperCase()), deadline,
    };
  }
  return { ...teacherBase, intent: 'other', confidence: 0.9 };
}

function student(message: string) {
  const m = message.toLowerCase();
  const out = (intent: string, note: string, confidence = 0.95) => ({ intent, item: null, note, confidence });
  if (/never got|send (it )?again/.test(m)) return out('not_received', 'Did not receive it');
  if (/no space|cant send|can't send/.test(m)) return out('cannot_upload', 'Done but cannot send the photo');
  if (/stuck|not understanding|don.t understand/.test(m)) return out('blocked', 'Does not understand the formula in question 5');
  if (/which page|\?$/.test(m)) return out('question', 'Asks which page it was');
  if (/working|done \d|half|almost/.test(m)) return out('progress', 'Partly done');
  if (/^(ok|got it|okay|yes mam|noted)/.test(m)) return out('acknowledge', 'Saw it');
  if (/answers?:|^1\)/.test(m)) return out('answer', 'Typed answers');
  if (/done|finished/.test(m)) return out('says_done', 'Says it is finished');
  return out('unclear', 'Not clear', 0.3);
}

const reminders: Record<string, string> = {
  silent: '{name}, did you see this one? One tap is enough to let your teacher know.',
  due_soon: '{name}, nearly time for this one. How is it going?',
  overdue: '{name}, this one is waiting. Send what you have so far.',
  blocked: '{name}, no worries, your teacher knows you are stuck. Which part is confusing?',
  revision: '{name}, one small redo is waiting for you.',
};

export function fakeModel(system: string, user: string): unknown {
  if (system.startsWith('You turn one Telegram message from a school teacher')) return teacher(between(user));
  if (system.startsWith('You classify one message')) return student(between(user));
  if (system.startsWith('Write one short, kind reminder')) return { text: reminders[/Situation: (\w+)/.exec(user)?.[1] ?? 'silent'] };
  if (system.startsWith('You brief a busy school teacher')) return { summary: `Start with ${user.split(/[ :]/)[0]}, the first name on the list below.` };
  throw new Error('fake model: unknown prompt');
}
