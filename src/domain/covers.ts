// A subject nobody teaches in a section (its teacher left, or was made inactive) and what happens then.
//
// What its students say is not sent to the coordinator, and not to anyone else on its own: it waits.
// The coordinator can approve the teacher of the same subject in ANOTHER section to cover it. That
// approval is the only way an alert reaches a teacher who does not teach the class. It is an ordinary
// teaching grant for that class and subject, plus a flag in `settings` so the app can show it as a
// cover and end it. It also ends by itself when a teacher of that subject joins the section.

import { getSetting, many, nowIso, one, settingsWithPrefix } from '../lib/db';
import { eventStatement } from '../lib/log';
import { ASAP } from '../messaging/outbox';
import { currentTeacherSql, type StaffRow } from './access';

export interface CoverFlag { schoolId: number; name: string; on: string }

export const coverKey = (classId: number, subject: string, userId: number) =>
  `cover:${classId}:${subject.trim().toLowerCase()}:${userId}`;

export interface Gap { classId: number; className: string; subject: string; tasks: number; waiting: number }

/**
 * Subjects with open (or just finished) tasks in a section that nobody teaches right now, and how
 * many alerts are waiting for someone to take them.
 */
export async function findGaps(db: D1Database, schoolId: number): Promise<Gap[]> {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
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
    schoolId, since,
  );
}

/** Alerts held for a subject in a section go out on the next flush (quiet hours still apply there). */
export const releaseAlerts = (db: D1Database, classId: number, subject: string) =>
  db.prepare(`UPDATE outbox SET not_before = ? WHERE status = 'pending' AND kind = 'teacher_alert'
                AND assignment_id IN (SELECT id FROM assignments WHERE class_id = ? AND lower(subject) = lower(?))`)
    .bind(ASAP, classId, subject);

export type CoverResult = 'ok' | 'has_teacher' | 'invalid';

/**
 * Lets a teacher of the same subject in another section take this section's alerts. The caller has
 * already checked that the coordinator may act on this school; `from` is one of the covering
 * teacher's own grants, so the subject and the section they come from are theirs, and the subject the
 * request names has to be it.
 */
export async function approveCover(db: D1Database, schoolId: number, classId: number, subject: string, from: StaffRow, actorUserId: number): Promise<CoverResult> {
  const cls = await one<{ school_id: number; name: string }>(db, 'SELECT school_id, name FROM classes WHERE id = ?', classId);
  // The same subject, and another section: that is the whole rule. What the request says is checked against the teacher's own grant.
  if (!cls || cls.school_id !== schoolId || from.school_id !== schoolId || !from.subject || from.class_id === classId
    || from.subject.trim().toLowerCase() !== subject.trim().toLowerCase()) return 'invalid';
  const holder = await one<{ id: number }>(
    db, `SELECT id FROM staff WHERE role = 'teacher' AND class_id = ? AND lower(subject) = lower(?)`, classId, from.subject);
  if (holder) return 'has_teacher';

  const now = nowIso();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO staff (school_id, user_id, role, class_id, subject, display_name, created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(schoolId, from.user_id, 'teacher', classId, from.subject, from.display_name, now),
    db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`)
      .bind(coverKey(classId, from.subject, from.user_id), JSON.stringify({ schoolId, name: from.display_name, on: now } satisfies CoverFlag)),
    // What was waiting goes out on the next flush, to the teacher who now has the subject.
    releaseAlerts(db, classId, from.subject),
    eventStatement(db, { type: 'cover_approved', schoolId, classId, actorUserId, detail: `${from.display_name} covers ${from.subject} in ${cls.name}` }),
  ]);
  return 'ok';
}

/** Ends one cover, given the covering teacher's grant in the section being covered. False when it is not a cover. */
export async function endCover(db: D1Database, grant: StaffRow, actorUserId: number): Promise<boolean> {
  if (!grant.class_id || !grant.subject) return false;
  const key = coverKey(grant.class_id, grant.subject, grant.user_id);
  if (!(await getSetting(db, key))) return false;
  const cls = await one<{ name: string }>(db, 'SELECT name FROM classes WHERE id = ?', grant.class_id);
  await db.batch([
    db.prepare('DELETE FROM staff WHERE id = ?').bind(grant.id),
    db.prepare('DELETE FROM settings WHERE key = ?').bind(key),
    eventStatement(db, { type: 'cover_ended', schoolId: grant.school_id, classId: grant.class_id, actorUserId, detail: `${grant.display_name} no longer covers ${grant.subject} in ${cls?.name ?? ''}` }),
  ]);
  return true;
}

/**
 * A teacher of this subject has joined the section (or come back): any cover for it is over.
 * `exceptUserId` is the person who just joined, who keeps whatever they have.
 */
export async function endCovers(db: D1Database, classId: number, subject: string | null, exceptUserId?: number): Promise<number> {
  if (!subject) return 0;
  const prefix = `cover:${classId}:${subject.trim().toLowerCase()}:`;
  const covers = (await settingsWithPrefix(db, prefix)).filter((f) => Number(f.key.slice(prefix.length)) !== exceptUserId);
  if (!covers.length) return 0;
  await db.batch(covers.flatMap((f) => {
    const flag = JSON.parse(f.value) as CoverFlag;
    return [
      db.prepare(`DELETE FROM staff WHERE school_id = ? AND user_id = ? AND role = 'teacher' AND class_id = ? AND lower(subject) = lower(?)`)
        .bind(flag.schoolId, Number(f.key.slice(prefix.length)), classId, subject),
      db.prepare('DELETE FROM settings WHERE key = ?').bind(f.key),
      eventStatement(db, { type: 'cover_ended', schoolId: flag.schoolId, classId, detail: `${flag.name} no longer covers ${subject}: a teacher joined` }),
    ];
  }));
  return covers.length;
}

/** For a teacher whose grants are going away: the cover flags that belong to them. */
export const coverFlagsOf = (grants: { classId: number; subject: string | null }[], userId: number) =>
  grants.filter((g) => g.subject).map((g) => coverKey(g.classId, g.subject!, userId));
