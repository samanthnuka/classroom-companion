// The coordinator's view of the teachers: a tile each with general information, and for each the sections they
// take, with how those sections are doing in their subject. Read from what the app already keeps (staff grants,
// tasks, work, events); nothing is stored for it.

import { many, nowIso, settingsWithPrefix } from '../lib/db';
import { formatWhen } from '../lib/time';
import { coverKey, INACTIVE_PREFIX, type CoverFlag, type InactiveRecord } from './covers';
import { OPEN_STATUSES } from './status';

const OPEN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');
const num = (v: unknown) => Number(v ?? 0);
const same = (a: string | null, b: string | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

export interface TeacherClass {
  classId: number;
  className: string;
  subject: string | null;
  /** They only stand in for this section's own teacher. */
  covering: boolean;
  /** Whose subject it is while they cover, when the school knows. */
  coveringFor: string | null;
  /** The last day of the cover (YYYY-MM-DD), when it has one. */
  until: string | null;
  students: number;
  joined: number;
  openTasks: number;
  toReview: number;
  stuck: number;
  overdue: number;
}

export interface TeacherTile {
  /** One of their grants (any one names the teacher). Only for a teacher who is active. */
  staffId: number | null;
  /** The key their sections are kept under, for a teacher who is inactive. */
  inactiveKey: string | null;
  userId: number | null;
  name: string;
  state: 'active' | 'inactive' | 'invited';
  subjects: string[];
  classes: TeacherClass[];
  students: number;
  joined: number;
  openTasks: number;
  toReview: number;
  stuck: number;
  overdue: number;
  /** For a teacher who is inactive: the day they are expected back (YYYY-MM-DD), when it was said. */
  backOn: string | null;
  /** The last time they did anything in the app (opened the morning list, gave feedback, ...). */
  lastActive: string | null;
  lastActiveIso: string | null;
  since: string | null;
  /** For a teacher invited and not yet joined: what to send them. */
  invite: { code: string; link: string } | null;
}

/** How far back "last active" looks. */
const ACTIVE_DAYS = 60;
/** Work due this long ago or later is still on a teacher's screen (the same horizon as their Today list). */
const WINDOW_DAYS = 7;

export async function teacherTiles(
  db: D1Database, schoolId: number, link: (code: string) => string, opts: { tz: string; now?: Date },
): Promise<TeacherTile[]> {
  const now = opts.now ?? new Date();
  const nowStamp = nowIso(now);
  const [grants, sizes, last, inactive, covers, invites] = await Promise.all([
    many<Record<string, unknown>>(
      db,
      `SELECT g.id AS staffId, g.user_id AS userId, g.display_name AS name, g.class_id AS classId, c.name AS className, g.subject,
              COUNT(DISTINCT CASE WHEN a.due_at > ?1 THEN a.id END) AS openTasks,
              COUNT(DISTINCT CASE WHEN w.status = 'submitted' THEN w.id END) AS toReview,
              COUNT(DISTINCT CASE WHEN w.status = 'blocked' AND en.id IS NOT NULL THEN w.student_id END) AS stuck,
              COUNT(DISTINCT CASE WHEN w.status IN (${OPEN}) AND a.due_at < ?1 AND a.due_at > en.started_at THEN w.student_id END) AS overdue
         FROM staff g
         JOIN classes c ON c.id = g.class_id
         LEFT JOIN assignments a ON a.class_id = g.class_id AND a.status = 'published' AND a.due_at > ?2
              AND (g.subject IS NULL OR lower(a.subject) = lower(g.subject) OR (a.subject IS NULL AND a.teacher_id = g.user_id))
         LEFT JOIN work w ON w.assignment_id = a.id AND w.status NOT IN ('cancelled','excused')
         LEFT JOIN enrolments en ON en.student_id = w.student_id AND en.class_id = a.class_id AND en.active = 1
        WHERE g.school_id = ?3 AND g.role = 'teacher'
        GROUP BY g.id ORDER BY g.display_name, c.name, g.subject`,
      nowStamp, new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString(), schoolId,
    ),
    many<{ classId: number; students: number; joined: number }>(
      db,
      `SELECT e.class_id AS classId, COUNT(*) AS students, SUM(s.user_id IS NOT NULL) AS joined
         FROM enrolments e JOIN students s ON s.id = e.student_id JOIN classes c ON c.id = e.class_id
        WHERE e.active = 1 AND c.school_id = ? GROUP BY e.class_id`,
      schoolId,
    ),
    many<{ userId: number; at: string }>(
      db,
      `SELECT actor_user_id AS userId, MAX(created_at) AS at FROM events
        WHERE school_id = ? AND actor_user_id IS NOT NULL AND created_at > ? GROUP BY actor_user_id`,
      schoolId, new Date(now.getTime() - ACTIVE_DAYS * 86_400_000).toISOString(),
    ),
    settingsWithPrefix(db, INACTIVE_PREFIX),
    settingsWithPrefix(db, 'cover:'),
    many<{ code: string; display_name: string; subject: string | null; class_id: number | null; class_name: string | null }>(
      db,
      `SELECT i.code, i.display_name, i.subject, i.class_id, c.name AS class_name FROM invites i LEFT JOIN classes c ON c.id = i.class_id
        WHERE i.school_id = ? AND i.kind = 'teacher' AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY i.created_at`,
      schoolId, nowStamp,
    ),
  ]);

  const size = new Map(sizes.map((s) => [s.classId, { students: num(s.students), joined: num(s.joined) }]));
  const lastOf = new Map(last.map((l) => [l.userId, l.at]));
  const coverFlags = new Map(covers.map((c) => [c.key, JSON.parse(c.value) as CoverFlag]));
  const away = inactive
    .map((r) => ({ key: r.key.slice(INACTIVE_PREFIX.length), rec: JSON.parse(r.value) as InactiveRecord }))
    .filter((r) => r.rec.schoolId === schoolId);
  const awayFor = (classId: number, subject: string | null) =>
    away.find((a) => a.rec.grants.some((g) => g.classId === classId && same(g.subject, subject)))?.rec.name ?? null;

  const byTeacher = new Map<string, TeacherTile>();
  for (const g of grants) {
    const userId = num(g.userId);
    const name = String(g.name);
    const subject = (g.subject as string | null) ?? null;
    const classId = num(g.classId);
    const key = `${userId}|${name}`;
    const flag = subject ? coverFlags.get(coverKey(classId, subject, userId)) : undefined;
    const covering = !!flag;
    const sz = size.get(classId) ?? { students: 0, joined: 0 };
    const t = byTeacher.get(key) ?? {
      staffId: num(g.staffId), inactiveKey: null, userId, name, state: 'active' as const, subjects: [], classes: [], students: 0, joined: 0,
      openTasks: 0, toReview: 0, stuck: 0, overdue: 0, backOn: null,
      lastActive: lastOf.has(userId) ? formatWhen(lastOf.get(userId)!, opts.tz) : null, lastActiveIso: lastOf.get(userId) ?? null, since: null, invite: null,
    };
    if (subject && !t.subjects.some((s) => same(s, subject))) t.subjects.push(subject);
    t.classes.push({
      classId, className: String(g.className), subject, covering, coveringFor: covering ? awayFor(classId, subject) : null, until: flag?.until ?? null,
      students: sz.students, joined: sz.joined, openTasks: num(g.openTasks), toReview: num(g.toReview), stuck: num(g.stuck), overdue: num(g.overdue),
    });
    // A section counts once for the students, however many subjects the teacher takes in it.
    if (!t.classes.slice(0, -1).some((c) => c.classId === classId)) { t.students += sz.students; t.joined += sz.joined; }
    t.openTasks += num(g.openTasks); t.toReview += num(g.toReview); t.stuck += num(g.stuck); t.overdue += num(g.overdue);
    byTeacher.set(key, t);
  }

  const tiles: TeacherTile[] = [...byTeacher.values()];
  const names = new Set(tiles.map((t) => t.name));

  // Made inactive: the sections they held are kept, with no numbers (nobody is working there as them).
  const classNames = new Map<number, string>();
  for (const a of away) for (const g of a.rec.grants) if (!classNames.has(g.classId)) classNames.set(g.classId, '');
  const known = classNames.size
    ? await many<{ id: number; name: string }>(db, `SELECT id, name FROM classes WHERE school_id = ?`, schoolId)
    : [];
  for (const c of known) classNames.set(c.id, c.name);
  for (const a of away) {
    const sections = a.rec.grants.map((g) => {
      const sz = size.get(g.classId) ?? { students: 0, joined: 0 };
      return {
        classId: g.classId, className: classNames.get(g.classId) ?? '', subject: g.subject, covering: false, coveringFor: null, until: null,
        students: sz.students, joined: sz.joined, openTasks: 0, toReview: 0, stuck: 0, overdue: 0,
      } satisfies TeacherClass;
    });
    const distinct = new Map(sections.map((c) => [c.classId, c]));
    tiles.push({
      staffId: null, inactiveKey: a.key, userId: a.rec.userId, name: a.rec.name, state: 'inactive',
      subjects: [...new Set(a.rec.grants.map((g) => g.subject).filter((s): s is string => !!s))], classes: sections,
      students: [...distinct.values()].reduce((n, c) => n + c.students, 0), joined: [...distinct.values()].reduce((n, c) => n + c.joined, 0),
      openTasks: 0, toReview: 0, stuck: 0, overdue: 0, backOn: a.rec.backOn ?? null,
      lastActive: lastOf.has(a.rec.userId) ? formatWhen(lastOf.get(a.rec.userId)!, opts.tz) : null, lastActiveIso: lastOf.get(a.rec.userId) ?? null,
      since: formatWhen(a.rec.on, opts.tz), invite: null,
    });
    names.add(a.rec.name);
  }

  // Invited and not yet joined, one tile per name (a name with a section already taken is not shown twice).
  const waiting = new Map<string, TeacherTile>();
  for (const i of invites) {
    if (names.has(i.display_name)) continue;
    const sz = i.class_id != null ? size.get(i.class_id) ?? { students: 0, joined: 0 } : { students: 0, joined: 0 };
    const t = waiting.get(i.display_name) ?? {
      staffId: null, inactiveKey: null, userId: null, name: i.display_name, state: 'invited' as const, subjects: [], classes: [], students: 0, joined: 0,
      openTasks: 0, toReview: 0, stuck: 0, overdue: 0, backOn: null, lastActive: null, lastActiveIso: null, since: null, invite: { code: i.code, link: link(i.code) },
    };
    if (i.subject && !t.subjects.some((s) => same(s, i.subject))) t.subjects.push(i.subject);
    if (i.class_id != null) {
      t.classes.push({
        classId: i.class_id, className: i.class_name ?? '', subject: i.subject, covering: false, coveringFor: null, until: null,
        students: sz.students, joined: sz.joined, openTasks: 0, toReview: 0, stuck: 0, overdue: 0,
      });
      t.students += sz.students; t.joined += sz.joined;
    }
    waiting.set(i.display_name, t);
  }
  tiles.push(...waiting.values());

  const order = { active: 0, inactive: 1, invited: 2 } as const;
  return tiles.sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
}
