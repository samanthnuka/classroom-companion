// Who gets nudged, how, and why not. `decide` is a pure function of stored state and the
// clock, so the job can run every minute, be run by hand, or resume after a restart
// without remembering anything. The unique key on `reminders` stops repeats.

import type { Env } from '../env';
import { many, nowIso } from '../lib/db';
import { log } from '../lib/log';
import { inQuietHours } from '../lib/time';
import { writeReminder, type ReminderWording } from '../llm/understand';
import { enqueueStatement } from '../messaging/outbox';
import { POLICY } from '../policy';
import { isOpen, STATUS_LABEL, statusText, type WorkStatus } from './status';
import { teacherAlert } from './work';

export type ReminderKind = 'overdue' | 'due_soon_silent' | 'blocked_checkin' | 'due_soon' | 'revision' | 'silent_nudge';

// Most urgent first: when the fatigue limit applies, this decides which one wins.
const PRIORITY: ReminderKind[] = ['overdue', 'due_soon_silent', 'blocked_checkin', 'due_soon', 'revision', 'silent_nudge'];

/** What staff read in the reminder report. */
export const KIND_LABEL: Record<ReminderKind, string> = {
  overdue: 'overdue reminder',
  due_soon_silent: 'due-soon nudge, still no reply',
  blocked_checkin: 'stuck check-in, teacher alerted',
  due_soon: 'due-soon reminder',
  revision: 'redo reminder',
  silent_nudge: '“did you see this?” nudge',
};

const WORDING: Record<ReminderKind, ReminderWording> = {
  overdue: 'overdue',
  due_soon_silent: 'silent',
  blocked_checkin: 'blocked',
  due_soon: 'due_soon',
  revision: 'revision',
  silent_nudge: 'silent',
};

export interface Candidate {
  work_id: number;
  student_id: number;
  student_name: string;
  user_id: number | null;
  reachable: number | null;
  status: WorkStatus;
  flag: string | null;
  delivered_at: string | null;
  unsent?: boolean; // the task message itself is still waiting, e.g. for quiet hours to end
  blocked_at: string | null;
  reviewed_at: string | null;
  due_at: string;
  /** When the student joined this section; null when they are not in it now. */
  enrolled_at?: string | null;
  assignment_id: number;
  title: string;
  subject: string | null;
  note?: string | null;
  teacher_id?: number;
  school_id: number;
  class_id: number;
  timezone: string;
  quiet_start: string;
  quiet_end: string;
}

export type Decision = { send: ReminderKind } | { skip: string };

const HOUR = 3600_000;

export function decide(c: Candidate, now: Date): Decision {
  const t = now.getTime();
  const since = (iso: string | null) => (iso ? (t - new Date(iso).getTime()) / HOUR : 0);
  const hoursLeft = (new Date(c.due_at).getTime() - t) / HOUR;

  if (!isOpen(c.status)) return { skip: `${STATUS_LABEL[c.status].toLowerCase()}: nothing to chase` };
  if (c.flag === 'cant_upload') return { skip: 'says it is done but cannot send it: waiting for the teacher' };
  // Moved in from another section: what was already due before they came is theirs to catch up on, with the teacher. Not a nudge.
  if (c.enrolled_at && c.due_at <= c.enrolled_at) return { skip: 'fell due before they joined this section: the teacher follows up' };
  if (c.user_id == null) return { skip: 'not linked yet: shown to the teacher instead' };
  if (c.reachable === 0) return { skip: 'blocked the bot: shown to the teacher instead' };
  // Opening the app counts as delivery, but nobody is nudged about a message that is still to come.
  if (!c.delivered_at || c.unsent) return { skip: 'the assignment message has not been delivered yet' };
  if (since(c.delivered_at) < POLICY.graceAfterDeliveryHours) return { skip: 'only just received it' };

  // Before the deadline checks: a stuck student is never nagged about the deadline, even a missed one.
  if (c.status === 'blocked') {
    if (!c.blocked_at) return { skip: 'stuck: the teacher has replied' };
    if (-hoursLeft > POLICY.overdueGiveUpHours) return { skip: 'long overdue: teacher follow-up, no more nudges' };
    return since(c.blocked_at) >= POLICY.blockedCheckInAfterHours
      ? { send: 'blocked_checkin' }
      : { skip: 'stuck: giving the teacher time to reply' };
  }
  if (hoursLeft <= 0) {
    if (-hoursLeft > POLICY.overdueGiveUpHours) return { skip: 'long overdue: teacher follow-up, no more nudges' };
    return { send: 'overdue' };
  }
  if (c.status === 'needs_revision') {
    return since(c.reviewed_at) >= POLICY.revisionNudgeAfterHours ? { send: 'revision' } : { skip: 'redo was only just requested' };
  }
  // A question is a reply: no "did you see this?".
  const silent = c.status === 'assigned' && c.flag !== 'question';
  if (hoursLeft <= POLICY.dueSoonHours) return { send: silent ? 'due_soon_silent' : 'due_soon' };
  if (silent && since(c.delivered_at) >= POLICY.silentNudgeAfterHours) return { send: 'silent_nudge' };
  return { skip: silent ? 'no reply yet, but too early to nudge' : 'on track, deadline not close' };
}

export interface ReminderLine {
  student: string;
  title: string;
  status: string;
  outcome: 'sent' | 'skipped';
  detail: string;
}

export async function runReminders(env: Env, opts: { asOf?: Date; only?: { sql: string; params: unknown[] } } = {}): Promise<ReminderLine[]> {
  const db = env.DB;
  const now = opts.asOf ?? new Date();
  const scope = opts.only ? `AND ${opts.only.sql}` : '';
  const candidates = await many<Candidate>(
    db,
    `SELECT w.id AS work_id, w.student_id, s.name AS student_name, s.user_id, u.reachable, w.status, w.flag, w.delivered_at,
            w.blocked_at, w.reviewed_at, w.note, a.due_at, e.started_at AS enrolled_at, a.id AS assignment_id, a.title, a.subject, a.teacher_id, a.school_id, a.class_id,
            sc.timezone, sc.quiet_start, sc.quiet_end
       FROM work w
       JOIN assignments a ON a.id = w.assignment_id AND a.status = 'published'
       JOIN students s ON s.id = w.student_id
       JOIN schools sc ON sc.id = a.school_id
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN enrolments e ON e.student_id = w.student_id AND e.class_id = a.class_id AND e.active = 1
      WHERE w.status NOT IN ('completed','cancelled','excused') AND a.due_at > ? ${scope}
      -- Work that can still be reminded comes first, so the cap never hides it behind old rows.
      ORDER BY (w.status <> 'submitted' AND a.due_at > ?) DESC, a.due_at LIMIT 1000`,
    nowIso(new Date(now.getTime() - 7 * 24 * HOUR)),
    ...(opts.only?.params ?? []),
    nowIso(new Date(now.getTime() - POLICY.overdueGiveUpHours * HOUR)),
  );
  if (!candidates.length) return [];

  const recent = await many<{ student_id: number; n: number; last: string }>(
    db,
    `SELECT w.student_id, COUNT(*) AS n, MAX(r.created_at) AS last FROM reminders r JOIN work w ON w.id = r.work_id
      WHERE r.created_at > ? GROUP BY w.student_id`,
    nowIso(new Date(now.getTime() - 24 * HOUR)),
  );
  const fatigue = new Map(recent.map((r) => [r.student_id, { n: r.n, last: new Date(r.last).getTime() }]));
  const sentBefore = await many<{ work_id: number; kind: string; due_at: string }>(
    db, `SELECT r.work_id, r.kind, r.due_at FROM reminders r JOIN work w ON w.id = r.work_id WHERE w.status NOT IN ('completed','cancelled','excused')`,
  );
  const already = new Set(sentBefore.map((r) => `${r.work_id}|${r.kind}|${r.due_at}`));

  const lines: ReminderLine[] = [];
  const line = (c: Candidate, outcome: ReminderLine['outcome'], detail: string) =>
    lines.push({ student: c.student_name, title: c.title, status: statusText(c.status, c.flag, c.note), outcome, detail });

  // Read once, not per candidate: only a few messages are ever waiting.
  const waiting = new Set(
    (await many<{ work_id: number }>(db, `SELECT work_id FROM outbox WHERE status IN ('pending','sending') AND kind = 'assignment'`)).map((r) => r.work_id),
  );

  const due: { c: Candidate; kind: ReminderKind }[] = [];
  for (const c of candidates) {
    const d = decide({ ...c, unsent: waiting.has(c.work_id) }, now);
    if ('skip' in d) line(c, 'skipped', d.skip);
    else if (already.has(`${c.work_id}|${d.send}|${c.due_at}`)) line(c, 'skipped', `already sent: ${KIND_LABEL[d.send]}`);
    else if (inQuietHours(now, c.quiet_start, c.quiet_end, c.timezone)) line(c, 'skipped', `quiet hours: ${d.send} will be reconsidered at ${c.quiet_end}`);
    else due.push({ c, kind: d.send });
  }
  due.sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind) || a.c.due_at.localeCompare(b.c.due_at));

  const wording = new Map<string, string>();
  const writes: D1PreparedStatement[] = []; // all of it in one round trip, whatever the class size
  for (const { c, kind } of due) {
    const f = fatigue.get(c.student_id) ?? { n: 0, last: 0 };
    if (f.n >= POLICY.maxRemindersPerStudentPerDay) { line(c, 'skipped', 'daily reminder limit reached'); continue; }
    if (f.last && now.getTime() - f.last < POLICY.minHoursBetweenReminders * HOUR) { line(c, 'skipped', 'reminded very recently'); continue; }
    fatigue.set(c.student_id, { n: f.n + 1, last: now.getTime() });

    const key = `${c.assignment_id}:${WORDING[kind]}`;
    let text = wording.get(key);
    if (!text) wording.set(key, (text = await writeReminder(env, WORDING[kind], c.subject, c.title)));

    // Both inserts ignore repeats, so two runs at once still send one reminder.
    writes.push(
      db.prepare(`INSERT OR IGNORE INTO reminders (work_id, kind, due_at, created_at) VALUES (?,?,?,?)`).bind(c.work_id, kind, c.due_at, nowIso(now)),
      enqueueStatement(db, {
        schoolId: c.school_id, kind: 'reminder', studentId: c.student_id, workId: c.work_id, assignmentId: c.assignment_id,
        payload: { reminderKind: kind, text, asOf: nowIso(now) }, dedupeKey: `rem:${c.work_id}:${kind}:${c.due_at}`,
      }),
    );
    if (kind === 'blocked_checkin') {
      const w = { id: c.work_id, school_id: c.school_id, teacher_id: c.teacher_id!, student_id: c.student_id, assignment_id: c.assignment_id };
      writes.push(enqueueStatement(db, teacherAlert(w, 'still_blocked', c.note ?? null, c.due_at)));
    }
    line(c, 'sent', kind);
  }
  if (writes.length) await db.batch(writes);
  log('reminder_run', { asOf: nowIso(now), considered: candidates.length, queued: lines.filter((l) => l.outcome === 'sent').length });
  return lines;
}
