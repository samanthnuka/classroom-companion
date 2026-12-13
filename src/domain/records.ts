// What a teacher, or the coordinator, can read about one student, and the lists of students that lead to it.
//
// Nothing here decides who may look: the route has already checked that (access.ts) and hands in a
// `Scope`, the condition on `assignments a` that says which tasks are in view. A teacher's are the tasks they
// manage (`managedFilter`); the coordinator's, every task of the school. Every list is one query however many
// students there are (the free plan allows 50 queries a request), and nothing is stored for it: it is all read
// from the work, submissions, feedback and events the app already keeps.

import { getSetting, many, marks, nowIso, one } from '../lib/db';
import { formatWhen } from '../lib/time';
import { teacherNameSql } from './access';
import { workFiles, type FileOut } from './attachments';
import { OPEN_STATUSES, isOverdue, statusText, type WorkStatus } from './status';
import { topicsOf } from './topics';
import { isCatchUp, moveKey, type MoveRecord } from './transfer';
import { triageOf, type StudentRef, type Triage } from './triage';

/** A condition on `assignments a`, and its parameters. */
export interface Scope { sql: string; params: unknown[] }
/** Every task of the school (the coordinator's), or only those of one subject (an empty name is tasks with no subject). */
export const schoolScope = (schoolId: number, subject?: string | null): Scope =>
  subject == null
    ? { sql: 'a.school_id = ?', params: [schoolId] }
    : { sql: `a.school_id = ? AND lower(COALESCE(a.subject, '')) = lower(?)`, params: [schoolId, subject.trim()] };

// Status names are code constants, never input, so they go into the text as they are.
const OPEN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');
const num = (v: unknown) => Number(v ?? 0);

// ================================ a section's students ================================

export interface StudentTile {
  studentId: number;
  name: string;
  classId: number;
  className: string;
  linked: boolean;
  enrolledAt: string;
  total: number;
  done: number;
  toReview: number;
  working: number;
  stuck: number;
  overdue: number;
  /** Open, and already past due when they joined this section: theirs to catch up on, not late. */
  catchUp: number;
  open: number;
}

/** Every student now in these sections with their numbers, in the tasks that `scope` lets the reader see. One query. */
export async function classTiles(db: D1Database, classIds: number[], scope: Scope, now: Date = new Date()): Promise<StudentTile[]> {
  if (!classIds.length) return [];
  const rows = await many<Record<string, unknown>>(
    db,
    `SELECT s.id AS studentId, s.name, s.user_id IS NOT NULL AS linked, en.class_id AS classId, c.name AS className, en.started_at AS enrolledAt,
            COUNT(a.id) AS total,
            SUM(a.id IS NOT NULL AND w.status = 'completed') AS done,
            SUM(a.id IS NOT NULL AND w.status = 'submitted') AS toReview,
            SUM(a.id IS NOT NULL AND w.status IN ('acknowledged','in_progress','needs_revision')) AS working,
            SUM(a.id IS NOT NULL AND w.status = 'blocked') AS stuck,
            SUM(a.id IS NOT NULL AND w.status IN (${OPEN}) AND a.due_at < ? AND a.due_at > en.started_at) AS overdue,
            SUM(a.id IS NOT NULL AND w.status IN (${OPEN}) AND a.due_at <= en.started_at) AS catchUp,
            SUM(a.id IS NOT NULL AND w.status IN (${OPEN})) AS open
       FROM enrolments en
       JOIN students s ON s.id = en.student_id
       JOIN classes c ON c.id = en.class_id
       LEFT JOIN work w ON w.student_id = s.id AND w.status NOT IN ('cancelled','excused')
       LEFT JOIN assignments a ON a.id = w.assignment_id AND a.class_id = en.class_id AND a.status = 'published' AND ${scope.sql}
      WHERE en.active = 1 AND en.class_id IN (${marks(classIds.length)})
      GROUP BY en.id ORDER BY c.name, s.name`,
    nowIso(now), ...scope.params, ...classIds,
  );
  return rows.map((r) => ({
    studentId: num(r.studentId), name: String(r.name), classId: num(r.classId), className: String(r.className), linked: !!r.linked, enrolledAt: String(r.enrolledAt),
    total: num(r.total), done: num(r.done), toReview: num(r.toReview), working: num(r.working), stuck: num(r.stuck),
    overdue: num(r.overdue), catchUp: num(r.catchUp), open: num(r.open),
  }));
}

/** Where a student stands for the teacher, in the words of the Today screen. */
export type TileState = 'notjoined' | 'talk' | 'review' | 'quiet' | 'ontrack' | 'new';
export interface TileOut extends StudentTile {
  /** The one that names them: not joined, then talk to, then to review, then no reply, then on track. */
  state: TileState;
  /** In the "no reply" list of the home screen, whatever else they are. (To review is `toReview > 0`.) */
  quiet: boolean;
  why: string | null;
}

/**
 * The same verdict the Today screen gives: a student the teacher should talk to, one with work to check, one who
 * has not replied, one on track. It comes from the same triage, so the screens cannot disagree. `state` is the
 * one word that names a student; a list of "to review" or "no reply" is everyone who is that, so a student can be
 * in it and be named by something more urgent.
 */
export function withAttention(tiles: StudentTile[], t: Triage): TileOut[] {
  const talk = new Map(t.needsYou.map((p) => [p.studentId, p]));
  const review = new Set(t.toReview.map((r) => r.studentId));
  const quiet = new Set(t.students.noReply.map((s) => s.studentId));
  const fine = new Set(t.students.onTrack.map((s) => s.studentId));
  return tiles.map((x) => {
    const p = talk.get(x.studentId);
    const state: TileState = !x.linked ? 'notjoined' : p ? 'talk' : review.has(x.studentId) ? 'review' : quiet.has(x.studentId) ? 'quiet' : fine.has(x.studentId) ? 'ontrack' : 'new';
    return { ...x, state, quiet: x.linked && quiet.has(x.studentId), why: p ? p.items[0]?.label ?? null : null };
  });
}

/** Everyone now in these sections who has not joined, with or without a task: the list behind "not joined yet". One query. */
export async function unjoined(db: D1Database, classIds: number[]): Promise<StudentRef[]> {
  if (!classIds.length) return [];
  return many<StudentRef>(
    db,
    `SELECT s.id AS studentId, s.name, c.name AS className FROM enrolments en
       JOIN students s ON s.id = en.student_id JOIN classes c ON c.id = en.class_id
      WHERE en.active = 1 AND s.user_id IS NULL AND en.class_id IN (${marks(classIds.length)}) ORDER BY s.name`,
    ...classIds,
  );
}

/**
 * The morning list only counts someone as not joined while a task is waiting for them. On the home screen the number
 * and the list behind it are everyone who has not joined, so a class before its first task does not read "0".
 */
export function withUnjoined(t: Triage, extra: StudentRef[]): Triage {
  const have = new Set(t.students.notJoined.map((x) => x.studentId));
  const all = [...t.students.notJoined, ...extra.filter((x) => !have.has(x.studentId))].sort((a, b) => a.name.localeCompare(b.name));
  return { ...t, notJoined: all.map((x) => x.name), students: { ...t.students, notJoined: all } };
}

// ================================ the whole school ================================

/** "8A" is grade 8, section A. A name that is not a number and a letter is its own grade, with no section. */
export function splitSectionName(name: string): { grade: string; section: string } {
  const m = /^\s*(\d+)\s*[-–]?\s*(.*?)\s*$/.exec(name);
  return m ? { grade: m[1], section: m[2] } : { grade: name.trim(), section: '' };
}

export interface SchoolStudent extends TileOut {
  grade: string;
  section: string;
  /** The last time they themselves did something in the app (opened a task, got stuck, handed in), within the last 30 days. */
  lastActiveIso: string | null;
}

export interface SchoolStudents {
  sections: { classId: number; name: string; grade: string; section: string; students: number }[];
  /** The subjects that have tasks, for the "one subject" filter. */
  subjects: string[];
  /** Everyone in the school's sections, A to Z. */
  students: SchoolStudent[];
}

/** How far back "last active" looks. */
const LAST_ACTIVE_DAYS = 30;

/**
 * Every student in the school, one tile each, with where they stand by the same rules as a teacher's home screen,
 * but over every subject (or one: `subject`). It is what the coordinator reads in her Students tab, and the numbers on her class cards
 * are counted from it, so a number and the list behind it come from the same people. Four queries.
 */
export async function schoolStudents(db: D1Database, schoolId: number, opts: { subject?: string | null; now?: Date } = {}): Promise<SchoolStudents> {
  const now = opts.now ?? new Date();
  const scope = schoolScope(schoolId, opts.subject);
  const classes = await many<{ id: number; name: string }>(db, 'SELECT id, name FROM classes WHERE school_id = ? ORDER BY name', schoolId);
  const since = nowIso(new Date(now.getTime() - LAST_ACTIVE_DAYS * 86400_000));
  const byStudent = [...BY_STUDENT];
  const [tiles, triage, last, subjects] = await Promise.all([
    classTiles(db, classes.map((c) => c.id), scope, now),
    triageOf(db, scope, now),
    many<{ studentId: number; at: string }>(
      db,
      `SELECT student_id AS studentId, MAX(created_at) AS at FROM events
        WHERE school_id = ? AND created_at > ? AND student_id IS NOT NULL AND type IN (${marks(byStudent.length)}) GROUP BY student_id`,
      schoolId, since, ...byStudent),
    many<{ subject: string | null }>(db, `SELECT DISTINCT subject FROM assignments WHERE school_id = ? AND status = 'published' AND subject IS NOT NULL AND subject <> '' ORDER BY subject`, schoolId),
  ]);
  const lastAt = new Map(last.map((r) => [r.studentId, r.at]));
  const split = new Map(classes.map((c) => [c.id, splitSectionName(c.name)]));
  const students = withAttention(tiles, triage)
    .map((x): SchoolStudent => ({ ...x, ...(split.get(x.classId) ?? { grade: x.className, section: '' }), lastActiveIso: lastAt.get(x.studentId) ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.className.localeCompare(b.className));
  return {
    sections: classes.map((c) => ({ classId: c.id, name: c.name, ...split.get(c.id)!, students: tiles.filter((t) => t.classId === c.id).length })),
    subjects: subjects.map((x) => x.subject!),
    students,
  };
}

/** How many students are what, in one section: the numbers on a class card. Each is the length of the list it opens. */
export interface StateCounts { students: number; joined: number; talk: number; review: number; quiet: number; ontrack: number; notjoined: number }
export function stateCounts(students: TileOut[]): StateCounts {
  return {
    students: students.length,
    joined: students.filter((x) => x.linked).length,
    talk: students.filter((x) => x.state === 'talk').length,
    review: students.filter((x) => x.toReview > 0).length,
    quiet: students.filter((x) => x.quiet).length,
    ontrack: students.filter((x) => x.state === 'ontrack').length,
    notjoined: students.filter((x) => x.state === 'notjoined').length,
  };
}

// ================================ one student ================================

export interface RecordView {
  by: 'teacher' | 'coordinator';
  scope: Scope;
  /** The sections whose own events (joining, moving) are in view; null is every one. */
  classIds: number[] | null;
  tz: string;
}

export interface Person {
  studentId: number;
  name: string;
  state: 'active' | 'inactive' | 'transferred';
  linked: boolean;
  linkedAt: string | null;
  addedAt: string;
  classId: number | null;
  className: string | null;
  enrolledAt: string | null;
  /** The section's teachers, as its students read them. */
  teachers: { name: string; subject: string | null }[];
  /** Only for someone who has not joined: what to send them. */
  invite: { code: string; link: string } | null;
  /** The coordinator's: the transfer certificate. */
  transfer: { on: string; note: string | null; className: string | null } | null;
}

export interface Summary {
  total: number;
  done: number;
  toReview: number;
  working: number;
  stuck: number;
  notStarted: number;
  overdue: number;
  catchUp: number;
  late: number;
}

export interface Stay { className: string; from: string; to: string | null; current: boolean }

export interface SubjectLine {
  /** An empty name is work with no subject. */
  subject: string;
  /** Who teaches it to their section now; null when nobody does. */
  teacher: string | null;
  total: number;
  done: number;
  toReview: number;
  working: number;
  stuck: number;
  overdue: number;
}

export interface RecordOut {
  person: Person;
  stays: Stay[];
  summary: Summary;
  /** The subjects that have tasks in view, so the coordinator can narrow to one. */
  subjects: string[];
  /** The coordinator's: each subject the student has, with who teaches it and their numbers in it (every subject, whatever one the record is narrowed to). */
  bySubject: SubjectLine[];
  /** The latest move: what was given and what was left out as already done. */
  move: { back: boolean; from: string; to: string; at: string; given: { title: string; subject: string | null }[]; skipped: { title: string; subject: string | null; because: string }[] } | null;
}

/** A subject filter as SQL on `assignments a` (an empty name is work with no subject). */
const bySubject = (subject?: string | null) => (subject == null ? { sql: '', params: [] as unknown[] } : { sql: `AND lower(COALESCE(a.subject, '')) = lower(?)`, params: [subject.trim()] as unknown[] });

export async function studentRecord(
  db: D1Database, studentId: number, view: RecordView, opts: { link: (code: string) => string; subject?: string | null; now?: Date },
): Promise<RecordOut | null> {
  const now = opts.now ?? new Date();
  const sub = bySubject(opts.subject);

  const [kid, stays, summary, subjects, rawTransfer, rawMove, perSubject] = await Promise.all([
    one<{ id: number; name: string; user_id: number | null; linked_at: string | null; created_at: string; class_id: number | null; class_name: string | null; enrolled_at: string | null }>(
      db,
      `SELECT s.id, s.name, s.user_id, s.linked_at, s.created_at, e.class_id, c.name AS class_name, e.started_at AS enrolled_at
         FROM students s LEFT JOIN enrolments e ON e.student_id = s.id AND e.active = 1 LEFT JOIN classes c ON c.id = e.class_id WHERE s.id = ?`, studentId),
    many<{ class_name: string; started_at: string; ended_at: string | null; active: number }>(
      db, `SELECT c.name AS class_name, e.started_at, e.ended_at, e.active FROM enrolments e JOIN classes c ON c.id = e.class_id WHERE e.student_id = ? ORDER BY e.id`, studentId),
    one<Record<string, unknown>>(
      db,
      `SELECT COUNT(*) AS total,
              SUM(w.status = 'completed') AS done, SUM(w.status = 'submitted') AS toReview,
              SUM(w.status IN ('acknowledged','in_progress','needs_revision')) AS working, SUM(w.status = 'blocked') AS stuck,
              SUM(w.status = 'assigned') AS notStarted,
              SUM(w.status IN (${OPEN}) AND a.due_at < ? AND (en.started_at IS NULL OR a.due_at > en.started_at)) AS overdue,
              SUM(w.status IN (${OPEN}) AND en.started_at IS NOT NULL AND a.due_at <= en.started_at) AS catchUp,
              SUM(w.submitted_at IS NOT NULL AND w.submitted_at > a.due_at) AS late
         FROM work w JOIN assignments a ON a.id = w.assignment_id AND a.status = 'published'
         LEFT JOIN enrolments en ON en.student_id = w.student_id AND en.class_id = a.class_id AND en.active = 1
        WHERE w.student_id = ? AND w.status NOT IN ('cancelled','excused') AND ${view.scope.sql} ${sub.sql}`,
      nowIso(now), studentId, ...view.scope.params, ...sub.params),
    many<{ subject: string | null }>(
      db,
      `SELECT DISTINCT a.subject FROM work w JOIN assignments a ON a.id = w.assignment_id AND a.status = 'published'
        WHERE w.student_id = ? AND w.status NOT IN ('cancelled','excused') AND ${view.scope.sql} ORDER BY a.subject`,
      studentId, ...view.scope.params),
    view.by === 'coordinator' ? getSetting(db, `transferred:${studentId}`) : Promise.resolve(null),
    getSetting(db, moveKey(studentId)),
    view.by === 'coordinator'
      ? many<Record<string, unknown>>(
        db,
        `SELECT lower(COALESCE(a.subject, '')) AS k, MIN(COALESCE(a.subject, '')) AS subject, COUNT(*) AS total,
                SUM(w.status = 'completed') AS done, SUM(w.status = 'submitted') AS toReview,
                SUM(w.status IN ('acknowledged','in_progress','needs_revision')) AS working, SUM(w.status = 'blocked') AS stuck,
                SUM(w.status IN (${OPEN}) AND a.due_at < ? AND (en.started_at IS NULL OR a.due_at > en.started_at)) AS overdue
           FROM work w JOIN assignments a ON a.id = w.assignment_id AND a.status = 'published'
           LEFT JOIN enrolments en ON en.student_id = w.student_id AND en.class_id = a.class_id AND en.active = 1
          WHERE w.student_id = ? AND w.status NOT IN ('cancelled','excused') AND ${view.scope.sql}
          GROUP BY lower(COALESCE(a.subject, ''))`,
        nowIso(now), studentId, ...view.scope.params)
      : Promise.resolve([] as Record<string, unknown>[]),
  ]);
  if (!kid) return null;

  const [teachers, invite] = await Promise.all([
    kid.class_id == null ? Promise.resolve([]) : many<{ display_name: string; subject: string | null }>(
      db, `SELECT DISTINCT display_name, subject FROM staff WHERE class_id = ? AND role = 'teacher' ORDER BY subject, display_name`, kid.class_id),
    // The invite of a student who has not joined is the coordinator's to send; a teacher's view of the record has none.
    kid.user_id != null || view.by !== 'coordinator' ? Promise.resolve(null) : one<{ code: string }>(
      db, `SELECT code FROM invites WHERE student_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1`, studentId, nowIso(now)),
  ]);

  let transfer: Person['transfer'] = null;
  try { transfer = rawTransfer ? JSON.parse(rawTransfer) : null; } catch { transfer = null; }
  let rec: MoveRecord | null = null;
  try { rec = rawMove ? JSON.parse(rawMove) : null; } catch { rec = null; }
  // The note is about their latest move: it is only worth showing while they are still in the section it names.
  const move = rec && rec.to === kid.class_name
    ? { back: !!rec.back, from: rec.from, to: rec.to, at: formatWhen(rec.at, view.tz), given: rec.caughtUp.map((g) => ({ title: g.title, subject: g.subject })), skipped: rec.skipped }
    : null;

  // Every subject the section has a teacher for, and every subject the student has work in (a subject can have either without the other).
  const lines = new Map<string, SubjectLine>();
  for (const t of teachers) {
    if (!t.subject) continue;
    const k = t.subject.trim().toLowerCase();
    const line = lines.get(k) ?? { subject: t.subject, teacher: null, total: 0, done: 0, toReview: 0, working: 0, stuck: 0, overdue: 0 };
    line.teacher = line.teacher ? `${line.teacher} and ${t.display_name}` : t.display_name;
    lines.set(k, line);
  }
  for (const r of perSubject) {
    const k = String(r.k);
    const line = lines.get(k) ?? { subject: String(r.subject), teacher: null, total: 0, done: 0, toReview: 0, working: 0, stuck: 0, overdue: 0 };
    Object.assign(line, { total: num(r.total), done: num(r.done), toReview: num(r.toReview), working: num(r.working), stuck: num(r.stuck), overdue: num(r.overdue) });
    lines.set(k, line);
  }

  const s = summary ?? {};
  return {
    person: {
      studentId, name: kid.name, state: kid.class_id != null ? 'active' : transfer ? 'transferred' : 'inactive',
      linked: kid.user_id != null, linkedAt: kid.linked_at ? formatWhen(kid.linked_at, view.tz) : null, addedAt: formatWhen(kid.created_at, view.tz),
      classId: kid.class_id, className: kid.class_name, enrolledAt: kid.enrolled_at ? formatWhen(kid.enrolled_at, view.tz) : null,
      teachers: teachers.map((t) => ({ name: t.display_name, subject: t.subject })),
      invite: invite ? { code: invite.code, link: opts.link(invite.code) } : null,
      transfer,
    },
    stays: stays.map((x) => ({ className: x.class_name, from: formatWhen(x.started_at, view.tz), to: x.ended_at ? formatWhen(x.ended_at, view.tz) : null, current: !!x.active })),
    summary: {
      total: num(s.total), done: num(s.done), toReview: num(s.toReview), working: num(s.working), stuck: num(s.stuck),
      notStarted: num(s.notStarted), overdue: num(s.overdue), catchUp: num(s.catchUp), late: num(s.late),
    },
    subjects: [...new Set(subjects.map((x) => x.subject ?? ''))],
    bySubject: view.by === 'coordinator' ? [...lines.values()].sort((a, b) => (a.subject || '~').localeCompare(b.subject || '~')) : [],
    move,
  };
}

// ---- the tasks ----

export interface TaskOut {
  workId: number;
  assignmentId: number;
  title: string;
  subject: string | null;
  topic: string | null;
  className: string;
  teacher: string | null;
  instructions: string;
  due: string;
  status: WorkStatus;
  statusLabel: string;
  overdue: boolean;
  late: boolean;
  catchUp: boolean;
  seen: boolean;
  delivered: boolean;
  submittedAt: string | null;
  note: string | null;
  submissions: { id: number; kind: string; text: string | null; mime: string | null; fileName: string | null; hasFile: boolean; at: string }[];
  feedback: { text: string; decision: string; at: string; files: FileOut[] }[];
}

/**
 * The student's tasks in view: what still waits on them or on the teacher first (soonest due), then what is done
 * (latest first), each with what they handed in and what the teacher said. A page at a time.
 */
export async function studentTasks(
  db: D1Database, studentId: number, view: RecordView, opts: { subject?: string | null; offset?: number; limit?: number; now?: Date } = {},
): Promise<{ tasks: TaskOut[]; more: boolean }> {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 40);
  const sub = bySubject(opts.subject);
  const rows = await many<any>(
    db,
    `SELECT w.id AS work_id, w.status, w.flag, w.note, w.delivered_at, w.seen_at, w.submitted_at,
            a.id AS assignment_id, a.title, a.subject, a.instructions, a.due_at, c.name AS class_name, en.started_at AS enrolled_at, ${teacherNameSql('a')} AS teacher
       FROM work w JOIN assignments a ON a.id = w.assignment_id AND a.status = 'published' JOIN classes c ON c.id = a.class_id
       LEFT JOIN enrolments en ON en.student_id = w.student_id AND en.class_id = a.class_id AND en.active = 1
      WHERE w.student_id = ? AND w.status NOT IN ('cancelled','excused') AND ${view.scope.sql} ${sub.sql}
      ORDER BY (w.status IN (${OPEN}, 'submitted')) DESC, CASE WHEN w.status IN (${OPEN}, 'submitted') THEN a.due_at END ASC, a.due_at DESC, w.id DESC
      LIMIT ? OFFSET ?`,
    studentId, ...view.scope.params, ...sub.params, limit + 1, Math.max(opts.offset ?? 0, 0),
  );
  const page = rows.slice(0, limit);
  if (!page.length) return { tasks: [], more: false };
  const ids = page.map((r) => r.work_id as number);
  const [submissions, feedback] = await Promise.all([
    many<any>(db, `SELECT id, work_id, kind, text, mime, file_name, file_id IS NOT NULL AS has_file, created_at FROM submissions WHERE work_id IN (${marks(ids.length)}) ORDER BY id`, ...ids),
    many<any>(db, `SELECT work_id, source_key, text, decision, created_at FROM feedback WHERE work_id IN (${marks(ids.length)}) ORDER BY id`, ...ids),
  ]);
  const onFeedback = await workFiles(db, ids, 'feedback');
  const topics = await topicsOf(db, page.map((r) => r.assignment_id as number));
  const when = (v: string) => formatWhen(v, view.tz);
  return {
    more: rows.length > limit,
    tasks: page.map((r) => ({
      workId: r.work_id, assignmentId: r.assignment_id, title: r.title, subject: r.subject, topic: topics.get(r.assignment_id) ?? null, className: r.class_name, teacher: r.teacher, instructions: r.instructions,
      due: when(r.due_at), status: r.status, statusLabel: statusText(r.status, r.flag, r.note),
      overdue: isOverdue(r.status, r.due_at, now) && !isCatchUp(r.due_at, r.enrolled_at), catchUp: isOverdue(r.status, r.due_at, now) && isCatchUp(r.due_at, r.enrolled_at),
      late: !!r.submitted_at && r.submitted_at > r.due_at && ['submitted', 'completed', 'needs_revision'].includes(r.status),
      seen: !!r.seen_at, delivered: !!r.delivered_at, submittedAt: r.submitted_at ? when(r.submitted_at) : null, note: r.note,
      submissions: submissions.filter((s) => s.work_id === r.work_id).map((s) => ({ id: s.id, kind: s.kind, text: s.text, mime: s.mime, fileName: s.file_name, hasFile: !!s.has_file, at: when(s.created_at) })),
      feedback: feedback.filter((f) => f.work_id === r.work_id).map((f) => ({ text: f.text, decision: f.decision, at: when(f.created_at), files: onFeedback.get(`${r.work_id}|${f.source_key}`) ?? [] })),
    })),
  };
}

// ---- everything they have done: the history ----

export interface ActivityOut {
  id: number;
  type: string;
  detail: string | null;
  title: string | null;
  subject: string | null;
  className: string | null;
  at: string;
  iso: string;
  /** Who did it: the student themself, or someone at school; null when the system did. */
  by: 'student' | 'staff' | null;
}

/** Types that only repeat another line of the history, or say nothing about the student. */
const NOT_SHOWN = ['access_denied', 'work_submitted', 'record_viewed', 'triage_viewed'];

/**
 * Who does each kind of thing. The kind says it better than comparing accounts: on a phone shared by a whole demo
 * (one Telegram account playing the student and the teacher) every action would otherwise look like the student's.
 * Types in neither list fall back to the account that did it.
 */
const BY_STUDENT = new Set([
  'work_acknowledged', 'work_in_progress', 'work_blocked', 'stuck_detail', 'submission_received', 'flag_question', 'flag_cant_upload', 'flag_not_received',
  'student_linked', 'invite_declined',
]);
const BY_STAFF = new Set([
  'assignment_created', 'assignment_published', 'assignment_updated', 'assignment_cancelled', 'work_completed', 'work_needs_revision',
  'feedback_sent', 'teacher_replied', 'student_moved', 'student_renamed', 'student_inactivated', 'student_activated', 'student_transferred', 'student_reinvited',
  'students_added', 'cover_approved', 'cover_requested', 'cover_accepted', 'cover_declined', 'cover_withdrawn', 'cover_ended',
]);
/** The system's own lines (reminders, deliveries, closing work for a student who left) are nobody's doing. */
const BY_SYSTEM = new Set(['reminder_sent', 'feedback_delivered', 'send_failed', 'work_assigned', 'work_assigned_again', 'work_restored', 'work_excused', 'work_cancelled']);
const whoDid = (type: string, byAccount: 'student' | 'staff' | null): 'student' | 'staff' | null =>
  BY_STUDENT.has(type) ? 'student' : BY_STAFF.has(type) ? 'staff' : BY_SYSTEM.has(type) ? null : byAccount;

/**
 * Everything the app has recorded about this student that the reader may see, newest first, a page at a time.
 * `before` is the id of the last line already shown. A teacher sees the lines about tasks they manage, and the
 * student's own coming and going in their sections; the coordinator sees all of it.
 */
export async function studentActivity(
  db: D1Database, studentId: number, view: RecordView, opts: { before?: number | null; limit?: number; subject?: string | null } = {},
): Promise<{ events: ActivityOut[]; next: number | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 60);
  const sub = bySubject(opts.subject);
  const own = view.classIds == null ? 'e.assignment_id IS NULL' : `(e.assignment_id IS NULL AND (e.class_id IS NULL OR e.class_id IN (${marks(view.classIds.length)})))`;
  const rows = await many<any>(
    db,
    `SELECT e.id, e.type, e.detail, e.created_at, a.title, a.subject, c.name AS class_name,
            CASE WHEN e.actor_user_id IS NULL THEN NULL WHEN e.actor_user_id = s.user_id THEN 'student' ELSE 'staff' END AS by_who
       FROM events e
       JOIN students s ON s.id = e.student_id
       LEFT JOIN assignments a ON a.id = e.assignment_id
       LEFT JOIN classes c ON c.id = COALESCE(e.class_id, a.class_id)
      WHERE e.student_id = ? AND e.type NOT IN (${NOT_SHOWN.map(() => '?').join(',')})
        AND ((e.assignment_id IS NOT NULL AND ${view.scope.sql} ${sub.sql}) OR ${own})
        ${opts.before ? 'AND e.id < ?' : ''}
      ORDER BY e.id DESC LIMIT ?`,
    studentId, ...NOT_SHOWN, ...view.scope.params, ...sub.params, ...(view.classIds ?? []), ...(opts.before ? [opts.before] : []), limit + 1,
  );
  const page = rows.slice(0, limit);
  return {
    next: rows.length > limit ? page[page.length - 1].id : null,
    events: page.map((r) => ({
      id: r.id, type: r.type, detail: r.detail, title: r.title, subject: r.subject, className: r.class_name, at: formatWhen(r.created_at, view.tz), iso: r.created_at, by: whoDid(r.type, r.by_who),
    })),
  };
}
