// A subject nobody teaches in a section (its teacher left, or was made inactive) and what happens then.
//
// What its students say is not sent to the coordinator, and not to anyone else on its own: it waits.
// The coordinator can ASK the teacher of the same subject in ANOTHER section to cover it. That is a
// request, not a grant: nothing moves until that teacher accepts it, in the app (a pop-up they cannot
// get past) or in the bot (two buttons). On accepting they get an ordinary teaching grant for that
// class and subject, plus a flag in `settings` so the app can show it as a cover and end it; the
// section's tasks and alerts become theirs from that moment; and the section's students are told who
// has the subject until their own teacher is back. The cover ends by itself when a teacher of that
// subject joins the section or comes back, and the students are told that too.

import { getSetting, many, nowIso, one, run, settingsWithPrefix } from '../lib/db';
import { eventStatement } from '../lib/log';
import { ASAP, enqueueStatement, noticeStudents } from '../messaging/outbox';
import { ensureCoverRequests } from '../schema';
import { currentTeacherSql, type CoverRequestRow, type StaffRow } from './access';

export interface CoverFlag { schoolId: number; name: string; on: string }

/** A teacher made inactive: their sections are kept under this key until they are made active or replaced. */
export interface InactiveRecord { schoolId: number; userId: number; name: string; grants: { classId: number; subject: string | null }[]; on: string }
export const INACTIVE_PREFIX = 'inactive_teacher:';

export const coverKey = (classId: number, subject: string, userId: number) =>
  `cover:${classId}:${subject.trim().toLowerCase()}:${userId}`;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const sevenDaysAgo = () => new Date(Date.now() - 7 * 86_400_000).toISOString();

export interface Gap { classId: number; className: string; subject: string; tasks: number; waiting: number }

/**
 * Subjects with open (or just finished) tasks in a section that nobody teaches right now, and how
 * many alerts are waiting for someone to take them.
 */
export async function findGaps(db: D1Database, schoolId: number): Promise<Gap[]> {
  return many<Gap>(
    db,
    `SELECT a.class_id AS classId, c.name AS className, MIN(a.subject) AS subject, COUNT(*) AS tasks,
            (SELECT COUNT(*) FROM outbox o JOIN assignments b ON b.id = o.assignment_id
              WHERE o.kind = 'teacher_alert' AND o.status = 'pending' AND b.class_id = a.class_id AND lower(b.subject) = lower(a.subject)) AS waiting
       FROM assignments a JOIN classes c ON c.id = a.class_id
      WHERE a.school_id = ? AND a.status = 'published' AND a.subject IS NOT NULL AND a.due_at > ?
        AND ${currentTeacherSql('a')} IS NULL
      GROUP BY a.class_id, lower(a.subject)
      ORDER BY c.name, subject`,
    schoolId, sevenDaysAgo(),
  );
}

/** Alerts held for a subject in a section go out on the next flush (quiet hours still apply there). */
export const releaseAlerts = (db: D1Database, classId: number, subject: string) =>
  db.prepare(`UPDATE outbox SET not_before = ? WHERE status = 'pending' AND kind = 'teacher_alert'
                AND assignment_id IN (SELECT id FROM assignments WHERE class_id = ? AND lower(subject) = lower(?))`)
    .bind(ASAP, classId, subject);

/** What a cover hands over, for the teacher who is asked and for the coordinator who hears back. */
export async function coverScope(db: D1Database, classId: number, subject: string) {
  const row = await one<{ tasks: number; students: number; linked: number; waiting: number }>(
    db,
    `SELECT (SELECT COUNT(*) FROM assignments a WHERE a.class_id = ?1 AND lower(a.subject) = lower(?2) AND a.status = 'published' AND a.due_at > ?3) AS tasks,
            (SELECT COUNT(*) FROM enrolments e WHERE e.class_id = ?1 AND e.active = 1) AS students,
            (SELECT COUNT(*) FROM enrolments e JOIN students s ON s.id = e.student_id WHERE e.class_id = ?1 AND e.active = 1 AND s.user_id IS NOT NULL) AS linked,
            (SELECT COUNT(*) FROM outbox o JOIN assignments b ON b.id = o.assignment_id
              WHERE o.kind = 'teacher_alert' AND o.status = 'pending' AND b.class_id = ?1 AND lower(b.subject) = lower(?2)) AS waiting`,
    classId, subject, sevenDaysAgo(),
  );
  return row ?? { tasks: 0, students: 0, linked: 0, waiting: 0 };
}

/** For the words only: who is away (made inactive) and who is coming (an invite not yet used) for this subject in this section. */
export async function whoseSubject(db: D1Database, schoolId: number, classId: number, subject: string): Promise<{ absent: string | null; incoming: string | null }> {
  const [records, invite] = await Promise.all([
    settingsWithPrefix(db, INACTIVE_PREFIX),
    one<{ display_name: string }>(
      db,
      `SELECT display_name FROM invites WHERE school_id = ? AND kind = 'teacher' AND class_id = ? AND lower(subject) = lower(?)
          AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
      schoolId, classId, subject, nowIso(),
    ),
  ]);
  const away = records.map((r) => JSON.parse(r.value) as InactiveRecord)
    .find((r) => r.schoolId === schoolId && r.grants.some((g) => g.classId === classId && !!g.subject && same(g.subject, subject)));
  return { absent: away?.name ?? null, incoming: invite?.display_name ?? null };
}

// ----------------------------------------------------------- asking, and the answer ---

export type RequestResult = { ok: true; id: number; again: boolean } | { ok: false; error: 'has_teacher' | 'invalid' };

/**
 * The coordinator asks a teacher of the same subject in another section to take this section's subject.
 * The caller has already checked that the coordinator may act on this school; `from` is one of the asked
 * teacher's own grants, so the subject and the section they come from are theirs, and the subject the
 * request names has to be it. Nothing changes for anyone yet: the teacher is told, and has to accept.
 * Asking someone else takes back the question that was waiting.
 */
export async function requestCover(db: D1Database, schoolId: number, classId: number, subject: string, from: StaffRow, actorUserId: number): Promise<RequestResult> {
  await ensureCoverRequests(db);
  const cls = await one<{ school_id: number; name: string }>(db, 'SELECT school_id, name FROM classes WHERE id = ?', classId);
  // The same subject, and another section: that is the whole rule. What the request says is checked against the teacher's own grant.
  if (!cls || cls.school_id !== schoolId || from.school_id !== schoolId || !from.subject || from.class_id === classId || !same(from.subject, subject)) {
    return { ok: false, error: 'invalid' };
  }
  const holder = await one<{ id: number }>(
    db, `SELECT id FROM staff WHERE role = 'teacher' AND class_id = ? AND lower(subject) = lower(?)`, classId, from.subject);
  if (holder) return { ok: false, error: 'has_teacher' };

  // The same question again is not a new one.
  const waiting = await one<{ id: number; staff_id: number }>(
    db, `SELECT id, staff_id FROM cover_requests WHERE class_id = ? AND lower(subject) = lower(?) AND status = 'pending'`, classId, from.subject);
  if (waiting && waiting.staff_id === from.id) return { ok: true, id: waiting.id, again: true };

  const [who, scope, coordinator] = await Promise.all([
    whoseSubject(db, schoolId, classId, from.subject),
    coverScope(db, classId, from.subject),
    one<{ display_name: string }>(db, `SELECT display_name FROM staff WHERE user_id = ? AND school_id = ? AND role = 'coordinator' LIMIT 1`, actorUserId, schoolId),
  ]);
  const now = nowIso();
  const written = await db.batch<{ id: number }>([
    db.prepare(`UPDATE cover_requests SET status = 'withdrawn', decided_at = ? WHERE class_id = ? AND lower(subject) = lower(?) AND status = 'pending'`)
      .bind(now, classId, from.subject),
    db.prepare(
      `INSERT INTO cover_requests (school_id, class_id, subject, staff_id, user_id, teacher_name, absent_name, incoming_name, requested_by, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`,
    ).bind(schoolId, classId, from.subject, from.id, from.user_id, from.display_name, who.absent, who.incoming, actorUserId, now),
  ]);
  const id = written[1].results[0].id;
  await db.batch([
    enqueueStatement(db, {
      schoolId, kind: 'cover_request', userId: from.user_id, dedupeKey: `coverreq:${id}`,
      payload: { requestId: id, className: cls.name, subject: from.subject, cover: from.display_name, by: coordinator?.display_name ?? null, ...who, tasks: scope.tasks, students: scope.students },
    }),
    eventStatement(db, { type: 'cover_requested', schoolId, classId, actorUserId, detail: `${from.display_name} asked to cover ${from.subject} in ${cls.name}` }),
  ]);
  return { ok: true, id, again: false };
}

/** The grant the covering teacher still holds, when the question is still worth answering: they still teach it in their own section, and nobody holds it in this one. */
async function stillNeeded(db: D1Database, r: CoverRequestRow): Promise<StaffRow | null> {
  const grant = await one<StaffRow>(db, `SELECT id, school_id, user_id, class_id, subject, display_name FROM staff WHERE id = ? AND role = 'teacher'`, r.staff_id);
  if (!grant || grant.user_id !== r.user_id || grant.class_id === r.class_id || !grant.subject || !same(grant.subject, r.subject)) return null;
  const holder = await one<{ id: number }>(db, `SELECT id FROM staff WHERE role = 'teacher' AND class_id = ? AND lower(subject) = lower(?)`, r.class_id, r.subject);
  return holder ? null : grant;
}

export type Answer = 'ok' | 'closed' | 'not_needed';

/**
 * The asked teacher says yes. Only now do they hold the subject in the section: its tasks, alerts and
 * dashboard become theirs, what was waiting goes out, and the students and the coordinator are told.
 * The first answer wins; a second tap, or an old button, finds the question closed.
 */
export async function acceptCover(db: D1Database, r: CoverRequestRow): Promise<Answer> {
  await ensureCoverRequests(db);
  if (r.status !== 'pending') return 'closed';
  const grant = await stillNeeded(db, r);
  if (!grant) {
    await run(db, `UPDATE cover_requests SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'`, nowIso(), r.id);
    return 'not_needed';
  }
  const now = nowIso();
  if (!(await run(db, `UPDATE cover_requests SET status = 'accepted', decided_at = ? WHERE id = ? AND status = 'pending'`, now, r.id))) return 'closed';
  try {
    const [cls, scope, who] = await Promise.all([
      one<{ name: string }>(db, 'SELECT name FROM classes WHERE id = ?', r.class_id),
      coverScope(db, r.class_id, grant.subject!),
      whoseSubject(db, r.school_id, r.class_id, grant.subject!),
    ]);
    const className = cls?.name ?? '';
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO staff (school_id, user_id, role, class_id, subject, display_name, created_at) VALUES (?,?,?,?,?,?,?)`)
        .bind(r.school_id, grant.user_id, 'teacher', r.class_id, grant.subject, grant.display_name, now),
      db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`)
        .bind(coverKey(r.class_id, grant.subject!, grant.user_id), JSON.stringify({ schoolId: r.school_id, name: grant.display_name, on: now } satisfies CoverFlag)),
      // What was waiting goes out on the next flush, to the teacher who now has the subject.
      releaseAlerts(db, r.class_id, grant.subject!),
      noticeStudents(db, r.school_id, r.class_id, 'cover_start', `coverstart:${r.id}`, { className, subject: grant.subject, cover: grant.display_name, ...who }),
      enqueueStatement(db, {
        schoolId: r.school_id, kind: 'cover_reply', userId: r.requested_by, dedupeKey: `coverreply:${r.id}`,
        payload: { accepted: true, className, subject: grant.subject, cover: grant.display_name, told: scope.linked },
      }),
      eventStatement(db, { type: 'cover_accepted', schoolId: r.school_id, classId: r.class_id, actorUserId: grant.user_id, detail: `${grant.display_name} covers ${grant.subject} in ${className}` }),
    ]);
  } catch (err) {
    // Not half done: put the question back so it can be answered again.
    await run(db, `UPDATE cover_requests SET status = 'pending', decided_at = NULL WHERE id = ? AND status = 'accepted' AND decided_at = ?`, r.id, now);
    throw err;
  }
  return 'ok';
}

/** The asked teacher says they cannot. Nothing changes except that the coordinator is told, and can ask someone else. */
export async function declineCover(db: D1Database, r: CoverRequestRow): Promise<Answer> {
  await ensureCoverRequests(db);
  if (r.status !== 'pending') return 'closed';
  const now = nowIso();
  if (!(await run(db, `UPDATE cover_requests SET status = 'declined', decided_at = ? WHERE id = ? AND status = 'pending'`, now, r.id))) return 'closed';
  const cls = await one<{ name: string }>(db, 'SELECT name FROM classes WHERE id = ?', r.class_id);
  await db.batch([
    enqueueStatement(db, {
      schoolId: r.school_id, kind: 'cover_reply', userId: r.requested_by, dedupeKey: `coverreply:${r.id}`,
      payload: { accepted: false, className: cls?.name ?? '', subject: r.subject, cover: r.teacher_name },
    }),
    eventStatement(db, { type: 'cover_declined', schoolId: r.school_id, classId: r.class_id, actorUserId: r.user_id, detail: `${r.teacher_name} cannot cover ${r.subject} in ${cls?.name ?? ''}` }),
  ]);
  return 'ok';
}

/** The coordinator takes the question back (or it is no longer needed). The teacher's pop-up simply stops. */
export async function withdrawCover(db: D1Database, r: CoverRequestRow, actorUserId: number): Promise<boolean> {
  await ensureCoverRequests(db);
  if (!(await run(db, `UPDATE cover_requests SET status = 'withdrawn', decided_at = ? WHERE id = ? AND status = 'pending'`, nowIso(), r.id))) return false;
  const cls = await one<{ name: string }>(db, 'SELECT name FROM classes WHERE id = ?', r.class_id);
  await eventStatement(db, { type: 'cover_withdrawn', schoolId: r.school_id, classId: r.class_id, actorUserId, detail: `${r.teacher_name} was no longer asked to cover ${r.subject} in ${cls?.name ?? ''}` }).run();
  return true;
}

export interface PendingCover {
  id: number; className: string; subject: string; teacherName: string; absent: string | null; incoming: string | null;
  by: string | null; at: string; tasks: number; students: number; waiting: number;
}

/**
 * The questions waiting for this account to answer, oldest first. One that has stopped making sense (the
 * teacher no longer teaches that subject, or someone now holds it in the section) is not shown.
 */
export async function pendingFor(db: D1Database, userId: number): Promise<PendingCover[]> {
  await ensureCoverRequests(db);
  const rows = await many<CoverRequestRow & { class_name: string; by_name: string | null }>(
    db,
    `SELECT r.*, c.name AS class_name,
            (SELECT display_name FROM staff WHERE user_id = r.requested_by AND school_id = r.school_id AND role = 'coordinator' LIMIT 1) AS by_name
       FROM cover_requests r JOIN classes c ON c.id = r.class_id
       JOIN staff g ON g.id = r.staff_id AND g.user_id = r.user_id AND g.class_id <> r.class_id AND lower(g.subject) = lower(r.subject)
      WHERE r.user_id = ? AND r.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM staff h WHERE h.role = 'teacher' AND h.class_id = r.class_id AND lower(h.subject) = lower(r.subject))
      ORDER BY r.id LIMIT 5`,
    userId,
  );
  return Promise.all(rows.map(async (r) => {
    const scope = await coverScope(db, r.class_id, r.subject);
    return {
      id: r.id, className: r.class_name, subject: r.subject, teacherName: r.teacher_name, absent: r.absent_name, incoming: r.incoming_name,
      by: r.by_name, at: r.created_at, tasks: scope.tasks, students: scope.students, waiting: scope.waiting,
    };
  }));
}

export interface SchoolRequest { id: number; classId: number; subject: string; teacherName: string; status: 'pending' | 'declined'; at: string }

/** For the coordinator's gap cards: who has been asked and has not answered, and who said no in the last few days. */
export async function requestsInSchool(db: D1Database, schoolId: number): Promise<SchoolRequest[]> {
  await ensureCoverRequests(db);
  return many<SchoolRequest>(
    db,
    `SELECT id, class_id AS classId, subject, teacher_name AS teacherName, status, COALESCE(decided_at, created_at) AS at FROM cover_requests
      WHERE school_id = ? AND (status = 'pending' OR (status = 'declined' AND decided_at > ?)) ORDER BY id`,
    schoolId, new Date(Date.now() - 3 * 86_400_000).toISOString(),
  );
}

// ------------------------------------------------------------------- the cover ends ---

/** Who ended it, for the students' message. */
export interface Back { how: 'joined' | 'returned'; name: string }

/** Ends one cover, given the covering teacher's grant in the section being covered. False when it is not a cover. */
export async function endCover(db: D1Database, grant: StaffRow, actorUserId: number): Promise<boolean> {
  if (!grant.class_id || !grant.subject) return false;
  const key = coverKey(grant.class_id, grant.subject, grant.user_id);
  const raw = await getSetting(db, key);
  if (!raw) return false;
  const cls = await one<{ name: string }>(db, 'SELECT name FROM classes WHERE id = ?', grant.class_id);
  const flag = JSON.parse(raw) as CoverFlag;
  await db.batch([
    db.prepare('DELETE FROM staff WHERE id = ?').bind(grant.id),
    db.prepare('DELETE FROM settings WHERE key = ?').bind(key),
    noticeStudents(db, grant.school_id, grant.class_id, 'cover_end', `coverend:${key}:${flag.on}`, { className: cls?.name ?? '', subject: grant.subject, cover: grant.display_name, how: 'ended' }),
    eventStatement(db, { type: 'cover_ended', schoolId: grant.school_id, classId: grant.class_id, actorUserId, detail: `${grant.display_name} no longer covers ${grant.subject} in ${cls?.name ?? ''}` }),
  ]);
  return true;
}

/**
 * A teacher of this subject has joined the section (or come back): any cover for it is over, and its
 * students are told who their teacher is now.
 */
export async function endCovers(db: D1Database, classId: number, subject: string | null, back?: Back): Promise<number> {
  if (!subject) return 0;
  const prefix = `cover:${classId}:${subject.trim().toLowerCase()}:`;
  const covers = await settingsWithPrefix(db, prefix);
  if (!covers.length) return 0;
  const cls = await one<{ name: string }>(db, 'SELECT name FROM classes WHERE id = ?', classId);
  await db.batch(covers.flatMap((f) => {
    const flag = JSON.parse(f.value) as CoverFlag;
    return [
      db.prepare(`DELETE FROM staff WHERE school_id = ? AND user_id = ? AND role = 'teacher' AND class_id = ? AND lower(subject) = lower(?)`)
        .bind(flag.schoolId, Number(f.key.slice(prefix.length)), classId, subject),
      db.prepare('DELETE FROM settings WHERE key = ?').bind(f.key),
      noticeStudents(db, flag.schoolId, classId, 'cover_end', `coverend:${f.key}:${flag.on}`,
        { className: cls?.name ?? '', subject, cover: flag.name, how: back?.how ?? 'ended', name: back?.name ?? null }),
      eventStatement(db, { type: 'cover_ended', schoolId: flag.schoolId, classId, detail: `${flag.name} no longer covers ${subject}: a teacher joined` }),
    ];
  }));
  return covers.length;
}

/** For a teacher whose grants are going away: the cover flags that belong to them. */
export const coverFlagsOf = (grants: { classId: number; subject: string | null }[], userId: number) =>
  grants.filter((g) => g.subject).map((g) => coverKey(g.classId, g.subject!, userId));
