// Every permission decision in the product is made in this file. Bot handlers and
// API routes load a Principal and then go through these functions; nothing trusts
// an id that arrived from a client without checking it here.

import { many, marks, one } from '../lib/db';
import { record } from '../lib/log';

export interface UserRow {
  id: number;
  tg_id: number;
  chat_id: number;
  tg_name: string | null;
  tg_username: string | null;
  acting_as: string | null;
  reachable: number;
}

export interface TeachingGrant {
  classId: number;
  className: string;
  schoolId: number;
  schoolName: string;
  timezone: string;
  subject: string | null;
  displayName: string;
}

export interface CoordinatorGrant {
  schoolId: number;
  schoolName: string;
  timezone: string;
}

export interface StudentProfile {
  studentId: number;
  name: string;
  schoolId: number;
  schoolName: string;
  timezone: string;
  classId: number | null;
  className: string | null;
}

export interface Principal {
  user: UserRow;
  coordinatorOf: CoordinatorGrant[];
  teaching: TeachingGrant[];
  students: StudentProfile[];
  /** Set while an account holding several teachers is chatting as one of them. */
  only?: string;
}

/** `/switch` can narrow the chat to one of the teachers on this account. */
export function asChosen(p: Principal): Principal {
  const name = p.user.acting_as?.startsWith('teacher:') ? p.user.acting_as.slice(8) : null;
  const teaching = name ? p.teaching.filter((t) => t.displayName === name) : [];
  return teaching.length ? { ...p, teaching, coordinatorOf: [], only: name! } : p;
}

/**
 * The app's "Teacher: <name>" view: this person's own grants under that one teacher's name, and
 * nothing else. It only ever narrows. A name that is not one of theirs leaves nothing at all.
 */
export function asTeacher(p: Principal, name: string): Principal {
  const teaching = p.teaching.filter((t) => t.displayName === name);
  return { ...p, teaching, coordinatorOf: [], only: teaching.length ? name : undefined };
}

export async function loadPrincipal(db: D1Database, user: UserRow): Promise<Principal> {
  const staff = await many<{
    role: string; class_id: number | null; subject: string | null; display_name: string;
    school_id: number; school_name: string; timezone: string; class_name: string | null;
  }>(
    db,
    `SELECT st.role, st.class_id, st.subject, st.display_name, s.id AS school_id, s.name AS school_name,
            s.timezone, c.name AS class_name
       FROM staff st
       JOIN schools s ON s.id = st.school_id
       LEFT JOIN classes c ON c.id = st.class_id
      WHERE st.user_id = ?
      ORDER BY s.id, c.name`,
    user.id,
  );
  const students = await many<{
    id: number; name: string; school_id: number; school_name: string; timezone: string;
    class_id: number | null; class_name: string | null;
  }>(
    db,
    `SELECT st.id, st.name, s.id AS school_id, s.name AS school_name, s.timezone,
            c.id AS class_id, c.name AS class_name
       FROM students st
       JOIN schools s ON s.id = st.school_id
       LEFT JOIN enrolments e ON e.student_id = st.id AND e.active = 1
       LEFT JOIN classes c ON c.id = e.class_id
      WHERE st.user_id = ?
      ORDER BY st.id`,
    user.id,
  );
  return {
    user,
    coordinatorOf: staff
      .filter((r) => r.role === 'coordinator')
      .map((r) => ({ schoolId: r.school_id, schoolName: r.school_name, timezone: r.timezone })),
    teaching: staff
      .filter((r) => r.role === 'teacher' && r.class_id != null)
      .map((r) => ({
        classId: r.class_id!, className: r.class_name ?? '', schoolId: r.school_id, schoolName: r.school_name,
        timezone: r.timezone, subject: r.subject, displayName: r.display_name,
      })),
    students: students.map((r) => ({
      studentId: r.id, name: r.name, schoolId: r.school_id, schoolName: r.school_name,
      timezone: r.timezone, classId: r.class_id, className: r.class_name,
    })),
  };
}

/**
 * One teacher who takes the same subject in two or more sections: Farah Khan with English in 8A
 * and 8B. Only such a teacher may send one task to those sections together, and each section
 * still gets a task of its own. Maths with Anita in 8B and Prakash in 8A is not that, even when
 * one phone holds both of them.
 */
export interface SectionGroup { teacher: string; subject: string; sections: TeachingGrant[] }

export function sectionGroups(p: Principal): SectionGroup[] {
  const groups = new Map<string, SectionGroup>();
  for (const t of p.teaching) {
    if (!t.subject) continue;
    const key = `${t.displayName}|${t.subject.toLowerCase()}`;
    const g = groups.get(key) ?? { teacher: t.displayName, subject: t.subject, sections: [] };
    if (!g.sections.some((s) => s.classId === t.classId)) g.sections.push(t);
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.sections.length > 1)
    .map((g) => ({ ...g, sections: g.sections.sort((a, b) => a.className.localeCompare(b.className)) }));
}

/**
 * The sections a task of this subject may go to together, or null. A subject that is not one of
 * this person's (or none said) means the only group they have, when they have exactly one.
 */
export function bothSections(p: Principal, subject?: string | null): SectionGroup | null {
  const groups = sectionGroups(p);
  const known = !!subject && p.teaching.some((t) => t.subject?.toLowerCase() === subject.toLowerCase());
  if (known) return groups.find((g) => g.subject.toLowerCase() === subject!.toLowerCase()) ?? null;
  return groups.length === 1 ? groups[0] : null;
}

export const teaches = (p: Principal, classId: number) => p.teaching.some((t) => t.classId === classId);
export const coordinates = (p: Principal, schoolId: number) => p.coordinatorOf.some((c) => c.schoolId === schoolId);
export const ownsStudent = (p: Principal, studentId: number) => p.students.some((s) => s.studentId === studentId);
export const isStaff = (p: Principal) => p.teaching.length > 0 || p.coordinatorOf.length > 0;
export const teachingClassIds = (p: Principal) => [...new Set(p.teaching.map((t) => t.classId))];

/**
 * Who is "talking" in chat. One Telegram account may be a teacher and a coordinator,
 * or hold two siblings' student profiles; /switch picks one.
 */
export type Persona = { type: 'staff' } | { type: 'student'; student: StudentProfile } | { type: 'unknown' };

export function persona(p: Principal): Persona {
  const chosen = p.user.acting_as?.startsWith('student:') ? Number(p.user.acting_as.slice(8)) : null;
  if (chosen) {
    const student = p.students.find((s) => s.studentId === chosen);
    if (student) return { type: 'student', student };
  }
  if (isStaff(p)) return { type: 'staff' };
  if (p.students.length) return { type: 'student', student: p.students[0] };
  return { type: 'unknown' };
}

/**
 * Thrown for "does not exist" and "not yours" alike, so ids cannot be probed.
 * The API turns it into 404.
 */
export class AccessDenied extends Error {
  constructor(what: string) {
    super(`Not found: ${what}`);
    this.name = 'AccessDenied';
  }
}

export async function deny(db: D1Database, p: Principal, what: string): Promise<never> {
  await record(db, { type: 'access_denied', actorUserId: p.user.id, detail: what });
  throw new AccessDenied(what);
}

export interface ClassRow { id: number; school_id: number; name: string }

/** Teacher of the class only: student work, submissions, feedback. */
export async function requireTeacherClass(db: D1Database, p: Principal, classId: number): Promise<ClassRow> {
  const row = await one<ClassRow>(db, 'SELECT id, school_id, name FROM classes WHERE id = ?', classId);
  if (!row || !teaches(p, row.id)) return deny(db, p, `class ${classId}`);
  return row;
}

/** Teacher of the class or coordinator of its school: roster and invites, not submissions. */
export async function requireClassManager(db: D1Database, p: Principal, classId: number): Promise<ClassRow> {
  const row = await one<ClassRow>(db, 'SELECT id, school_id, name FROM classes WHERE id = ?', classId);
  if (!row || !(teaches(p, row.id) || coordinates(p, row.school_id))) return deny(db, p, `class ${classId}`);
  return row;
}

export async function requireCoordinator(db: D1Database, p: Principal, schoolId: number) {
  if (!coordinates(p, schoolId)) await deny(db, p, `school ${schoolId}`);
}

/**
 * Teaching a class is not enough to touch every task in it: two subject teachers share
 * 8B. A teacher manages the tasks they set, and tasks of a subject they teach in that
 * class (so a replacement phone or a substitute keeps working). A co-teacher of another
 * subject sees only the title and date, through the "same day" warning.
 */
export const manages = (p: Principal, a: { class_id: number; teacher_id: number; subject: string | null }) =>
  p.teaching.some((t) => t.classId === a.class_id &&
    // While chatting as one teacher, "set by this account" is not enough: it set the others' too.
    ((a.teacher_id === p.user.id && (!p.only || !a.subject)) || (!!t.subject && !!a.subject && t.subject.toLowerCase() === a.subject.toLowerCase())));

/** The same rule as a SQL condition on an `assignments a` join, for lists. */
export function managedFilter(p: Principal): { sql: string; params: unknown[] } {
  const ids = teachingClassIds(p);
  return {
    sql: `(a.class_id IN (${marks(ids.length)}) AND ((a.teacher_id = ?${p.only ? ' AND a.subject IS NULL' : ''}) OR EXISTS (SELECT 1 FROM staff g
            WHERE g.user_id = ? AND g.class_id = a.class_id AND g.role = 'teacher' AND lower(g.subject) = lower(a.subject)${p.only ? ' AND g.display_name = ?' : ''})))`,
    params: [...ids, p.user.id, p.user.id, ...(p.only ? [p.only] : [])],
  };
}

export async function requireTeacherAssignment(db: D1Database, p: Principal, assignmentId: number) {
  const row = await one<{ id: number; class_id: number; teacher_id: number; subject: string | null }>(
    db, 'SELECT id, class_id, teacher_id, subject FROM assignments WHERE id = ?', assignmentId);
  if (!row || !manages(p, row)) return deny(db, p, `assignment ${assignmentId}`);
  return row;
}

/**
 * Tasks that go out together: each is this person's to manage, and they are one subject, one in
 * each of the sections of a group. Anything else is refused, whatever ids came in the button.
 */
export async function requireTaskSet(db: D1Database, p: Principal, ids: number[]) {
  const unique = [...new Set(ids)];
  if (unique.length < 2 || unique.length !== ids.length) return deny(db, p, `tasks ${ids.join(',')}`);
  const rows: { id: number; class_id: number; teacher_id: number; subject: string | null }[] = [];
  for (const id of unique) rows.push(await requireTeacherAssignment(db, p, id));
  const subject = (rows[0].subject ?? '').toLowerCase();
  const group = bothSections(p, rows[0].subject);
  const together = !!group
    && new Set(rows.map((r) => r.class_id)).size === rows.length
    && rows.every((r) => (r.subject ?? '').toLowerCase() === subject && group.sections.some((s) => s.classId === r.class_id));
  if (!together) return deny(db, p, `tasks ${ids.join(',')}`);
  return rows;
}

export interface WorkScope {
  id: number;
  assignment_id: number;
  student_id: number;
  status: string;
  class_id: number;
  school_id: number;
  teacher_id: number;
  subject: string | null;
}

async function loadWorkScope(db: D1Database, workId: number) {
  return one<WorkScope>(
    db,
    `SELECT w.id, w.assignment_id, w.student_id, w.status, a.class_id, a.school_id, a.teacher_id, a.subject
       FROM work w JOIN assignments a ON a.id = w.assignment_id
      WHERE w.id = ? AND a.status <> 'draft'`,
    workId,
  );
}

export async function requireTeacherWork(db: D1Database, p: Principal, workId: number): Promise<WorkScope> {
  const row = await loadWorkScope(db, workId);
  if (!row || !manages(p, row)) return deny(db, p, `work ${workId}`);
  return row;
}

export async function requireOwnWork(db: D1Database, p: Principal, workId: number): Promise<WorkScope> {
  const row = await loadWorkScope(db, workId);
  if (!row || !ownsStudent(p, row.student_id)) return deny(db, p, `work ${workId}`);
  return row;
}
