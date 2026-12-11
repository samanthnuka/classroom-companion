// Every message the system or a teacher initiates goes through this queue. It gives us,
// in one place: quiet hours, retries, "do not send twice", and survival across restarts.
// (Direct replies to something a person just typed are sent immediately.)

import type { Env } from '../env';
import { getSetting, many, marks, nowIso, run } from '../lib/db';
import { eventStatement } from '../lib/log';
import { inQuietHours, quietEndsAt } from '../lib/time';
import { sendMessage, TelegramError } from '../telegram/api';
import { render, type OutboxKind } from './render';

export const SEND_BATCH = 20; // stays inside the free-plan per-invocation limits
export const MAX_ATTEMPTS = 5;
/**
 * `not_before` for a new message: send on the very next flush. Only retries and quiet-hour
 * holds carry a time. (Stamping "now" here made messages miss the flush of the request that
 * queued them, because that flush's clock was read earlier.)
 */
export const ASAP = '';

interface Row {
  id: number; school_id: number; user_id: number | null; student_id: number | null; work_id: number | null;
  assignment_id: number | null; kind: OutboxKind; payload: string; attempts: number;
}

export interface NewMessage {
  schoolId: number;
  kind: OutboxKind;
  dedupeKey: string;
  userId?: number | null;
  studentId?: number | null;
  workId?: number | null;
  assignmentId?: number | null;
  payload?: Record<string, unknown>;
}

export function enqueueStatement(db: D1Database, m: NewMessage): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO outbox (school_id, user_id, student_id, work_id, assignment_id, kind, payload, dedupe_key, not_before, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .bind(
      m.schoolId, m.userId ?? null, m.studentId ?? null, m.workId ?? null, m.assignmentId ?? null, m.kind,
      JSON.stringify(m.payload ?? {}), m.dedupeKey, ASAP, nowIso(),
    );
}

export async function enqueue(db: D1Database, m: NewMessage): Promise<boolean> {
  return (await enqueueStatement(db, m).run()).meta.changes > 0;
}

/** One database round trip however many students: the free plan allows 50 per request. */
export async function enqueueMany(db: D1Database, messages: NewMessage[]) {
  if (messages.length) await db.batch(messages.map((m) => enqueueStatement(db, m)));
}

export interface FlushResult { sent: number; held: number; failed: number; skipped: number }

export async function flushOutbox(env: Env, now: Date = new Date()): Promise<FlushResult> {
  const db = env.DB;
  const result: FlushResult = { sent: 0, held: 0, failed: 0, skipped: 0 };
  const stamp = nowIso(now);

  // A worker that died mid-send leaves rows claimed; hand them back after five minutes.
  await run(db, `UPDATE outbox SET status = 'pending' WHERE status = 'sending' AND claimed_at < ?`, nowIso(new Date(now.getTime() - 300_000)));

  // Claim atomically so the cron job and a webhook can never send the same row.
  const claimed = await many<Row>(
    db,
    `UPDATE outbox SET status = 'sending', claimed_at = ?
      WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND not_before <= ? ORDER BY id LIMIT ?)
      RETURNING id, school_id, user_id, student_id, work_id, assignment_id, kind, payload, attempts`,
    stamp, stamp, SEND_BATCH,
  );
  if (!claimed.length) return result;
  claimed.sort((a, b) => a.id - b.id);

  const publicUrl = await getSetting(db, 'public_url');
  const context = await many<any>(
    db,
    `SELECT o.id, sc.timezone, sc.quiet_start, sc.quiet_end,
            st.name AS student_name, u.id AS recipient_id, u.chat_id, u.reachable,
            w.status AS work_status, a.status AS assignment_status, a.title, a.subject, a.instructions, a.due_at,
            c.name AS class_name,
            (SELECT display_name FROM staff WHERE user_id = a.teacher_id AND class_id = a.class_id ORDER BY lower(subject) = lower(a.subject) DESC LIMIT 1) AS teacher_name
       FROM outbox o
       JOIN schools sc ON sc.id = o.school_id
       LEFT JOIN students st ON st.id = o.student_id
       LEFT JOIN users u ON u.id = CASE WHEN o.user_id IS NOT NULL THEN o.user_id ELSE st.user_id END
       LEFT JOIN work w ON w.id = o.work_id
       LEFT JOIN assignments a ON a.id = o.assignment_id
       LEFT JOIN classes c ON c.id = a.class_id
      WHERE o.id IN (${marks(claimed.length)})`,
    ...claimed.map((r) => r.id),
  );
  const byId = new Map(context.map((c) => [c.id as number, c]));

  // Bookkeeping with no outside effect is written once, at the end.
  const later: D1PreparedStatement[] = [];
  const mark = (id: number, status: string, error: string | null = null) =>
    db.prepare(`UPDATE outbox SET status = ?, last_error = ? WHERE id = ?`).bind(status, error, id);

  for (const row of claimed) {
    const c = byId.get(row.id);

    if (!c || c.chat_id == null) {
      later.push(mark(row.id, 'skipped', 'recipient not linked'));
      result.skipped++;
      continue;
    }
    // Quiet hours are enforced here and nowhere else.
    if (inQuietHours(now, c.quiet_start, c.quiet_end, c.timezone)) {
      later.push(db.prepare(`UPDATE outbox SET status = 'pending', not_before = ? WHERE id = ?`)
        .bind(nowIso(quietEndsAt(now, c.quiet_end, c.timezone)), row.id));
      result.held++;
      continue;
    }
    const message = render({
      kind: row.kind,
      payload: JSON.parse(row.payload || '{}'),
      tz: c.timezone,
      publicUrl,
      studentName: c.student_name,
      className: c.class_name,
      workId: row.work_id,
      workStatus: c.work_status,
      assignmentStatus: c.assignment_status,
      title: c.title,
      subject: c.subject,
      instructions: c.instructions,
      dueAt: c.due_at,
      teacherName: c.teacher_name,
    });
    if (!message) {
      later.push(mark(row.id, 'skipped', 'no longer relevant'));
      result.skipped++;
      continue;
    }

    try {
      const sent = await sendMessage(env, c.chat_id, message.text, message.buttons);
      // Recorded straight away (one round trip): if the Worker dies now, it must not send again.
      const writes = [
        db.prepare(`UPDATE outbox SET status = 'sent', sent_at = ?, chat_id = ?, tg_message_id = ? WHERE id = ?`)
          .bind(stamp, c.chat_id, sent.message_id, row.id),
      ];
      if (row.work_id && (row.kind === 'assignment' || row.kind === 'change')) {
        writes.push(db.prepare(`UPDATE work SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ?`).bind(stamp, row.work_id));
      }
      if (row.kind === 'reminder' || row.kind === 'feedback') {
        writes.push(eventStatement(db, {
          type: row.kind === 'reminder' ? 'reminder_sent' : 'feedback_delivered',
          schoolId: row.school_id, assignmentId: row.assignment_id, studentId: row.student_id,
          detail: row.kind === 'reminder' ? JSON.parse(row.payload).reminderKind : null,
        }));
      }
      await db.batch(writes);
      result.sent++;
    } catch (err) {
      const e = err as TelegramError;
      const permanent = e.code === 403 || e.code === 400;
      const attempts = row.attempts + 1;
      if (permanent || attempts >= MAX_ATTEMPTS) {
        later.push(mark(row.id, 'failed', e.message));
        if (e.code === 403) later.push(db.prepare(`UPDATE users SET reachable = 0 WHERE id = ?`).bind(c.recipient_id));
        later.push(eventStatement(db, { type: 'send_failed', schoolId: row.school_id, studentId: row.student_id, assignmentId: row.assignment_id, detail: `${row.kind}: ${e.message}` }));
        result.failed++;
      } else {
        const retryAt = nowIso(new Date(now.getTime() + 2 ** attempts * 60_000));
        later.push(db.prepare(`UPDATE outbox SET status = 'pending', attempts = ?, last_error = ?, not_before = ? WHERE id = ?`)
          .bind(attempts, e.message, retryAt, row.id));
        result.held++;
      }
    }
  }
  if (later.length) await db.batch(later);
  return result;
}
