// Files that ride along with a task, a reply or feedback, and photos or PDFs a student hands in from the
// app. All of it is optional. What these tests protect: nothing needs a file; a file reaches exactly the
// students (or the one student) it was meant for, right behind the message it goes with; nobody else can
// open it; and an upload is only ever its sender's until they attach it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MONDAY_10AM, studentId, World } from './helpers/harness';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(MONDAY_10AM); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const GREEN = 'Greenfield Public School';

/** Greenfield: Meera; Anita (Maths 8B); Prakash (Maths 8A); Kavita (Science 8B); Farah (English, both sections); Aarav and Diya (8B); Kabir (8A). */
async function school() {
  const w = await new World().setup();
  w.add('prakash', { id: 1006, name: 'Prakash', invite: 'Prakash Menon' });
  w.add('kavita', { id: 1007, name: 'Kavita', invite: 'Kavita Joshi' });
  w.add('farah8a', { id: 1003, name: 'Farah', invite: 'Farah Khan', class: '8A' });
  for (const who of ['meera', 'anita', 'prakash', 'kavita', 'farah', 'farah8a', 'aarav', 'diya', 'kabir']) await w.join(who);
  return w;
}

const post = (w: World, who: string, path: string, body: unknown = {}, headers: Record<string, string> = {}) => w.api<any>(who, path, body, 'POST', headers);
const classId = async (w: World, name: string) =>
  (await w.rows<{ id: number }>('SELECT c.id FROM classes c JOIN schools s ON s.id = c.school_id WHERE c.name = ? AND s.name = ?', name, GREEN))[0].id;

let requests = 0;
const rid = (what: string) => `req-${++requests}-${what}`;

/** A task from the app form, due Friday evening, with whatever else the test adds. */
async function task(w: World, who: string, className: string, title: string, extra: Record<string, unknown> = {}) {
  return post(w, who, '/teacher/assignments', {
    classId: await classId(w, className), title, instructions: `${title}, please.`, dueLocal: '2026-12-18T20:00', requestId: rid(title), ...extra,
  });
}
/** A file chosen in the app, uploaded: its id. */
const upload = async (w: World, who: string, name = 'worksheet.pdf', bytes: number | Uint8Array = 5000, mime = 'application/pdf') => {
  const r = await w.uploadFile(who, name, bytes, mime);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.file.id as number;
};
const sid = (w: World, name = 'Aarav Sharma') => studentId(w, name);
const todo = async (w: World, who = 'aarav', name = 'Aarav Sharma') => (await w.api<any>(who, `/student/${await sid(w, name)}/work`)).body.todo as any[];
const texts = (w: World, who: string) => w.inbox(who).map((s) => s.text);
const opens = async (w: World, who: string, id: number) => (await w.raw(who, `/attachments/${id}/file`)).status;

describe('a teacher attaches a file to a task', () => {
  it('sends it to each student right behind the task, and the student can open it', async () => {
    const w = await school();
    const file = await upload(w, 'anita');
    // Telegram holds the file: it was sent quietly into the teacher's own chat with the bot.
    expect(w.uploads).toMatchObject([{ chatId: 1002, method: 'sendDocument', name: 'worksheet.pdf', size: 5000, caption: '📎 worksheet.pdf' }]);

    const made = await task(w, 'anita', '8B', 'Chapter 4', { attachmentIds: [file] });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const mine = texts(w, 'aarav');
    const at = mine.findIndex((t) => t.includes('new Maths homework'));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(mine[at + 1]).toBe('[sendDocument up-1] 📎 Maths Chapter 4 · worksheet.pdf'); // the same file the teacher uploaded, behind the message
    expect(texts(w, 'diya').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);
    expect(texts(w, 'kabir').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(0); // 8A is another section

    const item = (await todo(w))[0];
    expect(item.files).toEqual([{ id: expect.any(Number), name: 'worksheet.pdf', kind: 'document', size: 5000 }]);
    const open = await w.raw('aarav', `/attachments/${item.files[0].id}/file`);
    expect(open.status).toBe(200);
    expect(open.headers.get('content-disposition')).toBe('attachment'); // a document is a download, never a page that could run
    expect(open.headers.get('x-content-type-options')).toBe('nosniff');
    expect(w.problems()).toEqual([]);
  });

  it('shows the teacher the files on the task', async () => {
    const w = await school();
    const made = await task(w, 'anita', '8B', 'Chapter 5', { attachmentIds: [await upload(w, 'anita', 'diagram.png', 3000, 'image/png')] });
    const { body } = await w.api<any>('anita', `/teacher/assignments/${made.body.assignmentId}`);
    expect(body.assignment.files).toEqual([{ id: expect.any(Number), name: 'diagram.png', kind: 'photo', size: 3000 }]); // a picture goes as a photo
    expect(w.uploads[0].method).toBe('sendPhoto');
  });

  it('is never required: a task with no file works as before, and sends no file', async () => {
    const w = await school();
    const made = await task(w, 'anita', '8B', 'a plus b equals c');
    expect(made.status).toBe(200);
    expect((await todo(w))[0].files).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM outbox WHERE kind = 'file'`)).toEqual([]);
    expect(w.uploads).toEqual([]);
  });

  it('keeps working on a database that has no attachments table yet (a deploy without Reconnect)', async () => {
    const w = await new World().setup();
    await w.rows('DROP TABLE attachments');
    for (const who of ['anita', 'aarav']) await w.join(who);
    const made = await task(w, 'anita', '8B', 'Plain task');
    expect(made.status).toBe(200);
    expect((await todo(w))[0].files).toEqual([]);
    const withFile = await task(w, 'anita', '8B', 'With a file', { attachmentIds: [await upload(w, 'anita')] });
    expect(withFile.status).toBe(200);
    expect(w.problems()).toEqual([]);
  });

  it('goes to both sections for a teacher who takes the subject in both, one file for each section', async () => {
    const w = await school();
    const file = await upload(w, 'farah', 'poem.pdf');
    const made = await post(w, 'farah', '/teacher/assignments', {
      classIds: [await classId(w, '8A'), await classId(w, '8B')], title: 'Read the poem', instructions: 'Read it twice.', dueLocal: '2026-12-18T20:00',
      requestId: rid('both'), attachmentIds: [file],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body.assignmentIds).toHaveLength(2);
    const files = await w.rows<{ assignment_id: number }>(`SELECT assignment_id FROM attachments WHERE purpose = 'task' ORDER BY assignment_id`);
    expect(files.map((f) => f.assignment_id)).toEqual([...made.body.assignmentIds].sort((a: number, b: number) => a - b));
    for (const who of ['aarav', 'kabir']) expect(texts(w, who).filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);
    // Each student can open their own section's copy, and only that.
    const mineA = (await todo(w, 'kabir', 'Kabir Nair'))[0].files[0].id;
    const mineB = (await todo(w, 'aarav'))[0].files[0].id;
    expect([await opens(w, 'kabir', mineA), await opens(w, 'aarav', mineB)]).toEqual([200, 200]);
    expect([await opens(w, 'kabir', mineB), await opens(w, 'aarav', mineA)]).toEqual([404, 404]);
  });

  it('does not make a second task or a second file when the form is sent twice', async () => {
    const w = await school();
    const file = await upload(w, 'anita');
    const once = { classId: await classId(w, '8B'), title: 'Twice', instructions: 'Same form.', dueLocal: '2026-12-18T20:00', requestId: 'same-request-1', attachmentIds: [file] };
    expect((await post(w, 'anita', '/teacher/assignments', once)).status).toBe(200);
    expect((await post(w, 'anita', '/teacher/assignments', once)).status).toBe(200);
    expect(await w.rows(`SELECT 1 FROM assignments WHERE title = 'Twice'`)).toHaveLength(1);
    expect(await w.rows(`SELECT 1 FROM attachments WHERE purpose = 'task'`)).toHaveLength(1);
    expect(texts(w, 'aarav').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);
  });

  it('adds a file to a task that is already out, for the students who still have it', async () => {
    const w = await school();
    const made = await task(w, 'anita', '8B', 'Late addition');
    const id = made.body.assignmentId;
    // Aarav hands his in; Diya has not.
    const work = (await todo(w))[0].workId;
    expect((await post(w, 'aarav', `/student/work/${work}/submit`, { text: 'done', requestId: rid('done') })).status).toBe(200);

    const file = await upload(w, 'anita', 'hint.pdf');
    const added = await post(w, 'anita', `/teacher/assignments/${id}/files`, { attachmentIds: [file] });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.files.map((f: any) => f.name)).toEqual(['hint.pdf']);
    expect(texts(w, 'diya').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);
    expect(texts(w, 'aarav').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(0); // already handed in

    // The same call again adds nothing and sends nothing more.
    await post(w, 'anita', `/teacher/assignments/${id}/files`, { attachmentIds: [file] });
    expect(texts(w, 'diya').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);
    expect(await w.rows(`SELECT 1 FROM attachments WHERE purpose = 'task' AND assignment_id = ?`, id)).toHaveLength(1);

    // Five at most on one task.
    const more = [];
    for (let i = 0; i < 5; i++) more.push(await upload(w, 'anita', `extra-${i}.pdf`));
    const tooMany = await post(w, 'anita', `/teacher/assignments/${id}/files`, { attachmentIds: more });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error).toContain('up to 5');
  });

  it('is held for quiet hours with its task, and dropped with it if the task is cancelled', async () => {
    const w = await school();
    vi.setSystemTime(new Date('2026-12-14T22:00:00+05:30')); // after 9 pm
    const file = await upload(w, 'anita');
    const made = await task(w, 'anita', '8B', 'Overnight', { attachmentIds: [file] });
    expect(texts(w, 'aarav').filter((t) => t.includes('Overnight') || t.startsWith('[sendDocument'))).toEqual([]);
    expect(await w.rows(`SELECT kind, status FROM outbox WHERE assignment_id = ? AND kind IN ('assignment','file') AND student_id = ?`, made.body.assignmentId, await sid(w)))
      .toEqual([{ kind: 'assignment', status: 'pending' }, { kind: 'file', status: 'pending' }]);

    // Second task: cancelled before morning, so neither the message nor its file is ever sent.
    const gone = await task(w, 'anita', '8B', 'Cancelled overnight', { attachmentIds: [await upload(w, 'anita', 'gone.pdf')] });
    expect((await post(w, 'anita', `/teacher/assignments/${gone.body.assignmentId}/cancel`)).status).toBe(200);

    await w.tick(new Date('2026-12-15T07:05:00+05:30'));
    const morning = texts(w, 'aarav');
    const overnight = morning.findIndex((t) => t.includes('Overnight'));
    expect(overnight).toBeGreaterThanOrEqual(0);
    expect(morning[overnight + 1]).toContain('[sendDocument');
    expect(morning.some((t) => t.includes('gone.pdf'))).toBe(false);
  });
});

describe('a teacher answers a student, with or without a file', () => {
  async function submitted() {
    const w = await school();
    const made = await task(w, 'anita', '8B', 'Fractions');
    const work = (await todo(w))[0].workId as number;
    expect((await post(w, 'aarav', `/student/work/${work}/submit`, { text: 'my answer', requestId: rid('ans') })).status).toBe(200);
    return { w, work, id: made.body.assignmentId as number };
  }

  it('can send feedback that is only a file, and the student can open it (and nobody outside the class and the school can)', async () => {
    const { w, work, id } = await submitted();
    const file = await upload(w, 'anita', 'corrected.jpg', 4000, 'image/jpeg');
    const sent = await post(w, 'anita', `/teacher/work/${work}/feedback`, { text: '', decision: 'needs_revision', attachmentIds: [file], requestId: rid('fb') });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const mine = texts(w, 'aarav');
    const at = mine.findIndex((t) => t.includes('feedback on "Fractions"'));
    expect(mine[at]).toContain('📎 A file is attached below.');
    expect(mine[at]).toContain('redo');
    expect(mine[at + 1]).toBe('[sendPhoto up-1] 📎 From Anita Rao · corrected.jpg');

    const back = (await w.api<any>('aarav', `/student/${await sid(w)}/work`)).body.todo[0].feedback[0];
    expect(back).toMatchObject({ text: '', decision: 'needs_revision', files: [{ name: 'corrected.jpg', kind: 'photo' }] });
    expect(await opens(w, 'aarav', back.files[0].id)).toBe(200);
    expect(await opens(w, 'diya', back.files[0].id)).toBe(404); // a classmate
    expect(await opens(w, 'kavita', back.files[0].id)).toBe(404); // the Science teacher of the same class
    expect(await opens(w, 'meera', back.files[0].id)).toBe(200); // the school's coordinator reads the record (test/records.test.ts: another school's cannot)
    expect(await opens(w, 'anita', back.files[0].id)).toBe(200);

    // The teacher's own screen shows what was attached to the feedback, and can open it.
    const row = (await w.api<any>('anita', `/teacher/assignments/${id}`)).body.work.find((r: any) => r.workId === work);
    expect(row.feedback).toMatchObject([{ text: '', decision: 'needs_revision', files: [{ id: back.files[0].id, name: 'corrected.jpg', kind: 'photo' }] }]);
  });

  it('can send feedback with words and a file, and words alone as always', async () => {
    const { w, work } = await submitted();
    const both = await post(w, 'anita', `/teacher/work/${work}/feedback`, {
      text: 'Check step 2.', decision: 'needs_revision', attachmentIds: [await upload(w, 'anita', 'step2.pdf')], requestId: rid('fb1'),
    });
    expect(both.status).toBe(200);
    expect(texts(w, 'aarav').some((t) => t.includes('Check step 2.'))).toBe(true);
    expect(texts(w, 'aarav').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);

    // A second round: words only. No file is made up.
    await post(w, 'aarav', `/student/work/${work}/submit`, { text: 'fixed', requestId: rid('ans2') });
    const plain = await post(w, 'anita', `/teacher/work/${work}/feedback`, { text: 'Good.', decision: 'completed', requestId: rid('fb2') });
    expect(plain.status).toBe(200);
    expect(texts(w, 'aarav').filter((t) => t.startsWith('[sendDocument'))).toHaveLength(1);
  });

  it('needs words or a file: nothing at all is refused', async () => {
    const { w, work } = await submitted();
    const empty = await post(w, 'anita', `/teacher/work/${work}/feedback`, { text: '', decision: 'completed', requestId: rid('fb') });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('Write some feedback, or attach a file.');
    const none = await post(w, 'anita', `/teacher/work/${work}/message`, { text: '  ', requestId: rid('msg') });
    expect(none.status).toBe(400);
  });

  it('can reply to a question with a file', async () => {
    const { w, work } = await submitted();
    const file = await upload(w, 'anita', 'worked-example.pdf');
    expect((await post(w, 'anita', `/teacher/work/${work}/message`, { text: 'Look at this one.', attachmentIds: [file], requestId: rid('r1') })).status).toBe(200);
    const mine = texts(w, 'aarav');
    const at = mine.findIndex((t) => t.includes('a message from Anita Rao') && t.includes('Look at this one.'));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(mine[at + 1]).toBe('[sendDocument up-1] 📎 From Anita Rao · worked-example.pdf');

    // Only a file: the message says so.
    const only = await post(w, 'anita', `/teacher/work/${work}/message`, { text: '', attachmentIds: [await upload(w, 'anita', 'second.pdf')], requestId: rid('r2') });
    expect(only.status).toBe(200);
    expect(texts(w, 'aarav').some((t) => t.includes('a message from Anita Rao') && t.includes('📎 A file is attached below.'))).toBe(true);

    // Another teacher of the class cannot reply to this student's work, with or without a file.
    const other = await post(w, 'kavita', `/teacher/work/${work}/message`, { text: 'hello', requestId: rid('r3') });
    expect(other.status).toBe(404);
  });
});

describe('a student hands in photos or files from the app', () => {
  async function open_() {
    const w = await school();
    const made = await task(w, 'anita', '8B', 'Show your working');
    const work = (await todo(w))[0].workId as number;
    return { w, work, id: made.body.assignmentId as number };
  }

  it('can hand in a photo and a PDF with no typed answer, and the teacher can open both', async () => {
    const { w, work, id } = await open_();
    const photo = await upload(w, 'aarav', 'page1.jpg', 2000, 'image/jpeg');
    const pdf = await upload(w, 'aarav', 'notes.pdf', 3000);
    expect(w.uploads.map((u) => [u.chatId, u.method])).toEqual([[2001, 'sendPhoto'], [2001, 'sendDocument']]); // each into the student's own chat
    const sent = await post(w, 'aarav', `/student/work/${work}/submit`, { text: '', attachmentIds: [photo, pdf], requestId: rid('hand') });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body.result).toBe('received');

    const rows = await w.rows<{ kind: string; file_name: string | null }>(`SELECT kind, file_name FROM submissions WHERE work_id = ? ORDER BY id`, work);
    expect(rows).toEqual([{ kind: 'photo', file_name: 'page1.jpg' }, { kind: 'document', file_name: 'notes.pdf' }]);
    expect((await w.rows<{ status: string }>(`SELECT status FROM work WHERE id = ?`, work))[0].status).toBe('submitted');
    // One ping for the teacher, not one per file.
    expect(texts(w, 'anita').filter((t) => t.includes('submitted "Show your working"'))).toHaveLength(1);

    const view = (await w.api<any>('anita', `/teacher/assignments/${id}`)).body.work.find((r: any) => r.workId === work);
    expect(view.submissions.map((s: any) => [s.kind, s.fileName, s.hasFile])).toEqual([['photo', 'page1.jpg', true], ['document', 'notes.pdf', true]]);
    for (const s of view.submissions) expect((await w.raw('anita', `/submissions/${s.id}/file`)).status).toBe(200);
    expect((await w.raw('kavita', `/submissions/${view.submissions[0].id}/file`)).status).toBe(404);
  });

  it('can still hand in typed words alone, or words with a file', async () => {
    const { w, work } = await open_();
    expect((await post(w, 'aarav', `/student/work/${work}/submit`, { text: 'a = 1, b = 2, so c = 3', requestId: rid('t') })).body.result).toBe('received');
    const more = await post(w, 'aarav', `/student/work/${work}/submit`, { text: 'and a photo', attachmentIds: [await upload(w, 'aarav', 'proof.jpg', 1500, 'image/jpeg')], requestId: rid('t2') });
    expect(more.status).toBe(200);
    expect(await w.rows(`SELECT kind FROM submissions WHERE work_id = ? ORDER BY id`, work)).toEqual([{ kind: 'text' }, { kind: 'text' }, { kind: 'photo' }]);
  });

  it('refuses an empty hand-in, and files that are not theirs', async () => {
    const { w, work } = await open_();
    const empty = await post(w, 'aarav', `/student/work/${work}/submit`, { text: '', requestId: rid('e') });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe('Type your answer, or attach a photo or file.');

    // Diya's upload cannot be handed in as Aarav's answer, and nothing is stored.
    const theirs = await upload(w, 'diya', 'diya.pdf');
    const stolen = await post(w, 'aarav', `/student/work/${work}/submit`, { text: 'mine', attachmentIds: [theirs], requestId: rid('s') });
    expect(stolen.status).toBe(404);
    expect(await w.rows(`SELECT 1 FROM submissions WHERE work_id = ?`, work)).toEqual([]);

    // Nor can Diya hand in anything on Aarav's work.
    expect((await post(w, 'diya', `/student/work/${work}/submit`, { text: 'hi', requestId: rid('d') })).status).toBe(404);
  });
});

describe('uploads', () => {
  it('are only their sender\'s until attached, and cannot be borrowed by someone else\'s task', async () => {
    const w = await school();
    const file = await upload(w, 'anita');
    expect(await opens(w, 'anita', file)).toBe(200);
    for (const who of ['farah', 'aarav', 'meera']) expect(await opens(w, who, file)).toBe(404);

    const borrowed = await task(w, 'prakash', '8A', 'Borrowed', { attachmentIds: [file] });
    expect(borrowed.status).toBe(404);
    expect(await w.rows(`SELECT 1 FROM assignments WHERE title = 'Borrowed'`)).toEqual([]); // nothing was made
    expect(w.events()).toContain('access_denied' as never);
  });

  it('are forgotten, unattached, after a day', async () => {
    const w = await school();
    const file = await upload(w, 'anita');
    vi.setSystemTime(new Date(MONDAY_10AM.getTime() + 25 * 3_600_000));
    const late = await task(w, 'anita', '8B', 'Too late', { attachmentIds: [file] });
    expect(late.status).toBe(404);
    await w.tick(new Date('2026-12-17T05:00:00Z')); // the hourly housekeeping
    expect(await w.rows(`SELECT 1 FROM attachments WHERE purpose IS NULL`)).toEqual([]);
  });

  it('take pictures, PDFs and Office files, up to 10 MB, and nothing else', async () => {
    const w = await school();
    expect((await w.uploadFile('anita', 'run.exe', 100, 'application/x-msdownload')).status).toBe(415);
    expect((await w.uploadFile('anita', 'page.html', 100, 'text/html')).status).toBe(415);
    expect((await w.uploadFile('anita', 'logo.svg', 100, 'image/svg+xml')).status).toBe(415);
    expect((await w.uploadFile('anita', 'empty.pdf', 0)).status).toBe(400);
    const big = await w.uploadFile('anita', 'big.pdf', 11 * 1024 * 1024);
    expect(big.status).toBe(413);
    expect(big.body.error).toContain('10 MB');
    // A browser that leaves the type blank is read by the ending of the name.
    expect((await w.uploadFile('anita', 'marks.xlsx', 200, '')).body.file).toMatchObject({ name: 'marks.xlsx', kind: 'document' });
    expect(w.uploads).toHaveLength(1);
  });

  it('are refused for people who are neither teacher nor student, and capped per day', async () => {
    const w = await school();
    expect((await w.uploadFile('stranger', 'a.pdf')).status).toBe(403);
    for (let i = 0; i < 40; i++) expect((await w.uploadFile('anita', `f${i}.pdf`, 10)).status).toBe(200);
    const over = await w.uploadFile('anita', 'one-more.pdf', 10);
    expect(over.status).toBe(429);
    expect((await w.uploadFile('aarav', 'mine.pdf', 10)).status).toBe(200); // the cap is per person
  });

  it('go as a file when Telegram will not take the picture as a photo, and say so when the bot is blocked', async () => {
    const w = await school();
    w.refuseUpload = (method) => (method === 'sendPhoto' ? 400 : null);
    const r = await w.uploadFile('anita', 'odd.png', 500, 'image/png');
    expect(r.body.file).toMatchObject({ name: 'odd.png', kind: 'document' });
    expect(w.uploads.map((u) => u.method)).toEqual(['sendDocument']);

    w.refuseUpload = () => 403;
    const blocked = await w.uploadFile('anita', 'a.pdf');
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toContain('press Start');
    w.refuseUpload = () => 500;
    expect((await w.uploadFile('anita', 'b.pdf')).status).toBe(502);
    expect(await w.rows(`SELECT 1 FROM attachments WHERE file_name IN ('a.pdf', 'b.pdf')`)).toEqual([]); // nothing remembered for a file Telegram did not keep
  });
});
