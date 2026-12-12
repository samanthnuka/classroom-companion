// What happens to one student's copy of a task: replies, blockers, submissions, feedback.
// Every status change goes through `transition`, which is a compare-and-set, so
// repeated taps and Telegram retries cannot apply twice.

import { many, marks, nowIso, one, run } from '../lib/db';
import { eventStatement, record } from '../lib/log';
import { fingerprint } from '../lib/text';
import { enqueue, type NewMessage } from '../messaging/outbox';
import { TRANSITIONS, type Action, type WorkStatus } from './status';

export interface WorkRow {
  id: number;
  assignment_id: number;
  student_id: number;
  status: WorkStatus;
  flag: string | null;
  note: string | null;
  school_id: number;
  class_id: number;
  teacher_id: number;
  title: string;
}

export const getWork = (db: D1Database, workId: number) =>
  one<WorkRow>(
    db,
    `SELECT w.id, w.assignment_id, w.student_id, w.status, w.flag, w.note, a.school_id, a.class_id, a.teacher_id, a.title
       FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE w.id = ?`,
    workId,
  );

/** Returns false when the action is not allowed from the current status. */
export async function transition(db: D1Database, workId: number, action: Action, actorUserId?: number): Promise<boolean> {
  const t = TRANSITIONS[action];
  const now = nowIso();
  const extra =
    action === 'block' ? ', blocked_at = ?' :
    action === 'submit' ? ', submitted_at = ?, flag = NULL' :
    action === 'complete' || action === 'request_revision' ? ', reviewed_at = ?, flag = NULL' :
    '';
  const params: unknown[] = [t.to, now];
  if (extra) params.push(now);
  const changed = await run(
    db,
    `UPDATE work SET status = ?, updated_at = ?${extra} WHERE id = ? AND status IN (${marks(t.from.length)})`,
    ...params, workId, ...t.from,
  );
  if (changed) {
    const w = await getWork(db, workId);
    await record(db, { type: `work_${t.to}`, schoolId: w?.school_id, classId: w?.class_id, assignmentId: w?.assignment_id, studentId: w?.student_id, actorUserId });
  }
  return changed > 0;
}

/**
 * A student who leaves a class, is made inactive or is transferred no longer owes what is still
 * open (`excuse` in the state model): one bulk, compare-and-set change, so it is the same for a
 * class of 3 and of 60.
 * Messages about that work still waiting to go out are dropped. `classId` limits it to one class.
 */
export async function excuseOpenWork(db: D1Database, studentId: number, classId?: number): Promise<number> {
  const t = TRANSITIONS.excuse;
  const scope = classId == null ? '' : 'AND a.class_id = ?';
  const open = await many<{ id: number; assignment_id: number; school_id: number; class_id: number }>(
    db,
    `SELECT w.id, a.id AS assignment_id, a.school_id, a.class_id FROM work w JOIN assignments a ON a.id = w.assignment_id
      WHERE w.student_id = ? ${scope} AND w.status IN (${marks(t.from.length)})`,
    studentId, ...(classId == null ? [] : [classId]), ...t.from,
  );
  if (!open.length) return 0;
  const now = nowIso();
  await db.batch([
    db.prepare(`UPDATE work SET status = ?, flag = NULL, updated_at = ? WHERE id IN (${marks(open.length)}) AND status IN (${marks(t.from.length)})`)
      .bind(t.to, now, ...open.map((w) => w.id), ...t.from),
    db.prepare(`UPDATE outbox SET status = 'skipped', last_error = 'work excused' WHERE work_id IN (${marks(open.length)}) AND status = 'pending'`)
      .bind(...open.map((w) => w.id)),
    ...open.map((w) => eventStatement(db, { type: `work_${t.to}`, schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId, detail: null })),
  ]);
  return open.length;
}

/**
 * Back in a class (made active again, or moved back): work that was excused while they were away and
 * is still open there is theirs again, and the new-task message that was dropped for it goes out
 * after all. Work that fell due meanwhile stays excused.
 */
export async function restoreExcusedWork(db: D1Database, studentId: number): Promise<number> {
  const t = TRANSITIONS.restore;
  const now = nowIso();
  const back = await many<{ id: number; assignment_id: number; school_id: number; class_id: number }>(
    db,
    `SELECT w.id, a.id AS assignment_id, a.school_id, a.class_id FROM work w
       JOIN assignments a ON a.id = w.assignment_id
       JOIN enrolments e ON e.class_id = a.class_id AND e.active = 1 AND e.student_id = w.student_id
      WHERE w.student_id = ? AND w.status IN (${marks(t.from.length)}) AND a.status = 'published' AND a.due_at > ?`,
    studentId, ...t.from, now,
  );
  if (!back.length) return 0;
  const ids = back.map((w) => w.id);
  await db.batch([
    db.prepare(`UPDATE work SET status = ?, updated_at = ? WHERE id IN (${marks(ids.length)}) AND status IN (${marks(t.from.length)})`)
      .bind(t.to, now, ...ids, ...t.from),
    // Only the new-task message comes back. A stale alert or reminder about it would be wrong.
    db.prepare(`UPDATE outbox SET status = 'pending', last_error = NULL, attempts = 0 WHERE work_id IN (${marks(ids.length)}) AND kind = 'assignment' AND status = 'skipped' AND last_error = 'work excused'`)
      .bind(...ids),
    ...back.map((w) => eventStatement(db, { type: 'work_restored', schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId, detail: null })),
  ]);
  return back.length;
}

/** Any interaction from the student is our only honest evidence that they saw it. */
export async function markSeen(db: D1Database, workIds: number[]) {
  if (!workIds.length) return;
  const now = nowIso();
  await run(db, `UPDATE work SET seen_at = COALESCE(seen_at, ?), delivered_at = COALESCE(delivered_at, ?) WHERE id IN (${marks(workIds.length)})`, now, now, ...workIds);
}

const hourBucket = () => new Date().toISOString().slice(0, 13);

export type AlertReason = 'blocked' | 'still_blocked' | 'question' | 'submission' | 'cant_upload';

export function teacherAlert(
  w: Pick<WorkRow, 'id' | 'school_id' | 'teacher_id' | 'student_id' | 'assignment_id'>,
  reason: AlertReason,
  note: string | null,
  dedupeSuffix = hourBucket(),
): NewMessage {
  // A double tap is one alert. What a stuck or asking student says next must still get through,
  // because they are told the teacher has it.
  const said = note && (reason === 'blocked' || reason === 'question') ? `:${fingerprint(note)}` : '';
  return {
    schoolId: w.school_id, kind: 'teacher_alert', userId: w.teacher_id, studentId: w.student_id,
    workId: w.id, assignmentId: w.assignment_id, payload: { reason, note }, dedupeKey: `alert:${reason}:${w.id}:${dedupeSuffix}${said}`,
  };
}

export const alertTeacher = (db: D1Database, w: WorkRow, reason: AlertReason, note: string | null, dedupeSuffix?: string) =>
  enqueue(db, teacherAlert(w, reason, note, dedupeSuffix));

export async function acknowledge(db: D1Database, workId: number, actorUserId: number) {
  await markSeen(db, [workId]);
  await run(db, `UPDATE work SET flag = NULL WHERE id = ? AND flag = 'not_received'`, workId);
  return transition(db, workId, 'acknowledge', actorUserId);
}

export async function reportProgress(db: D1Database, workId: number, actorUserId: number, note: string | null = null) {
  await markSeen(db, [workId]);
  const ok = await transition(db, workId, 'progress', actorUserId);
  if (ok) await run(db, `UPDATE work SET flag = NULL, note = COALESCE(?, note) WHERE id = ?`, note, workId);
  return ok;
}

export async function reportBlocked(db: D1Database, workId: number, actorUserId: number, note: string | null) {
  await markSeen(db, [workId]);
  // Already stuck, and the teacher has not answered yet: what comes now is more detail, not a second "stuck".
  // It is not another "Stuck" line in the history or another count, and it does not restart the clock that the
  // check-in and the escalation run on. The teacher still hears anything new that was said.
  const now = await one<{ status: string; blocked_at: string | null; note: string | null }>(db, `SELECT status, blocked_at, note FROM work WHERE id = ?`, workId);
  if (now?.status === 'blocked' && now.blocked_at) {
    if (!note || note === now.note) return true;
    await run(db, `UPDATE work SET note = ?, flag = NULL, updated_at = ? WHERE id = ?`, note, nowIso(), workId);
    const w = (await getWork(db, workId))!;
    await record(db, { type: 'stuck_detail', schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId: w.student_id, actorUserId });
    await alertTeacher(db, w, 'blocked', note);
    return true;
  }
  const ok = await transition(db, workId, 'block', actorUserId);
  if (!ok) return false;
  await run(db, `UPDATE work SET note = COALESCE(?, note), flag = NULL WHERE id = ?`, note, workId);
  const w = (await getWork(db, workId))!;
  await alertTeacher(db, w, 'blocked', note ?? w.note);
  return true;
}

/** A flag sits beside the status: a question or an upload problem does not change where the work is. */
export async function raiseFlag(db: D1Database, workId: number, flag: 'question' | 'cant_upload' | 'not_received', note: string | null, actorUserId: number) {
  await markSeen(db, [workId]);
  // "Done but cannot send it" means they are not stuck any more.
  if (flag === 'cant_upload' && (await getWork(db, workId))?.status === 'blocked') await transition(db, workId, 'progress', actorUserId);
  await run(db, `UPDATE work SET flag = ?, flag_at = ?, note = ?, updated_at = ? WHERE id = ?`, flag, nowIso(), note, nowIso(), workId);
  const w = (await getWork(db, workId))!;
  await record(db, { type: `flag_${flag}`, schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId: w.student_id, actorUserId, detail: note });
  if (flag !== 'not_received') await alertTeacher(db, w, flag, note);
}

export interface NewSubmission {
  workId: number;
  kind: 'text' | 'photo' | 'document' | 'voice';
  text?: string | null;
  fileId?: string | null;
  fileUniqueId?: string | null;
  fileName?: string | null;
  mime?: string | null;
  sourceKey: string;
  actorUserId: number;
}

export type SubmitResult = 'received' | 'added' | 'duplicate' | 'closed';

export async function addSubmission(db: D1Database, s: NewSubmission): Promise<SubmitResult> {
  const w = await getWork(db, s.workId);
  if (!w || ['completed', 'cancelled', 'excused'].includes(w.status)) return 'closed';

  // Same Telegram message (retry), same file, or the same text again → not a new submission.
  if (s.kind === 'text') {
    const same = await one(db, `SELECT id FROM submissions WHERE work_id = ? AND kind = 'text' AND text = ?`, s.workId, s.text ?? '');
    if (same && w.status === 'submitted') return 'duplicate';
  }
  const inserted = await run(
    db,
    `INSERT OR IGNORE INTO submissions (work_id, kind, text, file_id, file_unique_id, file_name, mime, source_key, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    s.workId, s.kind, s.text?.slice(0, 4000) ?? null, s.fileId ?? null, s.fileUniqueId ?? null, s.fileName ?? null,
    s.mime ?? null, s.sourceKey, nowIso(),
  );
  const alreadyWaiting = w.status === 'submitted';
  if (!inserted && alreadyWaiting) return 'duplicate';

  await markSeen(db, [s.workId]);
  await transition(db, s.workId, 'submit', s.actorUserId);
  await record(db, { type: 'submission_received', schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId: w.student_id, actorUserId: s.actorUserId, detail: s.kind });

  // One ping per assignment until the teacher reviews, not one per student.
  if (!alreadyWaiting) {
    const others = await one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM work WHERE assignment_id = ? AND status = 'submitted' AND id <> ?`, w.assignment_id, w.id);
    if (!others?.n) await alertTeacher(db, w, 'submission', s.text?.slice(0, 160) ?? null, nowIso());
  }
  return alreadyWaiting ? 'added' : 'received';
}

type NewFile = Omit<NewSubmission, 'actorUserId'>;

const fileStatement = (db: D1Database, s: NewFile) =>
  db.prepare(
    `INSERT OR IGNORE INTO submissions (work_id, kind, text, file_id, file_unique_id, file_name, mime, source_key, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(
    s.workId, s.kind, s.text?.slice(0, 4000) ?? null, s.fileId ?? null, s.fileUniqueId ?? null, s.fileName ?? null,
    s.mime ?? null, s.sourceKey, nowIso(),
  );

/** A photo of where they are stuck: kept for the teacher to see, but it is not finished work. */
export async function attachFile(db: D1Database, s: NewFile) {
  await fileStatement(db, s).run();
}

/** Further pages of what was just handed in: one round trip however many there are. */
export async function addPages(db: D1Database, pages: NewFile[]) {
  if (pages.length) await db.batch(pages.map((p) => fileStatement(db, p)));
}

export async function giveFeedback(
  db: D1Database,
  f: { workId: number; teacherId: number; text: string; decision: 'completed' | 'needs_revision'; sourceKey: string; files?: number },
): Promise<'sent' | 'duplicate' | 'not_allowed'> {
  const existing = await one(db, 'SELECT id FROM feedback WHERE source_key = ?', f.sourceKey);
  if (existing) return 'duplicate';
  const moved = await transition(db, f.workId, f.decision === 'completed' ? 'complete' : 'request_revision', f.teacherId);
  const w = await getWork(db, f.workId);
  // Re-reviewing an already completed piece with "complete" is allowed (a second comment).
  if (!w || (!moved && !(w.status === 'completed' && f.decision === 'completed'))) return 'not_allowed';
  const inserted = await run(
    db,
    `INSERT OR IGNORE INTO feedback (work_id, teacher_id, text, decision, source_key, created_at) VALUES (?,?,?,?,?,?)`,
    f.workId, f.teacherId, f.text.slice(0, 1500), f.decision, f.sourceKey, nowIso(),
  );
  if (!inserted) return 'duplicate';
  await enqueue(db, {
    schoolId: w.school_id, kind: 'feedback', studentId: w.student_id, workId: w.id, assignmentId: w.assignment_id,
    payload: { text: f.text.slice(0, 1500), decision: f.decision, files: f.files ?? 0 }, dedupeKey: `feedback:${f.sourceKey}`,
  });
  await record(db, { type: 'feedback_sent', schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId: w.student_id, actorUserId: f.teacherId, detail: f.decision });
  return 'sent';
}

/** "Bring your notebook": the teacher saw it on paper. */
export async function receivedInClass(db: D1Database, workId: number, teacherId: number): Promise<boolean> {
  const ok = await transition(db, workId, 'complete', teacherId);
  if (ok) {
    await run(
      db,
      `INSERT OR IGNORE INTO submissions (work_id, kind, text, source_key, created_at) VALUES (?, 'in_class', 'Received in class', ?, ?)`,
      workId, `inclass:${workId}`, nowIso(),
    );
  }
  return ok;
}

export async function sendTeacherNote(db: D1Database, w: WorkRow, text: string, teacherId: number, sourceKey: string, files = 0) {
  // Answering clears the flag. They did reply, so they must not go back to counting as silent.
  if (w.flag === 'question' || w.flag === 'cant_upload') await transition(db, w.id, 'acknowledge', teacherId);
  // An empty blocked_at means "stuck, and the teacher has answered": no check-in or escalation follows.
  await run(db, `UPDATE work SET flag = NULL, blocked_at = NULL, updated_at = ? WHERE id = ?`, nowIso(), w.id);
  // If they say they are still stuck, the teacher must hear it, even within the same hour.
  await run(
    db,
    `UPDATE outbox SET dedupe_key = dedupe_key || ':answered:' || id
      WHERE work_id = ? AND kind = 'teacher_alert' AND dedupe_key LIKE 'alert:blocked:%' AND dedupe_key NOT LIKE '%:answered:%'`,
    w.id,
  );
  await enqueue(db, {
    schoolId: w.school_id, kind: 'teacher_note', studentId: w.student_id, workId: w.id, assignmentId: w.assignment_id,
    payload: { text: text.slice(0, 1500), files }, dedupeKey: `note:${sourceKey}`,
  });
  await record(db, { type: 'teacher_replied', schoolId: w.school_id, classId: w.class_id, assignmentId: w.assignment_id, studentId: w.student_id, actorUserId: teacherId });
}
