import { nowIso } from './db';

/** One JSON line per thing that happened; visible in Cloudflare → Workers Logs and `wrangler tail`. */
export function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, at: nowIso(), ...fields }));
}

export interface EventInput {
  type: string;
  schoolId?: number | null;
  classId?: number | null;
  assignmentId?: number | null;
  studentId?: number | null;
  actorUserId?: number | null;
  detail?: string | null;
}

// An event's detail can be a person's name or words from their message. The database keeps it
// for the app's Activity tab; the server log prints it only for the types listed here.
const DETAIL_IS_SAFE_TO_PRINT = new Set([
  'assignment_created', 'assignment_published', 'assignment_updated', 'assignment_cancelled', 'class_created',
  'students_added', 'settings_changed', 'submission_received', 'feedback_sent', 'feedback_delivered',
  'reminder_sent', 'model_failure', 'send_failed', 'access_denied', 'triage_viewed', 'error',
]);

/** Logs and keeps an audit row (the Activity feed in the Mini App). */
export async function record(db: D1Database, e: EventInput) {
  await eventStatement(db, e).run();
}

/** The same, as a statement to include in a db.batch(). */
export function eventStatement(db: D1Database, e: EventInput): D1PreparedStatement {
  log(e.type, {
    schoolId: e.schoolId ?? undefined,
    classId: e.classId ?? undefined,
    assignmentId: e.assignmentId ?? undefined,
    studentId: e.studentId ?? undefined,
    actorUserId: e.actorUserId ?? undefined,
    detail: DETAIL_IS_SAFE_TO_PRINT.has(e.type) ? (e.detail ?? undefined) : undefined,
  });
  return db
    .prepare(
      `INSERT INTO events (school_id, class_id, assignment_id, student_id, actor_user_id, type, detail, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .bind(
      e.schoolId ?? null, e.classId ?? null, e.assignmentId ?? null, e.studentId ?? null, e.actorUserId ?? null,
      e.type, e.detail ?? null, nowIso(),
    );
}

/**
 * A line that means "looked at": kept once for the same person and student within `minutes`, so reopening a
 * screen (or narrowing it to one subject) is not news. Anything past that is a new line.
 */
export async function recordOnce(db: D1Database, e: EventInput, minutes: number) {
  const now = new Date();
  log(e.type, { schoolId: e.schoolId ?? undefined, studentId: e.studentId ?? undefined, actorUserId: e.actorUserId ?? undefined });
  await db
    .prepare(
      `INSERT INTO events (school_id, class_id, assignment_id, student_id, actor_user_id, type, detail, created_at)
       SELECT ?,?,?,?,?,?,?,?
        WHERE NOT EXISTS (SELECT 1 FROM events WHERE type = ? AND student_id IS ? AND actor_user_id IS ? AND created_at > ?)`,
    )
    .bind(
      e.schoolId ?? null, e.classId ?? null, e.assignmentId ?? null, e.studentId ?? null, e.actorUserId ?? null, e.type, e.detail ?? null, nowIso(now),
      e.type, e.studentId ?? null, e.actorUserId ?? null, nowIso(new Date(now.getTime() - minutes * 60_000)),
    )
    .run();
}
