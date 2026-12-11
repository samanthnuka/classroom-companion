// Entry point for Telegram updates: de-duplicate, identify, route, then send anything queued.

import type { Env } from '../env';
import { getSetting, nowIso, one, run } from '../lib/db';
import { log, record } from '../lib/log';
import { AccessDenied, asChosen, loadPrincipal, ownsStudent, persona, requireTeacherWork, type UserRow } from '../domain/access';
import { normaliseCode } from '../domain/onboarding';
import { flushOutbox } from '../messaging/outbox';
import { openApp } from '../messaging/render';
import { sendMessage, tg } from './api';
import { handleCallback } from './callbacks';
import { clearState, peekState, say, setState, type Ctx, type Incoming, type IncomingFile } from './context';
import { remindMenu } from './demo';
import { dashboard, handleCode, help, NOT_LINKED, showSwitch, welcome } from './onboarding';
import { handleStudent, studentToday } from './student';
import * as teacher from './teacher';

interface TgUser { id: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean }
interface TgFile { file_id: string; file_unique_id: string; file_name?: string; mime_type?: string; file_size?: number }
interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
  media_group_id?: string;
  photo?: TgFile[];
  document?: TgFile;
  voice?: TgFile;
  audio?: TgFile;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: { message_id: number; chat: { id: number; type: string } } };
  my_chat_member?: { chat: { id: number; type: string }; from: TgUser; new_chat_member: { status: string } };
}

export function upsertUser(db: D1Database, from: TgUser, chatId: number) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || null;
  return one<UserRow>(
    db,
    `INSERT INTO users (tg_id, chat_id, tg_name, tg_username, created_at) VALUES (?,?,?,?,?)
     ON CONFLICT(tg_id) DO UPDATE SET chat_id = excluded.chat_id, tg_name = excluded.tg_name, tg_username = excluded.tg_username, reachable = 1
     RETURNING id, tg_id, chat_id, tg_name, tg_username, acting_as, reachable`,
    from.id, chatId, name, from.username ?? null, nowIso(),
  ) as Promise<UserRow>;
}

function fileOf(m: TgMessage): IncomingFile | undefined {
  const map = (kind: IncomingFile['kind'], f: TgFile, mime?: string): IncomingFile => ({
    kind, fileId: f.file_id, fileUniqueId: f.file_unique_id, fileName: f.file_name, mime: f.mime_type ?? mime,
  });
  if (m.photo?.length) return map('photo', m.photo[m.photo.length - 1], 'image/jpeg'); // largest size
  if (m.voice) return map('voice', m.voice, 'audio/ogg');
  if (m.document) return map('document', m.document);
  if (m.audio) return map('document', m.audio);
  return undefined;
}

export async function handleUpdate(env: Env, update: TgUpdate, now: Date = new Date()): Promise<void> {
  const db = env.DB;
  // Telegram retries until it gets a 200. Claim the update id so a retry does nothing.
  const fresh = await run(db, `INSERT OR IGNORE INTO updates_seen (update_id, received_at) VALUES (?,?)`, update.update_id, nowIso(now));
  if (!fresh) return log('duplicate_ignored', { updateId: update.update_id });

  if (update.my_chat_member) {
    const reachable = update.my_chat_member.new_chat_member.status === 'kicked' ? 0 : 1;
    await run(db, `UPDATE users SET reachable = ? WHERE tg_id = ?`, reachable, update.my_chat_member.from.id);
    return;
  }

  const callback = update.callback_query;
  const message = update.message;
  const chat = callback?.message?.chat ?? message?.chat;
  const from = callback?.from ?? message?.from;
  if (!chat || !from || from.is_bot) return;
  if (chat.type !== 'private') {
    if (message?.text?.startsWith('/')) await sendMessage(env, chat.id, 'Please message me directly — I keep each student’s work private.');
    return;
  }

  const user = await upsertUser(db, from, chat.id);
  const ctx: Ctx = { env, db, p: asChosen(await loadPrincipal(db, user)), chatId: chat.id, publicUrl: await getSetting(db, 'public_url'), now, tapped: callback?.message?.message_id };

  try {
    if (callback) {
      // Stop the button spinner first; the reply follows as a message.
      await tg(env, 'answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
      await handleCallback(ctx, callback.data ?? '');
    } else if (message) {
      await handleMessage(ctx, message);
    }
  } catch (err) {
    if (err instanceof AccessDenied) {
      await say(ctx, "That isn't available to you.").catch(() => {});
    } else {
      log('update_failed', { updateId: update.update_id, error: (err as Error).message });
      await record(db, { type: 'error', actorUserId: user.id, detail: (err as Error).message.slice(0, 200) }).catch(() => {});
      await say(ctx, 'Sorry, something went wrong on my side. Please try that again.', [openApp(ctx.publicUrl)]).catch(() => {});
    }
  }
  await flushOutbox(env, now);
}

async function handleMessage(ctx: Ctx, message: TgMessage) {
  const text = (message.text ?? message.caption ?? '').trim();
  const incoming: Incoming = {
    messageId: message.message_id,
    text,
    replyToMessageId: message.reply_to_message?.message_id,
    albumId: message.media_group_id,
    file: fileOf(message),
  };

  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(text);
  if (start) {
    const code = start[1] ? normaliseCode(start[1]) : null;
    return code ? handleCode(ctx, code) : welcome(ctx);
  }
  const code = !incoming.file ? normaliseCode(text) : null;
  if (code) return handleCode(ctx, code);

  const who = persona(ctx.p);
  if (text.startsWith('/')) {
    const command = text.split(/[\s@]/)[0].toLowerCase();
    await clearState(ctx);
    if (command === '/help') return help(ctx);
    if (who.type === 'unknown') return say(ctx, NOT_LINKED);
    if (command === '/app') return say(ctx, 'Open Classroom Companion:', [openApp(ctx.publicUrl)]);
    if (command === '/dashboard') return dashboard(ctx);
    if (command === '/switch') return showSwitch(ctx);
    if (command === '/today' || command === '/risk') {
      if (who.type === 'student') return studentToday(ctx, who.student);
      if (ctx.p.teaching.length) return teacher.briefing(ctx);
      return ctx.p.coordinatorOf.length ? teacher.schoolBriefing(ctx) : help(ctx);
    }
    if (command === '/new') return who.type === 'staff' ? teacher.help(ctx) : help(ctx);
    if (command === '/remind') return who.type === 'staff' ? remindMenu(ctx) : help(ctx);
    return help(ctx);
  }

  // Replying to a message about a particular student (siblings, or a teacher-and-student
  // account) routes to that student, whatever /switch says.
  let studentId: number | null = null;
  if (incoming.replyToMessageId) {
    const row = await one<{ student_id: number | null; user_id: number | null; work_id: number | null; kind: string; payload: string }>(
      ctx.db, `SELECT student_id, user_id, work_id, kind, payload FROM outbox WHERE chat_id = ? AND tg_message_id = ?`, ctx.chatId, incoming.replyToMessageId,
    );
    if (row?.student_id && row.user_id == null) studentId = row.student_id;

    // Swiping to reply on an alert means the same as tapping its button. The alert was found by the chat it
    // was sent to, which is this one: it may have been set by someone else, and passed to whoever has the subject now.
    const spoken = !incoming.file || incoming.file.kind === 'voice';
    if (row?.kind === 'teacher_alert' && row.work_id && spoken) {
      const reason = String(JSON.parse(row.payload || '{}').reason);
      const state = reason === 'submission' ? 'feedback' : ['blocked', 'still_blocked', 'question', 'cant_upload'].includes(reason) ? 'reply' : null;
      if (state) {
        await requireTeacherWork(ctx.db, ctx.p, row.work_id);
        await setState(ctx, state, { workId: row.work_id });
        return teacher.handleTeacher(ctx, incoming);
      }
    }
  }
  const state = await peekState(ctx);
  const waitingOnStudent = state && (['awaiting_answer', 'blocked_note'].includes(state.state)
    || (state.state === 'album' && state.data.albumId === incoming.albumId)); // the next page of their album
  if (!studentId && waitingOnStudent && state.data.studentId) studentId = state.data.studentId;

  // "Give feedback" and "Reply" can be tapped while a shared account is chatting as a child.
  // What is typed or said next is still the teacher's.
  const teacherTurn = !studentId && (state?.state === 'feedback' || state?.state === 'reply')
    && (!incoming.file || incoming.file.kind === 'voice');
  if (teacherTurn) return teacher.handleTeacher(ctx, incoming);

  const student = studentId && ownsStudent(ctx.p, studentId)
    ? ctx.p.students.find((s) => s.studentId === studentId)
    : who.type === 'student' ? who.student : undefined;

  if (student) return handleStudent(ctx, student, incoming);
  if (who.type === 'staff') return teacher.handleTeacher(ctx, incoming);
  return say(ctx, NOT_LINKED);
}
