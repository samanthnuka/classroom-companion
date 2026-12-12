// Files in the Telegram chat: a teacher sends a photo or file with a task, a reply or feedback. Nothing
// needs one. A file only ever goes where the chat was waiting for it, and an album is one answer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeModel } from './helpers/fake-model';
import { MONDAY_10AM, PEOPLE, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const TASK = '8B: do exercise 4.2 q1 to q8, bring it day after';
const texts = (w: World, who: string) => w.inbox(who).map((s) => s.text);
const files = (w: World, who: string) => texts(w, who).filter((t) => /^\[send(Photo|Document) /.test(t));

async function school() {
  const w = await new World().setup();
  w.add('kavita', { id: 1007, name: 'Kavita', invite: 'Kavita Joshi' });
  w.add('farah8a', { ...PEOPLE.farah, class: '8A' });
  for (const who of ['meera', 'anita', 'kavita', 'farah', 'farah8a', 'aarav', 'diya', 'kabir']) await w.join(who);
  return w;
}
let requests = 0;
/** A task made in the app, so the chat tests that follow have something to reply to. */
async function appTask(w: World, title = 'Fractions') {
  const cls = (await w.rows<{ id: number }>(`SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = '8B' AND s.name = 'Greenfield Public School'`))[0].id;
  const r = await w.api<any>('anita', '/teacher/assignments', { classId: cls, title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: `chat-req-${++requests}` });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.assignmentId as number;
}

describe('a teacher attaches to a task in the chat', () => {
  it('sends a photo with the task as its caption: the words are the task, the photo goes with it', async () => {
    const w = await school();
    const [card] = await w.photo('anita', 'ws1', TASK);
    expect(card.text).toContain('Draft for 8B');
    expect(card.text).toContain('📎 Photo');
    expect(card.buttons.map((b) => b.text)).toEqual(expect.arrayContaining(['📎 Add file', '🗑 Remove files']));

    await w.press('anita', 'Send to students');
    const mine = texts(w, 'aarav');
    const at = mine.findIndex((t) => t.includes('new Maths homework'));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(mine[at + 1]).toMatch(/^\[sendPhoto file-ws1\] 📎 Maths /);
    expect(files(w, 'kabir')).toEqual([]); // 8A is another section
    expect(w.problems()).toEqual([]);
  });

  it('keeps a file sent without words until the task is described, then uses it once', async () => {
    const w = await school();
    const [hello] = await w.document('anita', 'worksheet.pdf');
    expect(hello.text).toContain('Got it');
    expect(hello.text).toContain('Now tell me the task');

    const [card] = await w.say('anita', TASK);
    expect(card.text).toContain('📎 worksheet.pdf');
    await w.press('anita', 'Send to students');
    expect(files(w, 'aarav')).toHaveLength(1);

    // The next task does not pick the same file up again.
    const [next] = await w.say('anita', '8B: do exercise 5.1 q1 to q8, bring it day after');
    expect(next.text).toContain('Draft for 8B');
    expect(next.text).not.toContain('📎');
    expect(next.buttons.map((b) => b.text)).not.toContain('🗑 Remove files');
  });

  it('adds a file to a draft with the Add file button, and takes it off again', async () => {
    const w = await school();
    const [card] = await w.say('anita', TASK);
    expect(card.text).not.toContain('📎');
    const [ask] = await w.press('anita', 'Add file');
    expect(ask.text).toContain('Send the photo or file now');
    const [added] = await w.document('anita', 'hints.pdf');
    expect(added.text).toContain('📎 hints.pdf'); // the card again, with the file on it
    const [more] = await w.document('anita', 'more.pdf'); // sticky: more files can follow
    expect(more.text).toContain('📎 hints.pdf, more.pdf');

    await w.press('anita', 'Remove files');
    expect(await w.rows(`SELECT 1 FROM attachments WHERE purpose = 'task'`)).toEqual([]);
    await w.press('anita', 'Add file');
    await w.document('anita', 'final.pdf');
    await w.press('anita', 'Send to students');
    expect(files(w, 'aarav')).toHaveLength(1);
    expect(files(w, 'aarav')[0]).toMatch(/^\[sendDocument doc-final\.pdf-\d+\] /);
  });

  it('puts an album on one draft, whether its pieces arrive before or after the draft is made', async () => {
    const w = await school();
    const album = { media_group_id: 'album-1' };
    const [card] = await w.photo('anita', 'p1', TASK, album);
    expect(card.text).toContain('Draft for 8B');
    // The rest of the album arrives after the draft was made: quiet, and onto the same draft.
    expect(await w.photo('anita', 'p2', undefined, album)).toEqual([]);
    expect(await w.photo('anita', 'p3', undefined, album)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM assignments WHERE status = 'draft'`)).toHaveLength(1);
    expect(await w.rows(`SELECT file_id FROM attachments WHERE purpose = 'task' ORDER BY id`)).toEqual([{ file_id: 'file-p1' }, { file_id: 'file-p2' }, { file_id: 'file-p3' }]);

    // An album with no words at all gets one "Got it", then the words make the task.
    const first = await w.photo('anita', 'q1', undefined, { media_group_id: 'album-2' });
    expect(first).toHaveLength(1);
    expect(await w.photo('anita', 'q2', undefined, { media_group_id: 'album-2' })).toEqual([]);
    const [again] = await w.say('anita', '8B: do exercise 6.1 q1 to q8, bring it day after');
    expect(again.text).toContain('📎');
    expect(await w.rows(`SELECT 1 FROM attachments WHERE purpose = 'task' AND file_id IN ('file-q1', 'file-q2')`)).toHaveLength(2);
  });

  it('gives each section of a Both task the file, including a file added before Both was chosen', async () => {
    const w = await school();
    w.model = (system, user) => (system.startsWith('You turn one Telegram message')
      ? { intent: 'create_assignment', confidence: 0.95, class_name: '8A', subject: null, title: 'Poem', instructions: 'Learn the poem', deadline: { type: 'relative', days: 2 }, student_names: [], assignment_number: null }
      : fakeModel(system, user));
    const [card] = await w.photo('farah', 'poem', '8A: learn the poem');
    expect(card.text).toContain('Draft for 8A');
    await w.press('farah', 'Both'); // the card is edited in place
    const both = w.inbox('farah').find((s) => s.text.includes('Draft for 8A + 8B'))!;
    expect(both.text).toContain('📎 Photo');
    await w.press('farah', 'Send to 8A and 8B');
    expect(files(w, 'aarav')).toHaveLength(1);
    expect(files(w, 'kabir')).toHaveLength(1);
    expect(w.problems()).toEqual([]);
  });

  it('does not make a task from a file with no words and nothing waiting, and does not touch other people\'s drafts', async () => {
    const w = await school();
    await w.document('anita', 'stray.pdf');
    expect(await w.rows(`SELECT 1 FROM assignments`)).toEqual([]);
    // Kavita cannot add a file to Anita's draft by sending the button's id.
    const [card] = await w.say('anita', TASK);
    const draft = (await w.rows<{ id: number }>(`SELECT id FROM assignments WHERE status = 'draft'`))[0].id;
    expect(card.text).toContain('Draft for 8B');
    const before = await w.rows(`SELECT file_name FROM attachments WHERE purpose = 'task'`);
    await w.tap('kavita', `addfile:${draft}`);
    await w.document('kavita', 'sneaky.pdf');
    expect(await w.rows(`SELECT file_name FROM attachments WHERE purpose = 'task'`)).toEqual(before);
    expect(w.events()).toContain('access_denied' as never);
  });
});

describe('a teacher answers in the chat with a file', () => {
  async function stuck() {
    const w = await school();
    await appTask(w);
    await w.press('aarav', 'stuck');
    return w;
  }

  it('replies with a photo and words: the student gets the words, then the photo', async () => {
    const w = await stuck();
    await w.press('anita', 'Reply to student');
    const [sent] = await w.photo('anita', 'fix1', 'Look at step 2');
    expect(sent.text).toContain('Sent to the student');
    const mine = texts(w, 'aarav');
    const at = mine.findIndex((t) => t.includes('a message from Anita Rao') && t.includes('Look at step 2'));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(mine[at + 1]).toMatch(/^\[sendPhoto file-fix1\] 📎 From Anita Rao/);
    expect(await w.rows(`SELECT state FROM chat_state WHERE state IN ('reply', 'reply_album')`)).toEqual([]); // done: the next message is not a reply
  });

  it('replies with only a file, and a whole album is one reply', async () => {
    const w = await stuck();
    await w.press('anita', 'Reply to student');
    const album = { media_group_id: 'reply-album' };
    const first = await w.document('anita', 'a.pdf', undefined, album);
    expect(first[0].text).toContain('Sent to the student');
    expect(await w.document('anita', 'b.pdf', undefined, album)).toEqual([]); // quiet
    const mine = texts(w, 'aarav');
    expect(mine.filter((t) => t.includes('a message from Anita Rao'))).toHaveLength(1);
    expect(mine.some((t) => t.includes('A file is attached below.'))).toBe(true);
    expect(files(w, 'aarav')).toHaveLength(2);
  });

  it('still replies with words alone', async () => {
    const w = await stuck();
    await w.press('anita', 'Reply to student');
    const [sent] = await w.say('anita', 'Try q3 first.');
    expect(sent.text).toContain('Sent to the student');
    expect(files(w, 'aarav')).toEqual([]);
    expect(texts(w, 'aarav').some((t) => t.includes('Try q3 first.'))).toBe(true);
  });

  it('gives feedback that is only a photo, marked as the teacher chooses', async () => {
    const w = await school();
    await appTask(w);
    const work = (await w.rows<{ id: number }>(`SELECT w.id FROM work w JOIN students s ON s.id = w.student_id WHERE s.name = 'Aarav Sharma'`))[0].id;
    expect((await w.api('aarav', `/student/work/${work}/submit`, { text: 'my answer', requestId: 'chat-ans-1' })).status).toBe(200);

    // A photo sent earlier, for something else, is not part of this feedback.
    await w.photo('anita', 'stray', undefined);
    await w.press('anita', 'Give feedback');
    const [card] = await w.photo('anita', 'marked');
    expect(card.text).toContain('📎 1 file');
    expect(card.text).not.toContain('“');
    await w.press('anita', 'Needs redo');

    const mine = texts(w, 'aarav');
    const at = mine.findIndex((t) => t.includes('feedback on "Fractions"'));
    expect(mine[at]).toContain('A file is attached below.');
    expect(mine[at]).toContain('redo');
    expect(mine[at + 1]).toMatch(/^\[sendPhoto file-marked\]/);
    expect(files(w, 'aarav').some((t) => t.includes('file-stray'))).toBe(false);
    expect((await w.rows<{ status: string }>(`SELECT status FROM work WHERE id = ?`, work))[0].status).toBe('needs_revision');
    expect(w.problems()).toEqual([]);
  });

  it('gives feedback with words and a file, and asks for neither being empty', async () => {
    const w = await school();
    await appTask(w);
    const work = (await w.rows<{ id: number }>(`SELECT w.id FROM work w JOIN students s ON s.id = w.student_id WHERE s.name = 'Aarav Sharma'`))[0].id;
    await w.api('aarav', `/student/work/${work}/submit`, { text: 'my answer', requestId: 'chat-ans-2' });
    await w.press('anita', 'Give feedback');
    await w.say('anita', 'Nice work, see my notes.');
    const [more] = await w.document('anita', 'notes.pdf');
    expect(more.text).toContain('Added');
    await w.press('anita', 'Complete');
    expect(texts(w, 'aarav').some((t) => t.includes('Nice work, see my notes.'))).toBe(true);
    expect(files(w, 'aarav')).toHaveLength(1);
    expect(w.problems()).toEqual([]);
  });
});

describe('a student\'s own files in the chat are unchanged', () => {
  it('still reach the teacher as the answer', async () => {
    const w = await school();
    await appTask(w);
    await w.photo('aarav', 'page1', 'here is my work');
    const sid = await studentId(w, 'Aarav Sharma');
    expect(await w.rows(`SELECT kind FROM submissions s JOIN work wk ON wk.id = s.work_id WHERE wk.student_id = ?`, sid)).toEqual([{ kind: 'photo' }]);
    expect(await w.rows(`SELECT 1 FROM attachments WHERE via = 'bot'`)).toEqual([]); // the teacher's tray is not the student's answer
  });
});
