// A student's chat: updates, blockers and submissions in their own words.
// The model suggests what a message means; if it is unsure (or down) the student picks
// with a button. Nothing a student types can touch anyone else's data.

import { many, one } from '../lib/db';
import { formatWhen } from '../lib/time';
import { words } from '../lib/text';
import { nowIso } from '../lib/db';
import { teacherNameSql, type StudentProfile } from '../domain/access';
import { OPEN_STATUSES, studentStatusText, type WorkStatus } from '../domain/status';
import { acknowledge, addPages, addSubmission, attachFile, raiseFlag, reportBlocked, reportProgress } from '../domain/work';
import { CONFIDENCE_FLOOR, interpretStudent, type StudentIntent } from '../llm/understand';
import { transcribe } from '../llm/client';
import { studentButtons, openApp } from '../messaging/render';
import { downloadFile, type Button } from './api';
import { asksForList, asksForTime, asksOnlyWhenDue } from './phrases';
import { clearState, peekState, say, setState, sourceKey, takeState, type Ctx, type Incoming, type IncomingFile } from './context';

export interface OpenWork {
  id: number;
  status: WorkStatus;
  title: string;
  subject: string | null;
  instructions: string;
  due_at: string;
  teacher_name: string | null;
}

export async function openWork(ctx: Ctx, studentId: number): Promise<OpenWork[]> {
  return many<OpenWork>(
    ctx.db,
    `SELECT w.id, w.status, a.title, a.subject, a.instructions, a.due_at,
            ${teacherNameSql()} AS teacher_name
       FROM work w JOIN assignments a ON a.id = w.assignment_id
      WHERE w.student_id = ? AND a.status = 'published' AND w.status IN (${[...OPEN_STATUSES, 'submitted'].map(() => '?').join(',')})
      ORDER BY (w.status = 'submitted'), a.due_at LIMIT 12`,
    studentId, ...OPEN_STATUSES, 'submitted',
  );
}

const teacher = (w: OpenWork) => w.teacher_name ?? 'your teacher';
const label = (w: OpenWork) => `${w.subject ? `${w.subject}: ` : ''}${w.title}`.slice(0, 60);

/** Asked of a stuck student: how to answer (typed or spoken), and what a useful answer sounds like. */
export const STUCK_DETAIL_PROMPT =
  "I've told your teacher. What part is confusing? Type it here or send a voice note, for example: “I don't know how to start”, “I don't understand question 3” or “I can't think of what to write”.";

/** What a stuck student adds when asked what part is confusing: the teacher hears it, in their words. */
async function addDetail(ctx: Ctx, w: OpenWork, said: string) {
  const detail = said.slice(0, 200);
  await clearState(ctx);
  await reportBlocked(ctx.db, w.id, ctx.p.user.id, detail);
  return say(ctx, `Thanks. I've told ${teacher(w)}: “${detail}”`);
}

interface Held { text: string; file: IncomingFile; key: string }

// `files` are waiting to be handed in. `pages` are photos that go along with a question.
type Pending =
  | { text: string; file?: IncomingFile; files?: Held[]; pages?: Held[]; intent?: StudentIntent['intent']; note?: string | null; workId?: number; key: string; studentId?: number };

const NOTHING_PENDING = '👋 Nothing is pending. You have sent everything 🎉';

/** Intents that can only be about work not yet handed in. */
const ABOUT_TODO: StudentIntent['intent'][] = ['acknowledge', 'progress', 'says_done', 'cannot_upload', 'blocked'];

/** More than the name of a task: a question, or a cry for help. */
const ASKS = /\?|\b(stuck|doubt|understand|samajh|confus\w*|help|how|why|what|which|when|where)\b/i;

const pickButtons = (list: OpenWork[]): Button[][] => list.slice(0, 8).map((w) => [{ text: label(w), data: `pick:${w.id}` }]);

const intentButtons: Button[][] = [
  [{ text: "I'm working on it ✍️", data: 'as:progress' }, { text: "I'm stuck 🙋", data: 'as:blocked' }],
  [{ text: 'This is my answer 📤', data: 'as:answer' }, { text: 'Ask my teacher ❓', data: 'as:question' }],
];

export async function handleStudent(ctx: Ctx, student: StudentProfile, m: Incoming) {
  // Out of every section (made inactive, or transferred): nothing is owed, and nothing is taken.
  if (student.classId == null) {
    return say(ctx, `Hi ${student.name.split(' ')[0]}. Your account is not active at school right now, so I can't take work from you. If that is a mistake, please ask the school coordinator.`);
  }
  const open = await openWork(ctx, student.studentId);
  const hold = (state: string, data: Record<string, unknown>) => setState(ctx, state, { ...data, studentId: student.studentId });

  // Replying to one of our messages is the clearest way to say which task you mean.
  let replied: OpenWork | undefined;
  if (m.replyToMessageId) {
    const row = await one<{ work_id: number }>(ctx.db, `SELECT work_id FROM outbox WHERE chat_id = ? AND tg_message_id = ?`, ctx.chatId, m.replyToMessageId);
    replied = open.find((w) => w.id === row?.work_id);
  }

  const state = await peekState(ctx);
  const waiting = state && ['awaiting_answer', 'blocked_note'].includes(state.state) ? open.find((w) => w.id === state.data.workId) : undefined;

  // We asked for their work. What comes next is taken as that, unless it plainly says otherwise.
  const asked = state?.state === 'awaiting_answer' && (m.file || m.text) ? waiting : undefined;
  if (asked) await clearState(ctx);
  // We asked what part is confusing: what they say next, typed or spoken, is that detail.
  const detailFor = state?.state === 'blocked_note' ? waiting : undefined;
  if (detailFor && !m.file && m.text) return addDetail(ctx, detailFor, m.text);

  if (!open.length) {
    return say(ctx, `You have no open work right now, ${student.name.split(' ')[0]} 🎉`, [openApp(ctx.publicUrl, 'See past work')]);
  }

  let target = replied ?? asked ?? (open.length === 1 ? open[0] : undefined);

  if (m.file && m.file.kind !== 'voice') {
    // Page two of an album goes where page one went.
    const album = m.albumId && state?.state === 'album' && state.data.albumId === m.albumId ? open.find((w) => w.id === state.data.workId) : undefined;
    if (album) return submit(ctx, album, m.file, m.text, sourceKey(ctx, m.messageId));
    // The caption can say this is not finished work: a photo of the question they are stuck on.
    const said = m.text ? await readMessage(ctx, student, open, m.text) : null;
    if (said?.ok && said.data.confidence >= CONFIDENCE_FLOOR && (said.data.intent === 'blocked' || said.data.intent === 'question')) {
      if (!replied && said.data.item && open[said.data.item - 1]) target = open[said.data.item - 1];
      const key = sourceKey(ctx, m.messageId);
      const note = said.data.note ?? m.text.slice(0, 160);
      if (target) return applyIntent(ctx, student, target, said.data.intent, note, m.text, m.file, key);
      await hold('pending', { text: m.text, file: m.file, intent: said.data.intent, note, key } satisfies Pending);
      return say(ctx, 'Which task is this about?', pickButtons(open));
    }
    if (target) {
      if (m.albumId) await hold('album', { albumId: m.albumId, workId: target.id });
      return submit(ctx, target, m.file, m.text, sourceKey(ctx, m.messageId));
    }
    // Not picked yet: keep every file sent so far, not only the last one.
    const count = await holdFile(ctx, student.studentId, { text: m.text, file: m.file, key: sourceKey(ctx, m.messageId) });
    return say(ctx, count > 1 ? `Got ${count} files. Which task are they for?` : 'Got the file. Which task is it for?', pickButtons(open));
  }

  let text = m.text;
  if (m.file?.kind === 'voice') {
    const audio = await downloadFile(ctx.env, m.file.fileId);
    const heard = audio ? await transcribe(ctx.env, audio.bytes, 'voice.ogg', m.file.mime ?? 'audio/ogg') : null;
    if (!heard) {
      // We are waiting for words about what is confusing, not for work: the recording is not their answer.
      if (detailFor) return say(ctx, "I couldn't make out that voice note. Please type what is confusing.");
      // No transcript: keep the voice note itself as the submission rather than lose it.
      if (target) return submit(ctx, target, m.file, '', sourceKey(ctx, m.messageId));
      await holdFile(ctx, student.studentId, { text: '', file: m.file, key: sourceKey(ctx, m.messageId) });
      return say(ctx, 'Got your voice note. Which task is it for?', pickButtons(open));
    }
    // Shown back, so a word the model misheard is seen by the child who said it. A long recitation is cut short.
    await say(ctx, `🎙 I heard: “${heard.length > 300 ? `${heard.slice(0, 300)}…` : heard}”`);
    if (detailFor) return addDetail(ctx, detailFor, heard);
    text = heard;
  }
  if (!text) return say(ctx, 'Send me a message, photo, file or voice note about your homework.');
  if (asksForList(text)) return studentToday(ctx, student);
  if (asksOnlyWhenDue(text)) return whenDue(ctx, student, open, replied ?? asked ?? byName(open, text));

  const res = await readMessage(ctx, student, open, text);
  const read = res.ok ? res.data : null;
  // Asking for more time is the teacher's call, whatever the model reads into the message.
  const forTime = asksForTime(text);
  const meant: StudentIntent['intent'] = forTime ? 'question' : read?.intent ?? 'unclear';
  if (asked && !forTime && (!read || read.confidence < CONFIDENCE_FLOOR || meant === 'unclear' || meant === 'answer')) {
    return submit(ctx, target!, m.file, text, sourceKey(ctx, m.messageId));
  }
  const named = read?.item ? open[read.item - 1] : undefined;
  if (!replied && named) target = named;
  const vague = !forTime && (!read || read.confidence < CONFIDENCE_FLOOR || meant === 'unclear');

  // Photos are waiting for a task, and this is typed or said instead of tapping one.
  const held = state?.state === 'pending' && state.data.studentId === student.studentId && !state.data.workId
    ? (state.data.files as Held[] | undefined) : undefined;
  if (held) {
    // "chapter 3 one" answers "which task?", even when the model reads it as a question.
    const justTheName = text.split(/\s+/).length <= 6 && !ASKS.test(text);
    if (named && (justTheName || vague || meant === 'answer' || meant === 'says_done')) {
      if (await takeState(ctx, 'pending')) return submitAll(ctx, named, held);
    }
    if (vague || (!named && ['answer', 'says_done', 'acknowledge', 'progress', 'cannot_upload'].includes(meant))) {
      return say(ctx, 'Which task are your files for? Tap one.', pickButtons(open));
    }
  }
  // Photos sent a moment ago go with "I'm stuck" or a question about them.
  const pages = held && (meant === 'blocked' || meant === 'question') ? held : undefined;
  const shown = pages?.[pages.length - 1];
  const file = shown?.file ?? m.file;

  const pending: Pending = { text, file, pages, note: read?.note, workId: target?.id, key: shown?.key ?? sourceKey(ctx, m.messageId) };

  if (vague) {
    await hold('pending', pending);
    return say(ctx, res.ok ? "I'm not sure I got that. What do you mean?" : "I can't read messages properly right now, but I've kept it. What is it about?", intentButtons);
  }
  if (meant === 'chitchat') {
    const left = open.filter((w) => w.status !== 'submitted').length;
    return say(ctx, left ? `👋 You have ${left} open task(s). Tell me if you're stuck, or send your work here.` : NOTHING_PENDING, [openApp(ctx.publicUrl)]);
  }
  if (meant === 'my_work') return studentToday(ctx, student);
  if (meant === 'not_received') {
    // "never got the poem homework" is about one task; "never got it" is about all that is pending.
    const one = replied ?? byName(open, text);
    return resend(ctx, student, one && one.status !== 'submitted' ? [one] : open);
  }
  // "Half done" or "done sir" is about work still to be handed in, not what is already with the teacher.
  const todo = open.filter((w) => w.status !== 'submitted');
  let choices = open;
  if (!target && ABOUT_TODO.includes(meant)) {
    if (!todo.length && meant !== 'blocked') return say(ctx, NOTHING_PENDING, [openApp(ctx.publicUrl)]);
    if (todo.length === 1) target = todo[0];
    else if (todo.length) choices = todo;
  }
  if (!target) {
    await hold('pending', { ...pending, intent: meant });
    return say(ctx, 'Which task is this about?', pickButtons(choices));
  }
  return applyIntent(ctx, student, target, meant, read?.note ?? text.slice(0, 160), text, file, pending.key, !!asked, pages);
}

/** The one open task whose name or subject the message uses: "when is the poem due?" */
function byName(open: OpenWork[], message: string): OpenWork | undefined {
  const said = new Set(words(message));
  const scores = open.map((w) => words(`${w.subject ?? ''} ${w.title}`).filter((x) => said.has(x)).length);
  const best = Math.max(0, ...scores);
  return best && scores.filter((s) => s === best).length === 1 ? open[scores.indexOf(best)] : undefined;
}

/** "When do we have to submit?": only the date is wanted, so nobody else is asked. */
async function whenDue(ctx: Ctx, student: StudentProfile, open: OpenWork[], meant: OpenWork | undefined) {
  const w = meant ?? (open.length === 1 ? open[0] : undefined);
  if (!w) return studentToday(ctx, student);
  await acknowledge(ctx.db, w.id, ctx.p.user.id);
  return say(ctx, `⏰ "${w.title}" is due ${formatWhen(w.due_at, student.timezone)}.`);
}

const readMessage = (ctx: Ctx, student: StudentProfile, open: OpenWork[], message: string) =>
  interpretStudent(ctx.env, {
    message,
    open: open.map((w, i) => ({ n: i + 1, subject: w.subject, title: w.title, due: formatWhen(w.due_at, student.timezone), status: studentStatusText(w.status) })),
    actorUserId: ctx.p.user.id,
    schoolId: student.schoolId,
  });

/** Finish a message that needed the student to tap a task or a meaning. */
export async function resumePending(ctx: Ctx, student: StudentProfile, choice: { workId?: number; intent?: StudentIntent['intent'] }) {
  const pending = (await takeState(ctx, 'pending')) as Pending | null;
  if (!pending) return say(ctx, 'That was a while ago. Send it again please.');
  const open = await openWork(ctx, student.studentId);
  const workId = choice.workId ?? pending.workId;
  const intent = choice.intent ?? pending.intent;
  const target = open.find((w) => w.id === workId) ?? (open.length === 1 ? open[0] : undefined);
  if (!target) {
    await setState(ctx, 'pending', { ...pending, intent, studentId: student.studentId });
    return say(ctx, 'Which task is this about?', pickButtons(open));
  }
  if (pending.files) return submitAll(ctx, target, pending.files);
  if (!intent) {
    await setState(ctx, 'pending', { ...pending, workId: target.id, studentId: student.studentId });
    return say(ctx, `For "${target.title}" — what do you mean?`, intentButtons);
  }
  return applyIntent(ctx, student, target, intent, pending.note ?? pending.text.slice(0, 160), pending.text, pending.file, pending.key, false, pending.pages);
}

async function applyIntent(
  ctx: Ctx, student: StudentProfile, w: OpenWork, intent: StudentIntent['intent'],
  note: string, text: string, file: IncomingFile | undefined, key: string, wasAsked = false, pages?: Held[],
) {
  const due = formatWhen(w.due_at, student.timezone);
  const me = ctx.p.user.id;

  // A file sent with a question or "I'm stuck" is shown to the teacher; one tap turns it into the submission.
  const shows = file && file.kind !== 'voice' && (intent === 'blocked' || intent === 'question');
  const finished: Button[][] = [];
  if (shows) {
    await attachFile(ctx.db, {
      workId: w.id, kind: file.kind, text: text || null, fileId: file.fileId, fileUniqueId: file.fileUniqueId,
      fileName: file.fileName, mime: file.mime, sourceKey: key,
    });
    if (pages) await addPages(ctx.db, pages.slice(0, -1).map((h) => submission(w, h.file, h.text, h.key)));
    note = `${note} (file attached)`.slice(0, 200);
  }
  // Read as something else, but it may have been the work after all: one tap still hands it in.
  // ("says_done" and "answer" are left out: the one asks for the work again, the other submits it.)
  if (shows || (wasAsked && intent !== 'says_done' && intent !== 'answer')) {
    await setState(ctx, 'pending', { text, file, files: shows ? pages : undefined, intent: 'answer', workId: w.id, studentId: student.studentId, key } satisfies Pending);
    finished.push([{ text: shows ? 'That was my finished work 📤' : 'That was my answer 📤', data: `pick:${w.id}` }]);
  }
  const more = finished.length ? finished : undefined;

  switch (intent) {
    case 'acknowledge':
      await acknowledge(ctx.db, w.id, me);
      return say(ctx, `👍 Noted. "${w.title}" is due ${due}.`, more);
    case 'progress':
      await reportProgress(ctx.db, w.id, me, note);
      return say(ctx, `Good going ✍️ "${w.title}" is due ${due}.`, more);
    case 'blocked': {
      const ok = await reportBlocked(ctx.db, w.id, me, note);
      if (!ok) return say(ctx, `"${w.title}" is already submitted. Your teacher will review it.`);
      return say(ctx, `Thanks for saying. I've told ${teacher(w)} you're stuck on "${w.title}": “${note}”`, [[{ text: 'Add more detail', data: `stuck:${w.id}` }], ...finished]);
    }
    case 'question':
      await raiseFlag(ctx.db, w.id, 'question', note, me);
      if (asksForTime(text)) return say(ctx, `I've passed that to ${teacher(w)}. "${w.title}" is still due ${due} unless they change it.`, more);
      return say(ctx, `Here is what was set for "${w.title}":\n\n${w.instructions}\n\n⏰ Due ${due}\n\nI've also passed your question to ${teacher(w)}.`, more);
    case 'says_done':
      await reportProgress(ctx.db, w.id, me, note);
      await setState(ctx, 'awaiting_answer', { workId: w.id, studentId: student.studentId });
      return say(ctx, `Nice! Send a photo or file of "${w.title}" here, or type your answer.`, [[{ text: "I'll show it in class 📒", data: `inclass:${w.id}` }]]);
    case 'cannot_upload':
      await raiseFlag(ctx.db, w.id, 'cant_upload', note, me);
      return say(ctx, `No problem. Bring it to class — I've told ${teacher(w)} it could not be sent. You can also type your answers here.`, more);
    case 'answer':
      return submit(ctx, w, file, text, key);
    default:
      return say(ctx, 'What do you mean?', intentButtons);
  }
}

/** Adds to the files waiting for a task. One statement, so two pages arriving together are both kept. */
async function holdFile(ctx: Ctx, studentId: number, held: Held): Promise<number> {
  const first: Pending = { text: held.text, files: [held], intent: 'answer', key: held.key, studentId };
  const row = await one<{ n: number }>(
    ctx.db,
    `INSERT INTO chat_state (user_id, state, data, expires_at) VALUES (?, 'pending', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       data = CASE WHEN chat_state.state = 'pending' AND chat_state.expires_at > ?
                    AND json_extract(chat_state.data, '$.studentId') = ? AND json_type(chat_state.data, '$.files') = 'array'
                    AND json_extract(chat_state.data, '$.workId') IS NULL
                   THEN json_insert(chat_state.data, '$.files[#]', json(?)) ELSE excluded.data END,
       state = 'pending', expires_at = excluded.expires_at
     RETURNING json_array_length(data, '$.files') AS n`,
    ctx.p.user.id, JSON.stringify(first), nowIso(new Date(ctx.now.getTime() + 15 * 60_000)), nowIso(ctx.now), studentId, JSON.stringify(held),
  );
  return row!.n;
}

const submission = (w: OpenWork, file: IncomingFile | undefined, text: string, key: string) => ({
  workId: w.id,
  kind: file ? file.kind : ('text' as const),
  text: text || null,
  fileId: file?.fileId,
  fileUniqueId: file?.fileUniqueId,
  fileName: file?.fileName,
  mime: file?.mime,
  sourceKey: key,
});

/** Several files that were waiting for the student to name the task. */
async function submitAll(ctx: Ctx, w: OpenWork, held: Held[]) {
  const [first, ...rest] = held;
  if (!rest.length) return submit(ctx, w, first.file, first.text, first.key);
  const result = await addSubmission(ctx.db, { ...submission(w, first.file, first.text, first.key), actorUserId: ctx.p.user.id });
  if (result === 'closed') return say(ctx, `"${w.title}" is already closed, so I did not add these.`);
  await addPages(ctx.db, rest.map((h) => submission(w, h.file, h.text, h.key)));
  return say(ctx, `✅ Received ${held.length} files for "${w.title}". ${teacher(w)} will review them.`);
}

async function submit(ctx: Ctx, w: OpenWork, file: IncomingFile | undefined, text: string, key: string) {
  const result = await addSubmission(ctx.db, { ...submission(w, file, text, key), actorUserId: ctx.p.user.id });
  const replies = {
    received: `✅ Received for "${w.title}". ${teacher(w)} will review it.`,
    added: `✅ Added to your submission for "${w.title}".`,
    duplicate: 'You already sent that one ✅',
    closed: `"${w.title}" is already closed, so I did not add this.`,
  };
  return say(ctx, replies[result]);
}

/** "My son says he never got it. Please send again." */
export async function resend(ctx: Ctx, student: StudentProfile, open: OpenWork[]) {
  const pending = open.filter((w) => w.status !== 'submitted');
  const todo = pending.slice(0, 5);
  if (!todo.length) return say(ctx, 'Nothing is pending — you have submitted everything. 🎉');
  if (pending.length > todo.length) {
    await say(ctx, `Here are the ${todo.length} due soonest. ${pending.length - todo.length} more ${pending.length - todo.length === 1 ? 'is' : 'are'} in the app.`, [openApp(ctx.publicUrl, 'See all')]);
  } else {
    await say(ctx, `Here ${todo.length === 1 ? 'it is' : 'they are'} again:`);
  }
  for (const w of todo) {
    // Stays visible in the teacher's list until the student responds to the resend.
    await raiseFlag(ctx.db, w.id, 'not_received', 'Asked to be sent it again (resent)', ctx.p.user.id);
    await say(ctx, `📘 ${w.subject ?? ''} ${w.title}\n${w.instructions}\n\n⏰ Due ${formatWhen(w.due_at, student.timezone)}`, studentButtons(w.id, ctx.publicUrl, w.status));
  }
}

export async function studentToday(ctx: Ctx, student: StudentProfile) {
  const open = await openWork(ctx, student.studentId);
  if (!open.length) return say(ctx, 'Nothing due. 🎉', [openApp(ctx.publicUrl, 'See past work')]);
  const lines = open.map((w, i) => `${i + 1}. ${label(w)}\n    ${studentStatusText(w.status)} · due ${formatWhen(w.due_at, student.timezone)}`);
  return say(ctx, `📚 ${student.name.split(' ')[0]}, your work:\n\n${lines.join('\n')}`, [openApp(ctx.publicUrl)]);
}
