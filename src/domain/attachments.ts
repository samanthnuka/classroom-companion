// Files that ride along with a task, a reply, feedback, or a student's answer from the app. Always
// optional. The bytes stay in Telegram: a row here is a `file_id` and who may see it (access.ts decides).

import type { Env } from '../env';
import { many, marks, nowIso, one, run } from '../lib/db';
import { enqueueMany, ASAP } from '../messaging/outbox';
import { ensureAttachments } from '../schema';
import { TelegramError, uploadFile } from '../telegram/api';
import type { IncomingFile } from '../telegram/context';
import type { Principal, UploadRow } from './access';
import { OPEN_STATUSES } from './status';

export const MAX_BYTES = 10 * 1024 * 1024; // the Mini App sends the file through this Worker, so keep it modest
export const MAX_FILES = 5; // per task, message or answer
const UPLOADS_PER_DAY = 40;
/** A file sent in chat without words waits this long for the task it belongs to. */
export const TRAY_MINUTES = 30;

/** What may be attached from the app: pictures, PDFs, Office files, text. Anything at all may be sent in chat. */
const BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', csv: 'text/csv',
};
const ALLOWED = new Set(Object.values(BY_EXTENSION));
const AS_PHOTO = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PHOTO_LIMIT = 5 * 1024 * 1024; // Telegram's own limit for photos is 10 MB, and it shrinks them

export class UploadRefused extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = 'UploadRefused';
  }
}

export interface FileOut { id: number; name: string; kind: 'photo' | 'document'; size: number | null }
export interface Attached { id: number; kind: 'photo' | 'document'; fileId: string; name: string | null }

const shown = (r: { id: number; kind: string; file_name: string | null; size: number | null }): FileOut => ({
  id: r.id, kind: r.kind === 'photo' ? 'photo' : 'document', name: r.file_name || (r.kind === 'photo' ? 'Photo' : 'File'), size: r.size,
});

/** A name that is safe to show and to put in a caption. */
export const cleanName = (raw: string) => raw.replace(/[\\/\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 100);

/** The type a chosen file is treated as: by its ending first (browsers often leave the type blank), else what it said. */
export function typeOf(name: string, declared: string): string | null {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  const mime = BY_EXTENSION[ext] ?? declared.toLowerCase().split(';')[0].trim();
  return ALLOWED.has(mime) ? mime : null;
}

const upload = (db: D1Database, u: { schoolId: number; userId: number; via: 'app' | 'bot'; kind: 'photo' | 'document'; fileId: string; fileUniqueId?: string | null; name?: string | null; mime?: string | null; size?: number | null }) =>
  db.prepare(
    `INSERT INTO attachments (school_id, uploaded_by, via, kind, file_id, file_unique_id, file_name, mime, size, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id, school_id, kind, file_id, file_unique_id, file_name, mime, size`,
  ).bind(u.schoolId, u.userId, u.via, u.kind, u.fileId, u.fileUniqueId ?? null, u.name ? cleanName(u.name) || null : null, u.mime ?? null, u.size ?? null, nowIso());

/** A file chosen in the app: sent on to Telegram, which keeps it, and remembered as an upload nobody has attached yet. */
export async function receiveUpload(
  env: Env, p: Principal, file: { name: string; mime: string; bytes: ArrayBuffer },
): Promise<FileOut> {
  const schoolId = p.teaching[0]?.schoolId ?? p.students[0]?.schoolId;
  if (schoolId == null) throw new UploadRefused('Files can be attached by teachers and students.', 403);
  const name = cleanName(file.name) || 'file';
  if (!file.bytes.byteLength) throw new UploadRefused('That file is empty.');
  if (file.bytes.byteLength > MAX_BYTES) throw new UploadRefused(`That file is over ${MAX_BYTES / 1024 / 1024} MB. Send a smaller one, or a photo of it.`, 413);
  const mime = typeOf(name, file.mime);
  if (!mime) throw new UploadRefused('That kind of file cannot be attached. Use a photo, PDF, Word, Excel, PowerPoint, text or CSV file.', 415);

  await ensureAttachments(env.DB);
  const today = await one<{ n: number }>(
    env.DB, `SELECT COUNT(*) AS n FROM attachments WHERE uploaded_by = ? AND via = 'app' AND created_at > ?`, p.user.id, nowIso(new Date(Date.now() - 86_400_000)));
  if ((today?.n ?? 0) >= UPLOADS_PER_DAY) throw new UploadRefused('That is a lot of files for one day. Try again tomorrow.', 429);

  const caption = `📎 ${name}`;
  let sent;
  try {
    try {
      sent = await uploadFile(env, p.user.chat_id, { bytes: file.bytes, name, mime }, caption, AS_PHOTO.has(mime) && file.bytes.byteLength <= PHOTO_LIMIT);
    } catch (err) {
      // A picture Telegram will not take as a photo (odd shape) goes as a file instead.
      if (!(err instanceof TelegramError) || err.code !== 400 || !AS_PHOTO.has(mime)) throw err;
      sent = await uploadFile(env, p.user.chat_id, { bytes: file.bytes, name, mime }, caption, false);
    }
  } catch (err) {
    const code = err instanceof TelegramError ? err.code : 0;
    if (code === 403) throw new UploadRefused('Open the bot chat in Telegram and press Start, then try again.', 409);
    throw new UploadRefused('Telegram would not take that file just now. Try again in a moment.', 502);
  }
  const row = await upload(env.DB, {
    schoolId, userId: p.user.id, via: 'app', kind: sent.kind, fileId: sent.fileId, fileUniqueId: sent.fileUniqueId, name, mime: sent.mime, size: sent.size ?? file.bytes.byteLength,
  }).first<UploadRow>();
  return shown({ id: row!.id, kind: sent.kind, file_name: name, size: sent.size ?? file.bytes.byteLength });
}

/** A file someone sent in chat. It waits in a tray until the task, reply or feedback it belongs to is written. */
export async function trayFile(db: D1Database, p: Principal, file: IncomingFile): Promise<UploadRow> {
  await ensureAttachments(db);
  const schoolId = p.teaching[0]?.schoolId ?? p.students[0]?.schoolId ?? 0;
  const row = await upload(db, {
    schoolId, userId: p.user.id, via: 'bot', kind: file.kind === 'photo' ? 'photo' : 'document', fileId: file.fileId,
    fileUniqueId: file.fileUniqueId, name: file.fileName, mime: file.kind === 'photo' ? 'image/jpeg' : file.mime,
  }).first<UploadRow>();
  return row!;
}

/** Starting something else (a reply, feedback) leaves whatever was sent before out of it. */
export async function clearTray(db: D1Database, userId: number) {
  await ensureAttachments(db);
  await run(db, `UPDATE attachments SET used_at = ? WHERE uploaded_by = ? AND via = 'bot' AND purpose IS NULL AND used_at IS NULL`, nowIso(), userId);
}

/** Takes the files off a draft that has not gone out (a wrong one was attached). */
export async function removeDraftFiles(db: D1Database, assignmentId: number) {
  await ensureAttachments(db);
  await run(
    db,
    `DELETE FROM attachments WHERE purpose = 'task' AND assignment_id = ? AND EXISTS (SELECT 1 FROM assignments WHERE id = ? AND status = 'draft')`,
    assignmentId, assignmentId,
  );
}

/** What is waiting in this person's tray (files sent in chat, not yet attached). */
export async function trayUploads(db: D1Database, userId: number, now: Date = new Date()): Promise<UploadRow[]> {
  await ensureAttachments(db);
  return many<UploadRow>(
    db,
    `SELECT id, school_id, kind, file_id, file_unique_id, file_name, mime, size FROM attachments
      WHERE uploaded_by = ? AND via = 'bot' AND purpose IS NULL AND used_at IS NULL AND created_at > ? ORDER BY id LIMIT ?`,
    userId, nowIso(new Date(now.getTime() - TRAY_MINUTES * 60_000)), MAX_FILES,
  );
}

export type Target =
  | { purpose: 'task'; assignmentId: number }
  | { purpose: 'feedback' | 'note'; workId: number; ref: string };

/**
 * Attaches uploads to a task, a piece of feedback or a reply. Each is copied, so the same upload can go
 * to both sections, and doing it again for the same target changes nothing (a retried request).
 */
export async function attach(db: D1Database, uploads: UploadRow[], to: Target): Promise<Attached[]> {
  if (!uploads.length) return [];
  await ensureAttachments(db);
  const assignmentId = to.purpose === 'task' ? to.assignmentId : null;
  const workId = to.purpose === 'task' ? null : to.workId;
  const ref = to.purpose === 'task' ? null : to.ref;
  const now = nowIso();
  await db.batch([
    ...uploads.map((u) => db.prepare(
      `INSERT OR IGNORE INTO attachments (school_id, uploaded_by, via, purpose, assignment_id, work_id, ref, upload_id, kind, file_id, file_unique_id, file_name, mime, size, created_at)
       SELECT school_id, uploaded_by, via, ?, ?, ?, ?, id, kind, file_id, file_unique_id, file_name, mime, size, ? FROM attachments WHERE id = ? AND purpose IS NULL`,
    ).bind(to.purpose, assignmentId, workId, ref, now, u.id)),
    db.prepare(`UPDATE attachments SET used_at = ? WHERE id IN (${marks(uploads.length)}) AND used_at IS NULL`).bind(now, ...uploads.map((u) => u.id)),
  ]);
  const copies = await many<{ id: number; kind: string; file_id: string; file_name: string | null; upload_id: number }>(
    db,
    `SELECT id, kind, file_id, file_name, upload_id FROM attachments
      WHERE upload_id IN (${marks(uploads.length)}) AND purpose = ? AND COALESCE(assignment_id, 0) = ? AND COALESCE(work_id, 0) = ? AND COALESCE(ref, '') = ?`,
    ...uploads.map((u) => u.id), to.purpose, assignmentId ?? 0, workId ?? 0, ref ?? '',
  );
  const order = new Map(uploads.map((u, i) => [u.id, i]));
  return copies
    .sort((a, b) => order.get(a.upload_id)! - order.get(b.upload_id)!)
    .map((c) => ({ id: c.id, kind: c.kind === 'photo' ? 'photo' : 'document', fileId: c.file_id, name: c.file_name }));
}

/** The same files on another draft (the other section's copy of a task that goes to Both). */
export async function copyTaskFiles(db: D1Database, fromAssignmentId: number, toAssignmentId: number) {
  await ensureAttachments(db);
  await run(
    db,
    `INSERT OR IGNORE INTO attachments (school_id, uploaded_by, via, purpose, assignment_id, upload_id, kind, file_id, file_unique_id, file_name, mime, size, used_at, created_at)
     SELECT school_id, uploaded_by, via, 'task', ?, COALESCE(upload_id, id), kind, file_id, file_unique_id, file_name, mime, size, used_at, created_at
       FROM attachments WHERE assignment_id = ? AND purpose = 'task'`,
    toAssignmentId, fromAssignmentId,
  );
}

/** Sends files that belong to one student's work (feedback or a reply), right after the message they go with. */
export async function sendWorkFiles(
  db: D1Database, w: { id: number; school_id: number; student_id: number; assignment_id: number }, purpose: 'feedback' | 'note', files: Attached[],
) {
  await enqueueMany(db, files.map((f) => ({
    schoolId: w.school_id, kind: 'file' as const, studentId: w.student_id, workId: w.id, assignmentId: w.assignment_id,
    payload: { purpose, kind: f.kind, fileId: f.fileId, name: f.name }, dedupeKey: `file:${f.id}`,
  })));
}

/**
 * A task's files go to every student who has the task, after the task's own message. Run again, it only
 * adds what is new, so it also serves a file added to a task that is already out.
 */
export async function queueTaskFiles(db: D1Database, where: string, ...params: unknown[]) {
  await ensureAttachments(db);
  await run(
    db,
    `INSERT OR IGNORE INTO outbox (school_id, student_id, work_id, assignment_id, kind, payload, dedupe_key, not_before, created_at)
     SELECT a.school_id, w.student_id, w.id, a.id, 'file',
            json_object('purpose', 'task', 'kind', f.kind, 'fileId', f.file_id, 'name', f.file_name),
            'file:' || f.id || ':' || w.id || ':' || s.user_id, ?, ?
       FROM work w
       JOIN assignments a ON a.id = w.assignment_id
       JOIN students s ON s.id = w.student_id
       JOIN attachments f ON f.assignment_id = a.id AND f.purpose = 'task'
      WHERE a.status = 'published' AND s.user_id IS NOT NULL AND w.status IN (${marks(OPEN_STATUSES.length)}) AND ${where}
      ORDER BY w.id, f.id`,
    ASAP, nowIso(), ...OPEN_STATUSES, ...params,
  );
}

/** The files on tasks, for the screens that list them. */
export async function taskFiles(db: D1Database, assignmentIds: number[]): Promise<Map<number, FileOut[]>> {
  const out = new Map<number, FileOut[]>();
  const ids = [...new Set(assignmentIds)];
  if (!ids.length) return out;
  await ensureAttachments(db);
  const rows = await many<{ id: number; assignment_id: number; kind: string; file_name: string | null; size: number | null }>(
    db, `SELECT id, assignment_id, kind, file_name, size FROM attachments WHERE purpose = 'task' AND assignment_id IN (${marks(ids.length)}) ORDER BY id`, ...ids);
  for (const r of rows) out.set(r.assignment_id, [...(out.get(r.assignment_id) ?? []), shown(r)]);
  return out;
}

/** The files on one student's work: feedback and replies, by the message they went with (`ref`). */
export async function workFiles(db: D1Database, workIds: number[], purpose: 'feedback' | 'note'): Promise<Map<string, FileOut[]>> {
  const out = new Map<string, FileOut[]>();
  const ids = [...new Set(workIds)];
  if (!ids.length) return out;
  await ensureAttachments(db);
  const rows = await many<{ id: number; work_id: number; ref: string; kind: string; file_name: string | null; size: number | null }>(
    db, `SELECT id, work_id, ref, kind, file_name, size FROM attachments WHERE purpose = ? AND work_id IN (${marks(ids.length)}) ORDER BY id`, purpose, ...ids);
  for (const r of rows) out.set(`${r.work_id}|${r.ref}`, [...(out.get(`${r.work_id}|${r.ref}`) ?? []), shown(r)]);
  return out;
}

/** An upload nobody attached is forgotten after two days (Telegram keeps its own copy). */
export async function purgeUploads(db: D1Database, now: Date = new Date()) {
  await ensureAttachments(db);
  await run(db, `DELETE FROM attachments WHERE purpose IS NULL AND created_at < ?`, nowIso(new Date(now.getTime() - 2 * 86_400_000)));
}
