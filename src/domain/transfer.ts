// A student moves to another section: what carries forward, and who is told.
//
// Their own work stays theirs, in the old section and on their list: what they handed in is not
// undone, and what they still owed there is closed (see `excuseOpenWork`). In the new section they get
// every earlier task the class already had (those that fell due in the last `catchUpDays`), so they can
// catch up, EXCEPT tasks that are the same as, or too like to tell from, work they have already done
// (see `similar.ts`): those are left out, and the teachers are told which and why. Every teacher of both
// sections is told; the new section's teachers also get the student near the top of their Talk to list
// until they have caught up (see `addMovedIn` in triage.ts).
//
// Rules only. The model is not involved: who is told, and what is given, is decided here.

import { getSetting, many, marks, nowIso } from '../lib/db';
import { ensureTopics } from '../schema';
import { eventStatement } from '../lib/log';
import { formatWhen } from '../lib/time';
import { enqueueStatement } from '../messaging/outbox';
import { POLICY } from '../policy';
import type { Principal, TaughtStudent } from './access';
import { queueAssignmentMessages } from './assignments';
import { findDone, type Piece } from './similar';
import { STATUS_LABEL, type WorkStatus } from './status';
import { restoreExcusedWork } from './work';

/** What a student has handed in or finished, in any section. */
export interface Done extends Piece { class_id: number }

export const moveKey = (studentId: number) => `moved:${studentId}`;

/** Already past due when the student joined this section, so theirs to catch up on rather than late. */
export const isCatchUp = (dueAt: string, enrolledAt: string | null | undefined) => !!enrolledAt && dueAt <= enrolledAt;

/** Kept so teachers can see, after the fact, what was given and what was left out. */
export interface MoveRecord {
  schoolId: number;
  /** They came back (from inactive or a transfer certificate) rather than moved in from another section. */
  back?: boolean;
  from: string;
  to: string;
  at: string;
  enrolmentId: number;
  caughtUp: { title: string; subject: string | null; dueAt: string }[];
  skipped: { title: string; subject: string | null; because: string }[];
}

/** Read this BEFORE the move: it is what they have done, in whichever section. */
export async function doneBefore(db: D1Database, studentId: number): Promise<Done[]> {
  await ensureTopics(db);
  return many<Done>(
    db,
    `SELECT a.subject, a.title, a.class_id, t.topic FROM work w JOIN assignments a ON a.id = w.assignment_id
       LEFT JOIN assignment_topics t ON t.assignment_id = a.id
      WHERE w.student_id = ? AND w.status IN ('completed','submitted') ORDER BY w.updated_at DESC LIMIT 300`,
    studentId,
  );
}

export interface Moved {
  /** Back from inactive or a transfer certificate, not moved from another section: only the section they come back to is told. */
  returned?: boolean;
  studentId: number;
  name: string;
  schoolId: number;
  fromId: number;
  fromName: string;
  toId: number;
  toName: string;
  enrolmentId: number;
  actorUserId: number;
  done: Done[];
}

interface TaskRow { id: number; title: string; subject: string | null; due_at: string; topic: string | null }

export interface CarryResult { added: number; late: number; skipped: number }

/** Called by `moveStudent` once the student is enrolled in the new section and the old section's open work is closed. */
export async function carryForward(db: D1Database, m: Moved): Promise<CarryResult> {
  await ensureTopics(db);
  const at = nowIso();
  // Back in a section they were in before: what was closed there while they were away is theirs again.
  await restoreExcusedWork(db, m.studentId);

  const since = new Date(Date.now() - POLICY.catchUpDays * 86_400_000).toISOString();
  const tasks = await many<TaskRow>(
    db,
    `SELECT a.id, a.title, a.subject, a.due_at, t.topic FROM assignments a LEFT JOIN assignment_topics t ON t.assignment_id = a.id
      WHERE a.class_id = ? AND a.status = 'published' AND a.target_ids IS NULL AND a.due_at > ?
        AND NOT EXISTS (SELECT 1 FROM work w WHERE w.assignment_id = a.id AND w.student_id = ?)
      ORDER BY a.due_at DESC LIMIT ?`,
    // Twice the cap, because some of what is looked at is left out as already done and the cap is on what is given.
    m.toId, since, m.studentId, POLICY.catchUpMax * 2,
  );

  const given: TaskRow[] = [];
  const skipped: MoveRecord['skipped'] = [];
  for (const t of tasks) {
    if (given.length >= POLICY.catchUpMax) break;
    const hit = findDone(m.done, t);
    if (hit) skipped.push({ title: t.title, subject: t.subject, because: hit.piece.title });
    else given.push(t);
  }
  const late = given.filter((t) => t.due_at <= at);

  if (given.length) {
    await db.prepare(`INSERT OR IGNORE INTO work (assignment_id, student_id, status, updated_at) SELECT id, ?, 'assigned', ? FROM assignments WHERE id IN (${marks(given.length)})`)
      .bind(m.studentId, at, ...given.map((t) => t.id)).run();
  }
  // What is still to come gets its usual message each. What already fell due gets one message between them, below.
  await queueAssignmentMessages(db, 'w.student_id = ? AND a.due_at > ?', m.studentId, at);

  const staff = await many<{ user_id: number; display_name: string; class_id: number; subject: string | null }>(
    db, `SELECT user_id, display_name, class_id, subject FROM staff WHERE role = 'teacher' AND class_id IN (?, ?)`, m.returned ? m.toId : m.fromId, m.toId);
  const teachers = new Map<string, { userId: number; name: string; toSubjects: string[]; fromSubjects: string[] }>();
  for (const s of staff) {
    const t = teachers.get(`${s.user_id}|${s.display_name}`) ?? { userId: s.user_id, name: s.display_name, toSubjects: [], fromSubjects: [] };
    (s.class_id === m.toId ? t.toSubjects : t.fromSubjects).push(s.subject ?? '');
    teachers.set(`${s.user_id}|${s.display_name}`, t);
  }
  // A teacher with no subject takes everything; otherwise what is theirs is their subject's.
  const theirs = (subjects: string[], x: { subject: string | null }) =>
    !subjects.length || subjects.includes('') || !x.subject || subjects.some((s) => s.toLowerCase() === x.subject!.toLowerCase());

  const record: MoveRecord = {
    schoolId: m.schoolId, ...(m.returned ? { back: true } : {}), from: m.fromName, to: m.toName, at, enrolmentId: m.enrolmentId,
    caughtUp: given.map((t) => ({ title: t.title, subject: t.subject, dueAt: t.due_at })), skipped,
  };
  await db.batch([
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(moveKey(m.studentId), JSON.stringify(record)),
    // The student: one message for what has already fallen due.
    ...(late.length || skipped.length ? [enqueueStatement(db, {
      schoolId: m.schoolId, kind: 'catch_up', studentId: m.studentId, dedupeKey: `catchup:${m.enrolmentId}`,
      payload: {
        from: m.fromName, to: m.toName, back: !!m.returned, late: late.length, soon: given.length - late.length, skipped: skipped.length,
        items: late.slice(0, 5).map((t) => ({ subject: t.subject, title: t.title, dueAt: t.due_at })),
      },
    })] : []),
    // Every teacher of either section, once each (a teacher of both gets one message).
    ...[...teachers.values()].map((t) => {
      const here = t.toSubjects.length > 0;
      const subjects = here ? t.toSubjects : t.fromSubjects;
      return enqueueStatement(db, {
        schoolId: m.schoolId, kind: 'student_moved', studentId: m.studentId, userId: t.userId, dedupeKey: `moved:${m.enrolmentId}:${t.userId}:${t.name}`,
        payload: {
          student: m.name, from: m.fromName, to: m.toName, teacher: t.name, subjects: subjects.filter(Boolean),
          back: !!m.returned, joins: here, leaves: t.fromSubjects.length > 0,
          added: here ? given.filter((x) => theirs(t.toSubjects, x)).length : 0,
          late: here ? late.filter((x) => theirs(t.toSubjects, x)).length : 0,
          skipped: here ? skipped.filter((x) => theirs(t.toSubjects, x)).length : 0,
          finished: m.done.filter((d) => (here ? d.class_id !== m.toId : d.class_id === m.fromId) && theirs(subjects, d)).length,
        },
      });
    }),
    eventStatement(db, {
      type: 'student_moved', schoolId: m.schoolId, classId: m.toId, studentId: m.studentId, actorUserId: m.actorUserId,
      detail: `${m.name}: ${m.returned ? `back in ${m.toName}` : `${m.fromName} → ${m.toName}`} · ${given.length} given, ${skipped.length} left out as already done`,
    }),
  ]);
  return { added: given.length, late: late.length, skipped: skipped.length };
}

export interface History {
  name: string;
  className: string;
  /** They came back (from inactive or a transfer certificate) rather than moved in. */
  back: boolean;
  /** The section they came from and when, if they moved in. */
  from: string | null;
  movedAt: string | null;
  /** Their earlier work in other sections, in this teacher's subject. Titles and status only: nothing they wrote. */
  earlier: { title: string; subject: string | null; className: string; due: string; status: string }[];
  /** What was put on their list to catch up on, and what was left out as already done. */
  given: { title: string; subject: string | null; due: string }[];
  skipped: { title: string; subject: string | null; because: string }[];
}

/**
 * What a student did in their earlier sections, for the teacher who has them now. Only the subjects this
 * teacher gives here, and only titles and status: a teacher is told what they need to place the student,
 * not shown what they wrote for someone else.
 */
export async function studentHistory(db: D1Database, p: Principal, s: TaughtStudent): Promise<History> {
  const subjects = p.teaching.filter((t) => t.classId === s.class_id).map((t) => t.subject?.toLowerCase() ?? null);
  const mine = (subject: string | null) => subjects.includes(null) || !subject || subjects.includes(subject.toLowerCase());
  const tz = p.teaching.find((t) => t.classId === s.class_id)?.timezone ?? 'UTC';

  const earlier = await many<{ title: string; subject: string | null; class_name: string; due_at: string; status: WorkStatus }>(
    db,
    `SELECT a.title, a.subject, c.name AS class_name, a.due_at, w.status FROM work w
       JOIN assignments a ON a.id = w.assignment_id JOIN classes c ON c.id = a.class_id
      WHERE w.student_id = ? AND a.class_id <> ? AND a.status = 'published' ORDER BY a.due_at DESC LIMIT 100`,
    s.id, s.class_id,
  );
  let rec: MoveRecord | null = null;
  try { rec = JSON.parse((await getSetting(db, moveKey(s.id))) ?? 'null'); } catch { rec = null; }
  // The record is about the latest move; it is only this section's if they are still in the section it names.
  const current = rec && rec.to === s.class_name ? rec : null;

  return {
    name: s.name, className: s.class_name, back: !!current?.back, from: current?.from ?? null, movedAt: current ? formatWhen(current.at, tz) : null,
    earlier: earlier.filter((e) => mine(e.subject)).slice(0, 40)
      .map((e) => ({ title: e.title, subject: e.subject, className: e.class_name, due: formatWhen(e.due_at, tz), status: STATUS_LABEL[e.status] ?? e.status })),
    given: (current?.caughtUp ?? []).filter((g) => mine(g.subject)).map((g) => ({ title: g.title, subject: g.subject, due: formatWhen(g.dueAt, tz) })),
    skipped: (current?.skipped ?? []).filter((x) => mine(x.subject)),
  };
}

/** A student is given a transfer certificate or made inactive: the teachers of the section they were in are told, once each. */
export async function noticeLeft(
  db: D1Database,
  f: { studentId: number; name: string; schoolId: number; classId: number; className: string; enrolmentId: number; why: 'transferred' | 'inactive' },
) {
  const staff = await many<{ user_id: number; display_name: string; subject: string | null }>(
    db, `SELECT user_id, display_name, subject FROM staff WHERE role = 'teacher' AND class_id = ?`, f.classId);
  const teachers = new Map<string, { userId: number; name: string; subjects: string[] }>();
  for (const s of staff) {
    const t = teachers.get(`${s.user_id}|${s.display_name}`) ?? { userId: s.user_id, name: s.display_name, subjects: [] };
    if (s.subject) t.subjects.push(s.subject);
    teachers.set(`${s.user_id}|${s.display_name}`, t);
  }
  if (!teachers.size) return;
  await db.batch([...teachers.values()].map((t) => enqueueStatement(db, {
    schoolId: f.schoolId, kind: 'student_moved', studentId: f.studentId, userId: t.userId, dedupeKey: `left:${f.enrolmentId}:${t.userId}:${t.name}`,
    payload: { student: f.name, from: f.className, to: null, why: f.why, teacher: t.name, subjects: t.subjects, joins: false, leaves: true },
  })));
}
