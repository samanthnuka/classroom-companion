// Assignment lifecycle: draft → published → (changed) → cancelled.
// Nothing reaches a student until a teacher confirms a draft (or submits the app form).

import { many, marks, nowIso, one, run } from '../lib/db';
import { record } from '../lib/log';
import { localDayKey } from '../lib/time';
import { ASAP, enqueueMany } from '../messaging/outbox';
import { teacherNameSql } from './access';
import { queueTaskFiles } from './attachments';
import { OPEN_STATUSES } from './status';
import { restoreExcusedWork } from './work';

export interface Assignment {
  id: number;
  school_id: number;
  class_id: number;
  teacher_id: number;
  subject: string | null;
  title: string;
  instructions: string;
  due_at: string;
  status: 'draft' | 'published' | 'cancelled';
  target_ids: string | null;
  version: number;
  source_key: string;
  published_at: string | null;
}

export const getAssignment = (db: D1Database, id: number) => one<Assignment>(db, 'SELECT * FROM assignments WHERE id = ?', id);

/** Idempotent on sourceKey: a Telegram retry or a double-submitted form returns the same draft. */
export async function createDraft(
  db: D1Database,
  a: {
    schoolId: number; classId: number; teacherId: number; subject: string | null; title: string;
    instructions: string; dueAt: string; targetIds: number[] | null; sourceKey: string;
  },
): Promise<{ assignment: Assignment; created: boolean }> {
  const changes = await run(
    db,
    `INSERT OR IGNORE INTO assignments (school_id, class_id, teacher_id, subject, title, instructions, due_at, target_ids, source_key, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    a.schoolId, a.classId, a.teacherId, a.subject, a.title.slice(0, 120), a.instructions.slice(0, 1500), a.dueAt,
    a.targetIds?.length ? JSON.stringify(a.targetIds) : null, a.sourceKey, nowIso(),
  );
  const assignment = (await one<Assignment>(db, 'SELECT * FROM assignments WHERE source_key = ?', a.sourceKey))!;
  if (changes) {
    await record(db, { type: 'assignment_created', schoolId: a.schoolId, classId: a.classId, assignmentId: assignment.id, actorUserId: a.teacherId, detail: assignment.title });
  }
  return { assignment, created: changes > 0 };
}

export interface PublishResult {
  status: 'published' | 'already' | 'cancelled';
  recipients: number;
  linked: number;
  unlinked: string[];
}

export async function publishAssignment(db: D1Database, assignmentId: number, actorUserId: number): Promise<PublishResult> {
  const now = nowIso();
  // The WHERE clause is what makes a double tap harmless.
  const changed = await run(db, `UPDATE assignments SET status = 'published', published_at = ? WHERE id = ? AND status = 'draft'`, now, assignmentId);
  const a = (await getAssignment(db, assignmentId))!;
  if (!changed) {
    return { status: a.status === 'cancelled' ? 'cancelled' : 'already', recipients: 0, linked: 0, unlinked: [] };
  }

  const targets: number[] = a.target_ids ? JSON.parse(a.target_ids) : [];
  await run(
    db,
    `INSERT OR IGNORE INTO work (assignment_id, student_id, status, updated_at)
     SELECT ?, e.student_id, 'assigned', ? FROM enrolments e
      WHERE e.class_id = ? AND e.active = 1 ${targets.length ? `AND e.student_id IN (${marks(targets.length)})` : ''}`,
    a.id, now, a.class_id, ...targets,
  );
  await queueAssignmentMessages(db, `w.assignment_id = ?`, a.id);

  const rows = await many<{ name: string; user_id: number | null }>(
    db, `SELECT s.name, s.user_id FROM work w JOIN students s ON s.id = w.student_id WHERE w.assignment_id = ? ORDER BY s.name`, a.id,
  );
  await record(db, { type: 'assignment_published', schoolId: a.school_id, classId: a.class_id, assignmentId: a.id, actorUserId, detail: `${a.title} → ${rows.length} students` });
  return {
    status: 'published',
    recipients: rows.length,
    linked: rows.filter((r) => r.user_id != null).length,
    unlinked: rows.filter((r) => r.user_id == null).map((r) => r.name),
  };
}

/** One "new homework" message per linked student per Telegram account (so a re-link gets it again). */
export async function queueAssignmentMessages(db: D1Database, where: string, ...params: unknown[]) {
  const now = nowIso();
  await run(
    db,
    `INSERT OR IGNORE INTO outbox (school_id, student_id, work_id, assignment_id, kind, payload, dedupe_key, not_before, created_at)
     SELECT a.school_id, w.student_id, w.id, a.id, 'assignment', '{}', 'assign:' || w.id || ':' || s.user_id, ?, ?
       FROM work w
       JOIN assignments a ON a.id = w.assignment_id
       JOIN students s ON s.id = w.student_id
      WHERE a.status = 'published' AND s.user_id IS NOT NULL AND w.status IN (${marks(OPEN_STATUSES.length)}) AND ${where}`,
    ASAP, now, ...OPEN_STATUSES, ...params,
  );
  // The task's files go out right behind its message (and only to those who got the message).
  await queueTaskFiles(db, where, ...params);
}

export async function updateAssignment(
  db: D1Database,
  assignmentId: number,
  changes: { dueAt?: string | null; instructions?: string | null; title?: string | null },
  actorUserId: number,
): Promise<{ changed: boolean }> {
  const a = await getAssignment(db, assignmentId);
  if (!a || a.status === 'cancelled') return { changed: false };
  const dueAt = changes.dueAt && changes.dueAt !== a.due_at ? changes.dueAt : null;
  const instructions = changes.instructions != null && changes.instructions.trim() !== a.instructions ? changes.instructions.trim().slice(0, 1500) : null;
  const title = changes.title && changes.title.trim() !== a.title ? changes.title.trim().slice(0, 120) : null;
  if (!dueAt && instructions === null && !title) return { changed: false };

  await run(
    db,
    `UPDATE assignments SET due_at = COALESCE(?, due_at), instructions = COALESCE(?, instructions), title = COALESCE(?, title), version = version + 1 WHERE id = ?`,
    dueAt, instructions, title, a.id,
  );

  if (a.status === 'published') {
    // Only students who already received it need a "change" message. Anyone still
    // waiting (quiet hours, not linked) simply gets the corrected version.
    const targets = await many<{ id: number; student_id: number }>(
      db,
      `SELECT id, student_id FROM work WHERE assignment_id = ? AND delivered_at IS NOT NULL AND status NOT IN ('completed','cancelled','excused')`,
      a.id,
    );
    const payload = { oldDue: dueAt ? a.due_at : null, instructionsChanged: instructions !== null, titleChanged: !!title };
    await enqueueMany(db, targets.map((w) => (
      { schoolId: a.school_id, kind: 'change', dedupeKey: `change:${w.id}:${a.version + 1}`, studentId: w.student_id, workId: w.id, assignmentId: a.id, payload }
    )));
  }
  const what = [dueAt && 'due date', instructions !== null && 'instructions', title && 'title'].filter(Boolean).join(', ');
  await record(db, { type: 'assignment_updated', schoolId: a.school_id, classId: a.class_id, assignmentId: a.id, actorUserId, detail: what });
  return { changed: true };
}

export async function cancelAssignment(db: D1Database, assignmentId: number, actorUserId: number): Promise<{ changed: boolean }> {
  const a = await getAssignment(db, assignmentId);
  if (!a) return { changed: false };
  const changed = await run(db, `UPDATE assignments SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status <> 'cancelled'`, nowIso(), a.id);
  if (!changed) return { changed: false };

  const told = await many<{ id: number; student_id: number }>(
    db, `SELECT id, student_id FROM work WHERE assignment_id = ? AND delivered_at IS NOT NULL AND status <> 'completed'`, a.id,
  );
  await run(db, `UPDATE work SET status = 'cancelled', updated_at = ? WHERE assignment_id = ? AND status <> 'completed'`, nowIso(), a.id);
  await run(db, `UPDATE outbox SET status = 'skipped', last_error = 'assignment cancelled' WHERE assignment_id = ? AND status = 'pending'`, a.id);
  await enqueueMany(db, told.map((w) => (
    { schoolId: a.school_id, kind: 'cancel', dedupeKey: `cancel:${w.id}`, studentId: w.student_id, workId: w.id, assignmentId: a.id }
  )));
  await record(db, { type: 'assignment_cancelled', schoolId: a.school_id, classId: a.class_id, assignmentId: a.id, actorUserId, detail: a.title });
  return { changed: true };
}

/**
 * Called when a student links their Telegram, joins a class, or moves class:
 * give them the class's not-yet-due work and (re)send anything still open.
 */
export async function backfillStudent(db: D1Database, studentId: number) {
  const now = nowIso();
  await restoreExcusedWork(db, studentId);
  await run(
    db,
    `INSERT OR IGNORE INTO work (assignment_id, student_id, status, updated_at)
     SELECT a.id, e.student_id, 'assigned', ? FROM enrolments e
       JOIN assignments a ON a.class_id = e.class_id AND a.status = 'published' AND a.due_at > ? AND a.target_ids IS NULL
      WHERE e.student_id = ? AND e.active = 1`,
    now, now, studentId,
  );
  // Work that fell due before they joined this section (they moved in) is not announced task by task: they get it on their list.
  await queueAssignmentMessages(
    db,
    `w.student_id = ? AND NOT EXISTS (SELECT 1 FROM enrolments en WHERE en.student_id = w.student_id AND en.class_id = a.class_id AND en.active = 1 AND a.due_at <= en.started_at)`,
    studentId,
  );
}

/** Other published work for this class due the same school day (the "two teachers, same night" problem). */
export async function sameDayWorkload(db: D1Database, classId: number, dueAt: string, tz: string, excludeId = 0) {
  const from = new Date(new Date(dueAt).getTime() - 36 * 3600_000).toISOString();
  const to = new Date(new Date(dueAt).getTime() + 36 * 3600_000).toISOString();
  const rows = await many<{ title: string; subject: string | null; due_at: string; teacher: string | null }>(
    db,
    `SELECT a.title, a.subject, a.due_at,
            ${teacherNameSql()} AS teacher
       FROM assignments a
      WHERE a.class_id = ? AND a.status = 'published' AND a.id <> ? AND a.due_at BETWEEN ? AND ?`,
    classId, excludeId, from, to,
  );
  const day = localDayKey(dueAt, tz);
  return rows.filter((r) => localDayKey(r.due_at, tz) === day);
}
