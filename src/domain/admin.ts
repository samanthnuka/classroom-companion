// The coordinator's people controls: who is in the school, in which section, and in what state.
//
// A student is Active (in a section), Inactive (out of every section for now; can come back) or
// Transferred (a transfer certificate was given; the record stays). Nothing is "paused": inactive
// is the one state you can undo. Deleting is for mistakes and erases the person.
// A teacher is Active or Inactive. Both states keep what they did; inactive teachers hear nothing.
//
// No table changes: whether someone is transferred, or an inactive teacher's sections, live in
// `settings` (see `transferKey` and `inactive_teacher:`), because the schema is only ever extended
// by hand (README: "New column"). Everything here takes ids that were already checked in access.ts.

import { getSetting, many, marks, nowIso, one, run, settingsWithPrefix } from '../lib/db';
import { eventStatement, record } from '../lib/log';
import { backfillStudent } from './assignments';
import { coverFlagsOf, coverKey, endCovers, findGaps, INACTIVE_PREFIX, releaseAlerts, requestsInSchool, type CoverFlag, type InactiveRecord } from './covers';
import { noticeStudents } from '../messaging/outbox';
import { ensureCoverRequests } from '../schema';
import { createInvite, inviteStatement, newCode } from './onboarding';
import type { StaffRow } from './access';
import { carryForward, doneBefore, moveKey, noticeLeft } from './transfer';
import { excuseOpenWork } from './work';

const clean = (s: string, max = 80) => s.trim().replace(/\s+/g, ' ').slice(0, max);

// ================================ students ================================

export type StudentState = 'active' | 'inactive' | 'transferred';

export interface Transfer { schoolId: number; on: string; note: string | null; className: string | null }
export const transferKey = (studentId: number) => `transferred:${studentId}`;

interface Facts { school_id: number; name: string; class_id: number | null; class_name: string | null; enrolment_id: number | null }

const factsOf = (db: D1Database, studentId: number) =>
  one<Facts>(
    db,
    `SELECT s.school_id, s.name, e.class_id, c.name AS class_name, e.id AS enrolment_id FROM students s
       LEFT JOIN enrolments e ON e.student_id = s.id AND e.active = 1 LEFT JOIN classes c ON c.id = e.class_id WHERE s.id = ?`,
    studentId,
  );

/** Out of every section, for now. What they still owed is no longer owed; coming back restores it. */
export async function inactivateStudent(db: D1Database, studentId: number, actorUserId: number): Promise<'ok' | 'not_active'> {
  const s = await factsOf(db, studentId);
  if (!s || s.class_id == null) return 'not_active';
  await run(db, `UPDATE enrolments SET active = 0, ended_at = ? WHERE student_id = ? AND active = 1`, nowIso(), studentId);
  await excuseOpenWork(db, studentId);
  await noticeLeft(db, { studentId, name: s.name, schoolId: s.school_id, classId: s.class_id, className: s.class_name ?? '', enrolmentId: s.enrolment_id!, why: 'inactive' });
  await record(db, { type: 'student_inactivated', schoolId: s.school_id, classId: s.class_id, studentId, actorUserId, detail: `${s.name} (${s.class_name})` });
  return 'ok';
}

/** Back in a section the coordinator chooses, from inactive or from transferred. */
export async function activateStudent(
  db: D1Database, studentId: number, classId: number, actorUserId: number,
): Promise<{ result: 'ok' | 'already' | 'invalid'; code?: string | null }> {
  const s = await factsOf(db, studentId);
  const target = await one<{ school_id: number; name: string }>(db, 'SELECT school_id, name FROM classes WHERE id = ?', classId);
  if (!s || !target || target.school_id !== s.school_id) return { result: 'invalid' };
  if (s.class_id != null) return { result: 'already' };

  // What they did before, and the section they were last in: read first, they are what the catch-up below is judged against.
  const [done, last] = await Promise.all([
    doneBefore(db, studentId),
    one<{ class_id: number; name: string }>(db, `SELECT e.class_id, c.name FROM enrolments e JOIN classes c ON c.id = e.class_id WHERE e.student_id = ? ORDER BY e.id DESC LIMIT 1`, studentId),
  ]);
  const [added] = await db.batch([
    // The condition is what keeps this to one active section however many times it is tapped.
    db.prepare(`INSERT INTO enrolments (student_id, class_id, started_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM enrolments WHERE student_id = ? AND active = 1)`)
      .bind(studentId, classId, nowIso(), studentId),
    db.prepare('DELETE FROM settings WHERE key = ?').bind(transferKey(studentId)),
  ]);
  if (!added.meta.changes) return { result: 'already' };
  await backfillStudent(db, studentId);
  // Back after being inactive or given a transfer certificate: like a student who moves in, they get what the section did meanwhile
  // to catch up on (except work like what they already did), and their teachers are told.
  await carryForward(db, {
    returned: true, studentId, name: s.name, schoolId: s.school_id, fromId: last?.class_id ?? classId, fromName: last?.name ?? target.name,
    toId: classId, toName: target.name, enrolmentId: Number(added.meta.last_row_id), actorUserId, done,
  });

  // Someone who never joined (or whose code was cancelled with the transfer) needs a code to join with.
  let code: string | null = null;
  const kid = await one<{ user_id: number | null }>(db, 'SELECT user_id FROM students WHERE id = ?', studentId);
  if (kid && kid.user_id == null) {
    const open = await one<{ code: string }>(
      db, `SELECT code FROM invites WHERE student_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? LIMIT 1`, studentId, nowIso());
    code = open?.code ?? (await createInvite(db, { schoolId: s.school_id, kind: 'student', classId, studentId, displayName: s.name }));
  }
  await record(db, { type: 'student_activated', schoolId: s.school_id, classId, studentId, actorUserId, detail: `${s.name} (${target.name})` });
  return { result: 'ok', code };
}

/** A transfer certificate was given. Like inactive, but for good: the invite code stops working too. */
export async function transferStudent(
  db: D1Database, studentId: number, input: { on: string; note?: string | null }, actorUserId: number,
): Promise<'ok' | 'already'> {
  const s = await factsOf(db, studentId);
  if (!s || (await getSetting(db, transferKey(studentId)))) return 'already';
  const last = s.class_name
    ?? (await one<{ name: string }>(db, `SELECT c.name FROM enrolments e JOIN classes c ON c.id = e.class_id WHERE e.student_id = ? ORDER BY e.id DESC LIMIT 1`, studentId))?.name
    ?? null;
  const note = clean(input.note ?? '', 120) || null;
  const now = nowIso();
  await db.batch([
    db.prepare(`UPDATE enrolments SET active = 0, ended_at = ? WHERE student_id = ? AND active = 1`).bind(now, studentId),
    db.prepare(`UPDATE invites SET revoked_at = ? WHERE student_id = ? AND used_at IS NULL AND revoked_at IS NULL`).bind(now, studentId),
    db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`)
      .bind(transferKey(studentId), JSON.stringify({ schoolId: s.school_id, on: input.on, note, className: last } satisfies Transfer)),
  ]);
  await excuseOpenWork(db, studentId);
  if (s.class_id != null) await noticeLeft(db, { studentId, name: s.name, schoolId: s.school_id, classId: s.class_id, className: s.class_name ?? '', enrolmentId: s.enrolment_id!, why: 'transferred' });
  await record(db, { type: 'student_transferred', schoolId: s.school_id, classId: s.class_id, studentId, actorUserId, detail: `${s.name}${last ? ` (${last})` : ''}${note ? ` · ${note}` : ''}` });
  return 'ok';
}

/**
 * Erases the student and everything that is only about them: their work, answers, feedback and
 * messages. One batch, children before parents (the database enforces foreign keys), so it happens
 * entirely or not at all. What stays is one line in Activity that it was done, with no student link.
 */
export async function deleteStudent(db: D1Database, studentId: number, actorUserId: number): Promise<boolean> {
  const s = await factsOf(db, studentId);
  if (!s) return false;
  const theirs = '(SELECT id FROM work WHERE student_id = ?)';
  await db.batch([
    db.prepare(`DELETE FROM submissions WHERE work_id IN ${theirs}`).bind(studentId),
    db.prepare(`DELETE FROM feedback WHERE work_id IN ${theirs}`).bind(studentId),
    db.prepare(`DELETE FROM reminders WHERE work_id IN ${theirs}`).bind(studentId),
    db.prepare(`DELETE FROM outbox WHERE student_id = ? OR work_id IN ${theirs}`).bind(studentId, studentId),
    db.prepare('DELETE FROM events WHERE student_id = ?').bind(studentId),
    db.prepare('DELETE FROM work WHERE student_id = ?').bind(studentId),
    db.prepare('DELETE FROM invites WHERE student_id = ?').bind(studentId),
    db.prepare('DELETE FROM enrolments WHERE student_id = ?').bind(studentId),
    db.prepare('UPDATE users SET acting_as = NULL WHERE acting_as = ?').bind(`student:${studentId}`),
    db.prepare('DELETE FROM settings WHERE key IN (?, ?)').bind(transferKey(studentId), moveKey(studentId)),
    db.prepare('DELETE FROM students WHERE id = ?').bind(studentId),
    eventStatement(db, { type: 'student_deleted', schoolId: s.school_id, classId: s.class_id, actorUserId, detail: `${s.name}${s.class_name ? ` (${s.class_name})` : ''}` }),
  ]);
  return true;
}

// ================================ teachers ================================

/** One teacher as the coordinator sees them: a Telegram account under one name, with every section and subject. */
export interface Teacher {
  schoolId: number;
  userId: number;
  name: string;
  grants: { staffId?: number; classId: number; className: string; subject: string | null; cover: boolean }[];
  /** Set for a teacher who is inactive: the key their sections are kept under. */
  inactiveKey?: string;
}

export { INACTIVE_PREFIX, type InactiveRecord };

/** Everything this teacher holds today, found from any one of their grants. */
export async function loadTeacher(db: D1Database, row: StaffRow): Promise<Teacher> {
  const grants = await many<{ id: number; class_id: number; class_name: string; subject: string | null }>(
    db,
    `SELECT g.id, g.class_id, c.name AS class_name, g.subject FROM staff g JOIN classes c ON c.id = g.class_id
      WHERE g.school_id = ? AND g.user_id = ? AND g.role = 'teacher' AND g.display_name = ? ORDER BY c.name, g.subject`,
    row.school_id, row.user_id, row.display_name,
  );
  const covers = new Set((await settingsWithPrefix(db, 'cover:')).map((f) => f.key));
  return {
    schoolId: row.school_id, userId: row.user_id, name: row.display_name,
    grants: grants.map((g) => ({
      staffId: g.id, classId: g.class_id, className: g.class_name, subject: g.subject,
      cover: !!g.subject && covers.has(coverKey(g.class_id, g.subject, row.user_id)),
    })),
  };
}

export async function loadInactiveTeacher(db: D1Database, key: string, rec: InactiveRecord): Promise<Teacher> {
  const ids = [...new Set(rec.grants.map((g) => g.classId))];
  const names = ids.length ? await many<{ id: number; name: string }>(db, `SELECT id, name FROM classes WHERE id IN (${marks(ids.length)})`, ...ids) : [];
  const nameOf = new Map(names.map((c) => [c.id, c.name]));
  return {
    schoolId: rec.schoolId, userId: rec.userId, name: rec.name, inactiveKey: key,
    grants: rec.grants.map((g) => ({ classId: g.classId, className: nameOf.get(g.classId) ?? '', subject: g.subject, cover: false })),
  };
}

type Invites = { code: string; classId: number; className: string; subject: string | null }[];

/** Who may not be invited for these sections and subjects right now, as a sentence, or null. */
async function inviteClash(db: D1Database, grants: { classId: number; subject: string | null }[], ignoreName?: string): Promise<string | null> {
  for (const g of grants) {
    const waiting = await one<{ class_name: string; display_name: string }>(
      db,
      `SELECT c.name AS class_name, i.display_name FROM invites i JOIN classes c ON c.id = i.class_id
        WHERE i.kind = 'teacher' AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? AND i.class_id = ?
          AND lower(IFNULL(i.subject, '')) = lower(?) ${ignoreName ? 'AND i.display_name <> ?' : ''} LIMIT 1`,
      nowIso(), g.classId, g.subject ?? '', ...(ignoreName ? [ignoreName] : []),
    );
    if (waiting) return `${g.subject ?? 'A teacher'} in ${waiting.class_name} already has an invite waiting for ${waiting.display_name}. Cancel that first.`;
  }
  return null;
}

/** Invites for a new teacher, one code per section made together: tapping any of them joins every section (see teacherSections). */
export async function addTeacher(
  db: D1Database, schoolId: number, rawName: string, rawSubject: string, classIds: number[], actorUserId: number,
): Promise<{ ok: true; invites: Invites } | { ok: false; error: string }> {
  const name = clean(rawName);
  const subject = clean(rawSubject, 40);
  const ids = [...new Set(classIds)];
  if (!name || !subject || !ids.length) return { ok: false, error: 'Give a name, a subject and at least one section.' };
  const classes = await many<{ id: number; name: string }>(
    db, `SELECT id, name FROM classes WHERE school_id = ? AND id IN (${marks(ids.length)}) ORDER BY name`, schoolId, ...ids);
  if (classes.length !== ids.length) return { ok: false, error: 'Pick sections of this school.' };

  const held = await one<{ class_name: string; display_name: string }>(
    db,
    `SELECT c.name AS class_name, g.display_name FROM staff g JOIN classes c ON c.id = g.class_id
      WHERE g.role = 'teacher' AND g.class_id IN (${marks(ids.length)}) AND lower(g.subject) = lower(?) LIMIT 1`,
    ...ids, subject,
  );
  if (held) return { ok: false, error: `${subject} in ${held.class_name} is already taught by ${held.display_name}. Use Replace for that teacher.` };
  const clash = await inviteClash(db, classes.map((c) => ({ classId: c.id, subject })));
  if (clash) return { ok: false, error: clash };

  const invites = classes.map((c) => ({ code: newCode(), classId: c.id, className: c.name, subject }));
  await db.batch([
    ...invites.map((i) => inviteStatement(db, i.code, { schoolId, kind: 'teacher', classId: i.classId, subject, displayName: name })),
    eventStatement(db, { type: 'teacher_invited', schoolId, actorUserId, detail: `${name} · ${subject} · ${classes.map((c) => c.name).join(', ')}` }),
  ]);
  return { ok: true, invites };
}

/** What taking a teacher's place in the school's books costs: their grants, covers, invites and chat persona. */
function removal(db: D1Database, t: Teacher): D1PreparedStatement[] {
  const when = nowIso();
  return [
    // A section they were only covering has nobody again, and its students are told.
    ...t.grants.filter((g) => g.cover && g.subject).map((g) =>
      noticeStudents(db, t.schoolId, g.classId, 'cover_end', `coverend:${coverKey(g.classId, g.subject!, t.userId)}:${when}`, { className: g.className, subject: g.subject, cover: t.name, how: 'ended' })),
    t.inactiveKey
      ? db.prepare('DELETE FROM settings WHERE key = ?').bind(t.inactiveKey)
      : db.prepare(`DELETE FROM staff WHERE school_id = ? AND user_id = ? AND role = 'teacher' AND display_name = ?`).bind(t.schoolId, t.userId, t.name),
    ...coverFlagsOf(t.grants, t.userId).map((key) => db.prepare('DELETE FROM settings WHERE key = ?').bind(key)),
    db.prepare(`UPDATE invites SET revoked_at = ? WHERE school_id = ? AND kind = 'teacher' AND display_name = ? AND used_at IS NULL AND revoked_at IS NULL`).bind(nowIso(), t.schoolId, t.name),
    db.prepare(`UPDATE users SET acting_as = 'staff' WHERE id = ? AND acting_as = ?`).bind(t.userId, `teacher:${t.name}`),
  ];
}

/**
 * Someone new takes over. The old teacher stops at once; the new one joins, with one tap, to every section.
 * Until they do the subject has no teacher, and the tasks and alerts are theirs the moment they join.
 */
export async function replaceTeacher(
  db: D1Database, t: Teacher, rawName: string, actorUserId: number,
): Promise<{ ok: true; invites: Invites } | { ok: false; error: string }> {
  const name = clean(rawName);
  const sections = t.grants.filter((g) => !g.cover);
  if (!name) return { ok: false, error: 'Give the new teacher’s name.' };
  if (!sections.length) return { ok: false, error: 'This teacher only covers another section. End the cover instead.' };
  const clash = await inviteClash(db, sections, t.name);
  if (clash) return { ok: false, error: clash };

  const invites = sections.map((g) => ({ code: newCode(), classId: g.classId, className: g.className, subject: g.subject }));
  await db.batch([
    ...removal(db, t),
    ...invites.map((i) => inviteStatement(db, i.code, { schoolId: t.schoolId, kind: 'teacher', classId: i.classId, subject: i.subject, displayName: name })),
    eventStatement(db, { type: 'teacher_replaced', schoolId: t.schoolId, actorUserId, detail: `${t.name} → ${name} · ${[...new Set(sections.map((g) => g.subject).filter(Boolean))].join(', ')} · ${sections.map((g) => g.className).join(', ')}` }),
  ]);
  return { ok: true, invites };
}

/** Out of every section, for now. Their sections are kept so that Make active puts them back. */
export async function inactivateTeacher(db: D1Database, t: Teacher, actorUserId: number, backOn: string | null = null): Promise<'ok' | 'only_covers'> {
  const sections = t.grants.filter((g) => !g.cover);
  if (!sections.length) return 'only_covers';
  const rec: InactiveRecord = {
    schoolId: t.schoolId, userId: t.userId, name: t.name, on: nowIso(),
    grants: sections.map((g) => ({ classId: g.classId, subject: g.subject })),
    ...(backOn ? { backOn } : {}),
  };
  await db.batch([
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').bind(`${INACTIVE_PREFIX}${crypto.randomUUID()}`, JSON.stringify(rec)),
    ...removal(db, t),
    eventStatement(db, { type: 'teacher_inactivated', schoolId: t.schoolId, actorUserId, detail: `${t.name} · ${sections.map((g) => `${g.subject ?? 'all'} ${g.className}`).join(', ')}${backOn ? ` · expected back ${backOn}` : ''}` }),
  ]);
  return 'ok';
}

/** Back in the sections they had. A cover that was standing in for them is over. */
export async function activateTeacher(db: D1Database, t: Teacher, actorUserId: number): Promise<number> {
  const now = nowIso();
  // Whoever was standing in for them stops first, so that their own place is free to take.
  for (const g of t.grants) await endCovers(db, g.classId, g.subject, { how: 'returned', name: t.name });
  const results = await db.batch([
    ...t.grants.map((g) =>
      db.prepare(
        `INSERT OR IGNORE INTO staff (school_id, user_id, role, class_id, subject, display_name, created_at)
         SELECT c.school_id, ?, 'teacher', c.id, ?, ?, ? FROM classes c WHERE c.id = ? AND c.school_id = ?`,
      ).bind(t.userId, g.subject, t.name, now, g.classId, t.schoolId)),
    ...t.grants.filter((g) => g.subject).map((g) => releaseAlerts(db, g.classId, g.subject!)),
    db.prepare('DELETE FROM settings WHERE key = ?').bind(t.inactiveKey!),
    eventStatement(db, { type: 'teacher_activated', schoolId: t.schoolId, actorUserId, detail: `${t.name} · ${t.grants.map((g) => `${g.subject ?? 'all'} ${g.className}`).join(', ')}` }),
  ]);
  return results.slice(0, t.grants.length).reduce((n, r) => n + r.meta.changes, 0);
}

/** Gone from the school's books. What they set for students stays, and goes to whoever teaches the subject next. */
export async function deleteTeacher(db: D1Database, t: Teacher, actorUserId: number) {
  await db.batch([
    ...removal(db, t),
    eventStatement(db, { type: 'teacher_deleted', schoolId: t.schoolId, actorUserId, detail: `${t.name} · ${t.grants.map((g) => `${g.subject ?? 'all'} ${g.className}`).join(', ')}` }),
  ]);
}

/** Cancels an invite nobody has used yet. */
export async function cancelInvite(db: D1Database, code: string, schoolId: number, name: string, actorUserId: number): Promise<boolean> {
  const done = await run(db, `UPDATE invites SET revoked_at = ? WHERE code = ? AND used_at IS NULL AND revoked_at IS NULL`, nowIso(), code);
  if (done) await record(db, { type: 'invite_revoked', schoolId, actorUserId, detail: name });
  return done > 0;
}

// ================================ names ================================
//
// A spelling mistake is fixed where the person is kept, and in the few places that only copy the name. A teacher is found
// by name (their sections, the phone that shows one of several teachers, the invites still waiting, who a cover was asked
// of), so all of those change together, or the teacher would split in two and lose what depends on one name
// (the Both button, for one). The audit trail (the events table) keeps old → new. Messages already waiting to go keep the
// old spelling. The coordinator corrects other people's names and, separately, her own.

const NAME_MAX = 80;

export type RenameResult = { ok: true; name: string; changed: boolean } | { ok: false; error: string };

/** A name as it is kept: one space between words, at most 80 characters, at least one letter, nothing that cannot be printed. */
export function checkedName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, error: 'Write the name.' };
  if ([...name].length > NAME_MAX) return { ok: false, error: `Keep the name to ${NAME_MAX} characters.` };
  // Controls, and the marks that make text run backwards on the screen.
  if (/[\p{Cc}‪-‮⁦-⁩]/u.test(name)) return { ok: false, error: 'That name has a character that cannot be used.' };
  if (!/\p{L}/u.test(name)) return { ok: false, error: 'A name needs letters in it.' };
  return { ok: true, name };
}

/** The same student under a better name. Their invite shows it too, so "You are joining as …" is right. */
export async function renameStudent(db: D1Database, studentId: number, rawName: string, actorUserId: number): Promise<RenameResult> {
  const checked = checkedName(rawName);
  if (!checked.ok) return checked;
  const s = await factsOf(db, studentId);
  if (!s) return { ok: false, error: 'This student is no longer in the school.' };
  const to = checked.name;
  if (to === s.name) return { ok: true, name: to, changed: false };
  if (s.class_id != null) {
    // Adding students counts the same name in one section as the same child, so a rename may not make two of them.
    const others = await many<{ name: string }>(
      db, `SELECT s.name FROM students s JOIN enrolments e ON e.student_id = s.id AND e.active = 1 WHERE e.class_id = ? AND s.id <> ?`, s.class_id, studentId);
    if (others.some((o) => o.name.toLowerCase() === to.toLowerCase())) return { ok: false, error: `${s.class_name} already has a student called ${to}.` };
  }
  await db.batch([
    db.prepare('UPDATE students SET name = ? WHERE id = ?').bind(to, studentId),
    db.prepare('UPDATE invites SET display_name = ? WHERE student_id = ?').bind(to, studentId),
    eventStatement(db, { type: 'student_renamed', schoolId: s.school_id, classId: s.class_id, studentId, actorUserId, detail: `${s.name} → ${to}` }),
  ]);
  return { ok: true, name: to, changed: true };
}

/** Everyone who holds a staff name in this school: teachers, coordinators, teachers made inactive, and invites still waiting. */
async function staffNames(db: D1Database, schoolId: number): Promise<string[]> {
  const [staff, invited, away] = await Promise.all([
    many<{ n: string }>(db, 'SELECT DISTINCT display_name AS n FROM staff WHERE school_id = ?', schoolId),
    many<{ n: string }>(
      db, `SELECT DISTINCT display_name AS n FROM invites WHERE school_id = ? AND kind IN ('teacher', 'coordinator') AND used_at IS NULL AND revoked_at IS NULL`, schoolId),
    settingsWithPrefix(db, INACTIVE_PREFIX),
  ]);
  const inactive = away.flatMap((r) => {
    try { const rec = JSON.parse(r.value) as InactiveRecord; return rec.schoolId === schoolId ? [rec.name] : []; } catch { return []; }
  });
  return [...staff.map((r) => r.n), ...invited.map((r) => r.n), ...inactive];
}

/** A teacher who is active, inactive, or only invited (`userId` is null: nobody has joined under the name yet). */
export interface NamedTeacher { schoolId: number; userId: number | null; name: string; grants: { classId: number; subject: string | null }[]; inactiveKey?: string }

/**
 * The same teacher under a better name, everywhere the name is the key. Two people in a school do not share a name (a
 * case-only change to their own is fine), because a name is how a teacher is told apart from another.
 */
export async function renameTeacher(db: D1Database, t: NamedTeacher, rawName: string, actorUserId: number): Promise<RenameResult> {
  const checked = checkedName(rawName);
  if (!checked.ok) return checked;
  const from = t.name;
  const to = checked.name;
  if (to === from) return { ok: true, name: to, changed: false };
  const twin = (await staffNames(db, t.schoolId)).find((n) => n.toLowerCase() === to.toLowerCase() && n.toLowerCase() !== from.toLowerCase());
  if (twin) return { ok: false, error: `Someone in this school is already called ${twin}. Add an initial or a middle name to tell them apart.` };

  const uid = t.userId;
  await ensureCoverRequests(db);
  const inName = (key: string) => db.prepare(`UPDATE settings SET value = json_set(value, '$.name', ?) WHERE key = ? AND json_valid(value)`).bind(to, key);
  await db.batch([
    ...(uid == null ? [] : t.inactiveKey
      // Made inactive: the name sits in the note their sections are kept under.
      ? [inName(t.inactiveKey)]
      : [
        db.prepare(`UPDATE staff SET display_name = ? WHERE school_id = ? AND user_id = ? AND role = 'teacher' AND display_name = ?`).bind(to, t.schoolId, uid, from),
        // A phone that shows one of several teachers remembers which, by name.
        db.prepare('UPDATE users SET acting_as = ? WHERE id = ? AND acting_as = ?').bind(`teacher:${to}`, uid, `teacher:${from}`),
        ...coverFlagsOf(t.grants, uid).map(inName),
      ]),
    db.prepare(`UPDATE invites SET display_name = ? WHERE school_id = ? AND kind = 'teacher' AND display_name = ? AND (used_by IS NULL OR used_by = ?)`).bind(to, t.schoolId, from, uid ?? 0),
    db.prepare('UPDATE cover_requests SET teacher_name = ? WHERE school_id = ? AND teacher_name = ? AND user_id = ?').bind(to, t.schoolId, from, uid ?? 0),
    db.prepare('UPDATE cover_requests SET absent_name = ? WHERE school_id = ? AND absent_name = ?').bind(to, t.schoolId, from),
    db.prepare('UPDATE cover_requests SET incoming_name = ? WHERE school_id = ? AND incoming_name = ?').bind(to, t.schoolId, from),
    eventStatement(db, { type: 'teacher_renamed', schoolId: t.schoolId, actorUserId, detail: `${from} → ${to}` }),
  ]);
  return { ok: true, name: to, changed: true };
}

/**
 * The coordinator's own name, as a teacher she asks to cover a subject sees it. Only she can change it, and only hers: there is
 * no one else to name here, so nothing but the school and her own account comes in. (The cover question reads her name from here
 * when it is shown, so it follows; one already sent keeps the old spelling.)
 */
export async function renameCoordinator(db: D1Database, schoolId: number, userId: number, rawName: string): Promise<RenameResult> {
  const checked = checkedName(rawName);
  if (!checked.ok) return checked;
  const to = checked.name;
  const mine = await many<{ display_name: string }>(db, `SELECT display_name FROM staff WHERE school_id = ? AND user_id = ? AND role = 'coordinator'`, schoolId, userId);
  if (!mine.length) return { ok: false, error: 'You are not a coordinator of this school.' };
  const from = mine[0].display_name;
  if (mine.every((r) => r.display_name === to)) return { ok: true, name: to, changed: false };
  // Another person here, or an invite still waiting, may not hold the same name; her own, in other capitals, is hers to change.
  const own = new Set(mine.map((r) => r.display_name.toLowerCase()));
  const twin = (await staffNames(db, schoolId)).find((n) => n.toLowerCase() === to.toLowerCase() && !own.has(n.toLowerCase()));
  if (twin) return { ok: false, error: `Someone in this school is already called ${twin}. Add an initial or a middle name to tell you apart.` };
  await db.batch([
    db.prepare(`UPDATE staff SET display_name = ? WHERE school_id = ? AND user_id = ? AND role = 'coordinator'`).bind(to, schoolId, userId),
    db.prepare(`UPDATE invites SET display_name = ? WHERE school_id = ? AND kind = 'coordinator' AND used_by = ?`).bind(to, schoolId, userId),
    eventStatement(db, { type: 'coordinator_renamed', schoolId, actorUserId: userId, detail: `${from} → ${to}` }),
  ]);
  return { ok: true, name: to, changed: true };
}

// ================================ the screen ================================

export async function peopleOverview(db: D1Database, schoolId: number, link: (code: string) => string) {
  const now = nowIso();
  const [classes, staff, invites, students, inactive, transfers, covers, gaps, asked] = await Promise.all([
    many<{ id: number; name: string; students: number }>(
      db,
      `SELECT c.id, c.name, (SELECT COUNT(*) FROM enrolments e WHERE e.class_id = c.id AND e.active = 1) AS students
         FROM classes c WHERE c.school_id = ? ORDER BY c.name`, schoolId),
    many<{ id: number; user_id: number; display_name: string; class_id: number; class_name: string; subject: string | null }>(
      db,
      `SELECT g.id, g.user_id, g.display_name, g.class_id, c.name AS class_name, g.subject FROM staff g JOIN classes c ON c.id = g.class_id
        WHERE g.school_id = ? AND g.role = 'teacher' ORDER BY g.display_name, c.name, g.subject`, schoolId),
    many<{ code: string; display_name: string; subject: string | null; class_name: string | null }>(
      db,
      `SELECT i.code, i.display_name, i.subject, c.name AS class_name FROM invites i LEFT JOIN classes c ON c.id = i.class_id
        WHERE i.school_id = ? AND i.kind = 'teacher' AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY i.created_at`, schoolId, now),
    many<{ id: number; name: string; user_id: number | null; class_id: number | null; class_name: string | null; code: string | null }>(
      db,
      `SELECT s.id, s.name, s.user_id, e.class_id, c.name AS class_name,
              (SELECT code FROM invites i WHERE i.student_id = s.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY i.created_at DESC LIMIT 1) AS code
         FROM students s LEFT JOIN enrolments e ON e.student_id = s.id AND e.active = 1 LEFT JOIN classes c ON c.id = e.class_id
        WHERE s.school_id = ? ORDER BY s.name`, now, schoolId),
    settingsWithPrefix(db, INACTIVE_PREFIX),
    settingsWithPrefix(db, 'transferred:'),
    settingsWithPrefix(db, 'cover:'),
    findGaps(db, schoolId),
    requestsInSchool(db, schoolId),
  ]);
  // The last day a pending question asked for is only looked up when there is a question.
  const untils = asked.some((r) => r.status === 'pending')
    ? new Map((await settingsWithPrefix(db, 'coveruntil:')).map((r) => [r.key, r.value]))
    : new Map<string, string>();

  const subjectOf = (s: string | null) => (s ?? '').toLowerCase();
  const away = inactive
    .map((r) => ({ key: r.key.slice(INACTIVE_PREFIX.length), rec: JSON.parse(r.value) as InactiveRecord }))
    .filter((r) => r.rec.schoolId === schoolId);
  const awayIn = (classId: number, subject: string) =>
    away.find((a) => a.rec.grants.some((g) => g.classId === classId && subjectOf(g.subject) === subjectOf(subject)))?.rec.name ?? null;

  const coverFlags = new Map(covers.map((f) => [f.key, JSON.parse(f.value) as CoverFlag]));
  const teachers = new Map<string, {
    id: number; userId: number; name: string;
    /** For a cover: whose subject it is while they stand in (away), and who has been invited to take it on (incoming), so the row can say what ends it. */
    grants: { staffId: number; classId: number; className: string; subject: string | null; cover: boolean; until: string | null; absent: string | null; incoming: string | null }[];
  }>();
  for (const g of staff) {
    const key = `${g.user_id}|${g.display_name}`;
    const t = teachers.get(key) ?? { id: g.id, userId: g.user_id, name: g.display_name, grants: [] };
    const flag = g.subject ? coverFlags.get(coverKey(g.class_id, g.subject, g.user_id)) : undefined;
    t.grants.push({
      staffId: g.id, classId: g.class_id, className: g.class_name, subject: g.subject, cover: !!flag, until: flag?.until ?? null,
      absent: flag ? awayIn(g.class_id, g.subject!) : null,
      incoming: flag ? invites.find((i) => i.class_name === g.class_name && subjectOf(i.subject) === subjectOf(g.subject))?.display_name ?? null : null,
    });
    teachers.set(key, t);
  }

  const moved = new Map(transfers.map((r) => [Number(r.key.slice('transferred:'.length)), JSON.parse(r.value) as Transfer]));

  // A teacher who is away leaves a gap even when no task is open yet, so the coordinator can line cover up in advance.
  const known = new Set(gaps.map((g) => `${g.classId}|${subjectOf(g.subject)}`));
  const idle = away.flatMap((a) => a.rec.grants
    .filter((g) => g.subject && !known.has(`${g.classId}|${subjectOf(g.subject)}`) && !staff.some((t) => t.class_id === g.classId && subjectOf(t.subject) === subjectOf(g.subject)))
    .map((g) => ({ classId: g.classId, className: classes.find((c) => c.id === g.classId)?.name ?? '', subject: g.subject!, tasks: 0, waiting: 0 })));

  return {
    classes: classes.map((c) => ({ classId: c.id, name: c.name, students: c.students })),
    teachers: [...teachers.values()].map((t) => ({ ...t, covering: t.grants.some((g) => g.cover) })),
    inactiveTeachers: away.map((r) => ({
      key: r.key, name: r.rec.name, since: r.rec.on, backOn: r.rec.backOn ?? null,
      grants: r.rec.grants.map((g) => ({ classId: g.classId, className: classes.find((c) => c.id === g.classId)?.name ?? '', subject: g.subject })),
    })),
    teacherInvites: invites.map((i) => ({ code: i.code, name: i.display_name, subject: i.subject, className: i.class_name, link: link(i.code) })),
    // Subjects nobody teaches, who could cover each (same subject, another section), and the question already put to someone.
    gaps: [...gaps, ...idle].sort((x, y) => x.className.localeCompare(y.className) || x.subject.localeCompare(y.subject)).map((g) => {
      const here = asked.filter((r) => r.classId === g.classId && subjectOf(r.subject) === subjectOf(g.subject));
      const waiting = here.filter((r) => r.status === 'pending').pop();
      const no = here.filter((r) => r.status === 'declined').pop();
      return {
        ...g,
        away: awayIn(g.classId, g.subject),
        request: waiting ? { id: waiting.id, teacherName: waiting.teacherName, at: waiting.at, until: untils.get(`coveruntil:${waiting.id}`) ?? null } : null,
        declined: !waiting && no ? { teacherName: no.teacherName, at: no.at } : null,
        candidates: [...new Map(staff
          .filter((t) => subjectOf(t.subject) === subjectOf(g.subject) && t.class_id !== g.classId)
          .map((t) => [`${t.user_id}|${t.display_name}`, { staffId: t.id, name: t.display_name, className: t.class_name }])).values()],
      };
    }),
    students: students.map((s) => {
      const state: StudentState = s.class_id != null ? 'active' : moved.has(s.id) ? 'transferred' : 'inactive';
      const t = moved.get(s.id);
      return {
        studentId: s.id, name: s.name, state, classId: s.class_id, className: s.class_name, linked: s.user_id != null,
        code: state === 'active' && s.user_id == null ? s.code : null,
        link: state === 'active' && s.user_id == null && s.code ? link(s.code) : null,
        transfer: t ? { on: t.on, note: t.note, className: t.className } : null,
      };
    }),
  };
}

