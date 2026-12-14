// Identity: a Telegram account is nobody until it redeems a single-use invite code.
// Names always come from the school roster, never from Telegram profiles (students
// often use a sibling's or parent's phone).

import { many, nowIso, one, run } from '../lib/db';
import { record } from '../lib/log';
import { backfillStudent } from './assignments';
import { endCovers, releaseAlerts } from './covers';
import { carryForward, doneBefore } from './transfer';
import { excuseOpenWork } from './work';

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O or 1/I
export const CODE_PATTERN = /^CC-?([A-Z2-9]{4})-?([A-Z2-9]{4})$/i;
export const INVITE_DAYS = 14;
export const MAX_BAD_CODES_PER_HOUR = 5;

export function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return `CC-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function normaliseCode(input: string): string | null {
  const m = CODE_PATTERN.exec(input.trim().replace(/\s+/g, ''));
  return m ? `CC-${m[1]}-${m[2]}`.toUpperCase() : null;
}

export interface Invite {
  code: string;
  school_id: number;
  kind: 'coordinator' | 'teacher' | 'student';
  class_id: number | null;
  subject: string | null;
  student_id: number | null;
  display_name: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

export type NewInvite = {
  schoolId: number; kind: Invite['kind']; displayName: string;
  classId?: number | null; subject?: string | null; studentId?: number | null; days?: number;
};

export function inviteStatement(db: D1Database, code: string, i: NewInvite): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO invites (code, school_id, kind, class_id, subject, student_id, display_name, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(
      code, i.schoolId, i.kind, i.classId ?? null, i.subject ?? null, i.studentId ?? null, i.displayName,
      new Date(Date.now() + (i.days ?? INVITE_DAYS) * 86400_000).toISOString(), nowIso(),
    );
}

export async function createInvite(db: D1Database, i: NewInvite): Promise<string> {
  const code = newCode();
  await inviteStatement(db, code, i).run();
  return code;
}

export interface InviteView extends Invite { class_name: string | null; school_name: string }

/** Deliberately one answer for "wrong", "used", "expired" and "revoked". */
export async function findInvite(db: D1Database, code: string): Promise<InviteView | null> {
  const i = await one<InviteView>(
    db,
    `SELECT i.*, c.name AS class_name, s.name AS school_name FROM invites i
       JOIN schools s ON s.id = i.school_id LEFT JOIN classes c ON c.id = i.class_id WHERE i.code = ?`,
    code,
  );
  if (!i || i.used_at || i.revoked_at || i.expires_at < nowIso()) return null;
  return i;
}

/**
 * One link for a teacher: the codes made together for the same person and subject (one per section) open with
 * whichever is tapped, so a teacher of two sections joins once. Other sections, other subjects and other people
 * stay as they were.
 */
export async function teacherSections(db: D1Database, invite: Invite): Promise<{ code: string; classId: number | null; className: string | null }[]> {
  if (invite.kind !== 'teacher') return [];
  return many(
    db,
    `SELECT i.code, i.class_id AS classId, c.name AS className FROM invites i LEFT JOIN classes c ON c.id = i.class_id
      WHERE i.school_id = ? AND i.kind = 'teacher' AND i.display_name = ? AND lower(IFNULL(i.subject, '')) = lower(?)
        AND i.code <> ? AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY c.name`,
    invite.school_id, invite.display_name, invite.subject ?? '', invite.code, nowIso(),
  );
}

export async function tooManyBadCodes(db: D1Database, userId: number): Promise<boolean> {
  const r = await one<{ n: number }>(
    db, `SELECT COUNT(*) AS n FROM events WHERE actor_user_id = ? AND type = 'invite_failed' AND created_at > ?`,
    userId, new Date(Date.now() - 3600_000).toISOString(),
  );
  return (r?.n ?? 0) >= MAX_BAD_CODES_PER_HOUR;
}

/**
 * Whether this very account already holds the identity the code is for: the child who taps their invite link
 * again, or "Yes, that's me" twice. They are linked, so that is not a wrong code. (A link the coordinator has
 * reset no longer counts, and neither does a teacher who was removed.)
 */
export async function alreadyLinkedBy(db: D1Database, code: string, userId: number): Promise<boolean> {
  const i = await one<{ kind: string; school_id: number; class_id: number | null; student_id: number | null }>(
    db, `SELECT kind, school_id, class_id, student_id FROM invites WHERE code = ? AND used_by = ?`, code, userId,
  );
  if (!i) return false;
  const held = i.kind === 'student'
    ? await one(db, `SELECT id FROM students WHERE id = ? AND user_id = ?`, i.student_id, userId)
    : await one(db, `SELECT id FROM staff WHERE user_id = ? AND school_id = ? AND role = ? AND IFNULL(class_id, 0) = IFNULL(?, 0)`, userId, i.school_id, i.kind, i.class_id);
  return !!held;
}

export type RedeemResult = { ok: true; invite: InviteView; sections: string[] } | { ok: false; reason: 'invalid' | 'already_linked' };

export async function redeemInvite(db: D1Database, code: string, userId: number): Promise<RedeemResult> {
  const invite = await findInvite(db, code);
  if (!invite) return { ok: false, reason: 'invalid' };
  const sections: string[] = [];

  if (invite.kind === 'student') {
    const s = await one<{ user_id: number | null }>(db, 'SELECT user_id FROM students WHERE id = ?', invite.student_id);
    if (!s) return { ok: false, reason: 'invalid' };
    if (s.user_id != null && s.user_id !== userId) return { ok: false, reason: 'already_linked' };
  }

  // Claim the code first: if two people race for it, only one UPDATE changes a row.
  const claimed = await run(db, `UPDATE invites SET used_at = ?, used_by = ? WHERE code = ? AND used_at IS NULL`, nowIso(), userId, code);
  if (!claimed) return { ok: false, reason: 'invalid' };

  if (invite.kind === 'student') {
    await run(db, `UPDATE students SET user_id = ?, linked_at = ? WHERE id = ?`, userId, nowIso(), invite.student_id);
    await run(db, `UPDATE users SET acting_as = ? WHERE id = ?`, `student:${invite.student_id}`, userId);
    await backfillStudent(db, invite.student_id!);
  } else {
    // A teacher's codes made together are one: every section waiting for the same person and subject joins at once.
    const more = [];
    for (const o of await teacherSections(db, invite)) {
      if (await run(db, `UPDATE invites SET used_at = ?, used_by = ? WHERE code = ? AND used_at IS NULL`, nowIso(), userId, o.code)) more.push(o);
    }
    const grants = [{ classId: invite.class_id, className: invite.class_name }, ...more.map((o) => ({ classId: o.classId, className: o.className }))];
    sections.push(...grants.map((g) => g.className).filter((n): n is string => !!n));
    for (const g of grants) {
      // A teacher of this subject joining the section ends any cover for it, before they take their place.
      if (invite.kind === 'teacher' && g.classId) await endCovers(db, g.classId, invite.subject, { how: 'joined', name: invite.display_name });
      await run(
        db,
        `INSERT OR IGNORE INTO staff (school_id, user_id, role, class_id, subject, display_name, created_at) VALUES (?,?,?,?,?,?,?)`,
        invite.school_id, userId, invite.kind, g.classId, invite.subject, invite.display_name, nowIso(),
      );
    }
    await run(db, `UPDATE users SET acting_as = 'staff' WHERE id = ?`, userId);
    // Alerts that waited for this subject have someone to go to now.
    for (const g of grants) if (invite.kind === 'teacher' && g.classId && invite.subject) await releaseAlerts(db, g.classId, invite.subject).run();
  }
  await record(db, {
    type: `${invite.kind}_linked`, schoolId: invite.school_id, classId: invite.class_id,
    studentId: invite.student_id, actorUserId: userId, detail: invite.display_name,
  });
  return { ok: true, invite, sections };
}

export async function createClass(db: D1Database, schoolId: number, name: string): Promise<number | null> {
  const clean = name.trim().toUpperCase().slice(0, 20);
  if (!clean) return null;
  await run(db, `INSERT OR IGNORE INTO classes (school_id, name, created_at) VALUES (?,?,?)`, schoolId, clean, nowIso());
  const row = await one<{ id: number }>(db, 'SELECT id FROM classes WHERE school_id = ? AND name = ?', schoolId, clean);
  return row!.id;
}

/** Adds roster entries and one invite each. Re-adding a name already in the class is a no-op. */
export async function addStudents(db: D1Database, schoolId: number, classId: number, names: string[]) {
  const existing = await many<{ name: string }>(
    db, `SELECT s.name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ?`, classId,
  );
  const taken = new Set(existing.map((r) => r.name.toLowerCase()));
  const fresh: string[] = [];
  for (const raw of names.slice(0, 60)) {
    const name = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!name || taken.has(name.toLowerCase())) continue;
    taken.add(name.toLowerCase());
    fresh.push(name);
  }
  if (!fresh.length) return [];

  // Batched: a class of 60 costs the same few round trips as a class of 2.
  const now = nowIso();
  const inserted = await db.batch<{ id: number }>(
    fresh.map((name) => db.prepare(`INSERT INTO students (school_id, name, created_at) VALUES (?,?,?) RETURNING id`).bind(schoolId, name, now)),
  );
  const added = fresh.map((name, i) => ({ name, code: newCode(), studentId: inserted[i].results[0].id }));
  await db.batch([
    ...added.map((a) => db.prepare(`INSERT INTO enrolments (student_id, class_id, started_at) VALUES (?,?,?)`).bind(a.studentId, classId, now)),
    ...added.map((a) => inviteStatement(db, a.code, { schoolId, kind: 'student', classId, studentId: a.studentId, displayName: a.name })),
    // Open class work appears for them straight away (they get the message once they join).
    db.prepare(
      `INSERT OR IGNORE INTO work (assignment_id, student_id, status, updated_at)
       SELECT a.id, e.student_id, 'assigned', ? FROM enrolments e
         JOIN assignments a ON a.class_id = e.class_id AND a.status = 'published' AND a.due_at > ? AND a.target_ids IS NULL
        WHERE e.class_id = ? AND e.active = 1`,
    ).bind(now, now, classId),
  ]);
  return added;
}

/** Lost phone or wrong person: unlink and issue a fresh code. Old codes stop working. */
export async function reinviteStudent(db: D1Database, studentId: number): Promise<string | null> {
  const s = await one<{ school_id: number; name: string; class_id: number }>(
    db,
    `SELECT s.school_id, s.name, e.class_id FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE s.id = ?`,
    studentId,
  );
  if (!s) return null;
  await run(db, `UPDATE invites SET revoked_at = ? WHERE student_id = ? AND used_at IS NULL`, nowIso(), studentId);
  await run(db, `UPDATE students SET user_id = NULL, linked_at = NULL WHERE id = ?`, studentId);
  return createInvite(db, { schoolId: s.school_id, kind: 'student', classId: s.class_id, studentId, displayName: s.name });
}

/**
 * Move within the school. History stays with the old class; unfinished old work is closed. In the new
 * section they get its earlier tasks to catch up on, except work like what they have already done, and
 * every teacher of both sections is told (see transfer.ts).
 */
export async function moveStudent(db: D1Database, studentId: number, newClassId: number, actorUserId: number): Promise<boolean> {
  const s = await one<{ school_id: number; class_id: number; name: string; class_name: string }>(
    db,
    `SELECT s.school_id, s.name, e.class_id, c.name AS class_name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1
       JOIN classes c ON c.id = e.class_id WHERE s.id = ?`,
    studentId,
  );
  const target = await one<{ school_id: number; name: string }>(db, 'SELECT school_id, name FROM classes WHERE id = ?', newClassId);
  if (!s || !target || target.school_id !== s.school_id || s.class_id === newClassId) return false;

  // What they have done is read first: it is what keeps the same work from being given twice.
  const done = await doneBefore(db, studentId);
  const at = nowIso();
  // One batch: they are never in no section, or in two.
  const [, inserted] = await db.batch<{ id: number }>([
    db.prepare(`UPDATE enrolments SET active = 0, ended_at = ? WHERE student_id = ? AND active = 1`).bind(at, studentId),
    db.prepare(`INSERT INTO enrolments (student_id, class_id, started_at) VALUES (?,?,?) RETURNING id`).bind(studentId, newClassId, at),
  ]);

  await excuseOpenWork(db, studentId, s.class_id);
  await carryForward(db, {
    studentId, name: s.name, schoolId: s.school_id, fromId: s.class_id, fromName: s.class_name, toId: newClassId, toName: target.name,
    enrolmentId: inserted.results[0].id, actorUserId, done,
  });
  return true;
}
