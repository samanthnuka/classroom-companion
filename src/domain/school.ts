// How each class of a school is doing: counts only, for the coordinator. The app view and the
// chat answer both come from here, so they cannot disagree.

import { many, nowIso } from '../lib/db';
import type { CoordinatorGrant } from './access';

export interface ClassOverview {
  classId: number;
  name: string;
  students: number;
  linked: number;
  openTasks: number;
  pastDue: number;
  pastDueDone: number;
  overdue: number;
  stuck: number;
  silent: number;
  teachers: string | null;
  invited: string | null;
  completionRate: number | null;
  fallingBehind: boolean;
}

export async function classOverview(db: D1Database, schoolId: number, at: Date = new Date()): Promise<ClassOverview[]> {
  const now = nowIso(at);
  const weekAgo = new Date(at.getTime() - 7 * 86400_000).toISOString();
  const classes = await many<Omit<ClassOverview, 'completionRate' | 'fallingBehind'>>(
    db,
    `SELECT c.id AS classId, c.name,
            (SELECT COUNT(*) FROM enrolments e WHERE e.class_id = c.id AND e.active = 1) AS students,
            (SELECT COUNT(*) FROM enrolments e JOIN students s ON s.id = e.student_id WHERE e.class_id = c.id AND e.active = 1 AND s.user_id IS NOT NULL) AS linked,
            (SELECT COUNT(*) FROM assignments a WHERE a.class_id = c.id AND a.status = 'published' AND a.due_at > ?1) AS openTasks,
            (SELECT COUNT(*) FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE a.class_id = c.id AND a.status = 'published' AND a.due_at > ?2 AND a.due_at <= ?1 AND w.status NOT IN ('excused','cancelled')) AS pastDue,
            (SELECT COUNT(*) FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE a.class_id = c.id AND a.status = 'published' AND a.due_at > ?2 AND a.due_at <= ?1 AND w.status IN ('submitted','completed')) AS pastDueDone,
            (SELECT COUNT(*) FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE a.class_id = c.id AND a.status = 'published' AND a.due_at <= ?1 AND a.due_at > ?2 AND w.status IN ('assigned','acknowledged','in_progress','blocked','needs_revision')) AS overdue,
            (SELECT COUNT(*) FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE a.class_id = c.id AND a.status = 'published' AND w.status = 'blocked') AS stuck,
            (SELECT COUNT(DISTINCT w.student_id) FROM work w JOIN assignments a ON a.id = w.assignment_id WHERE a.class_id = c.id AND a.status = 'published' AND a.due_at > ?1 AND w.status = 'assigned' AND w.flag IS NULL
                AND EXISTS (SELECT 1 FROM students s WHERE s.id = w.student_id AND s.user_id IS NOT NULL)) AS silent,
            (SELECT group_concat(display_name || COALESCE(' (' || subject || ')', ''), ', ') FROM staff t WHERE t.class_id = c.id AND t.role = 'teacher') AS teachers,
            (SELECT group_concat(display_name || COALESCE(' (' || subject || ')', ''), ', ') FROM invites i
              WHERE i.class_id = c.id AND i.kind = 'teacher' AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?1
                AND NOT EXISTS (SELECT 1 FROM staff t WHERE t.class_id = i.class_id AND t.display_name = i.display_name)) AS invited
       FROM classes c WHERE c.school_id = ?3 ORDER BY c.name`,
    now, weekAgo, schoolId,
  );
  return classes.map((x) => ({
    ...x,
    completionRate: x.pastDue ? Math.round((100 * x.pastDueDone) / x.pastDue) : null,
    fallingBehind: x.pastDue >= 2 && x.pastDueDone / x.pastDue < 0.6,
  }));
}

function classLine(c: ClassOverview) {
  if (!c.students) return `• ${c.name}: no students yet`;
  const parts = [
    c.completionRate == null ? 'nothing came due' : `${c.completionRate}% of due work handed in`,
    `${c.overdue} overdue`, `${c.stuck} stuck`, `${c.silent} no reply`,
    ...(c.students > c.linked ? [`${c.students - c.linked} not joined`] : []),
  ];
  return `${c.fallingBehind ? '⚠️' : '•'} ${c.name}${c.fallingBehind ? ' is falling behind' : ''}: ${parts.join(' · ')}`;
}

/** The chat answer to "which class is falling behind?". Rules only, no model. */
export async function schoolSummary(db: D1Database, grants: CoordinatorGrant[], now: Date = new Date()): Promise<string> {
  const blocks = [];
  for (const g of grants) {
    const classes = await classOverview(db, g.schoolId, now);
    blocks.push(`🏫 ${g.schoolName}, last 7 days\n${classes.map(classLine).join('\n') || 'No classes yet.'}`);
  }
  return blocks.join('\n\n');
}
