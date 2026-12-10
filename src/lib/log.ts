import { nowIso, run } from './db';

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

/** Logs and keeps an audit row (the Activity feed in the Mini App). */
export async function record(db: D1Database, e: EventInput) {
  log(e.type, {
    schoolId: e.schoolId ?? undefined,
    classId: e.classId ?? undefined,
    assignmentId: e.assignmentId ?? undefined,
    studentId: e.studentId ?? undefined,
    actorUserId: e.actorUserId ?? undefined,
    detail: e.detail ?? undefined,
  });
  await run(
    db,
    `INSERT INTO events (school_id, class_id, assignment_id, student_id, actor_user_id, type, detail, created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    e.schoolId ?? null,
    e.classId ?? null,
    e.assignmentId ?? null,
    e.studentId ?? null,
    e.actorUserId ?? null,
    e.type,
    e.detail ?? null,
    nowIso(),
  );
}
