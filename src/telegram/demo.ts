// Demo helper: run the reminder job by hand, optionally pretending time has passed.
// Only exists while DEMO_MODE is on, and only for staff, over their own classes.

import { demoMode } from '../env';
import { deny } from '../domain/access';
import { runReminders, type ReminderLine } from '../domain/reminders';
import { flushOutbox } from '../messaging/outbox';
import { formatWhen } from '../lib/time';
import { say, type Ctx } from './context';

export const DEMO_JUMPS = [0, 5, 20, 30, 72];

export function demoClassIds(ctx: Ctx): number[] {
  return [...new Set(ctx.p.teaching.map((t) => t.classId))];
}

export function describeRun(lines: ReminderLine[]): string {
  if (!lines.length) return 'No open work to check.';
  const row = (l: ReminderLine) => `• ${l.student} — ${l.title.slice(0, 32)} [${l.status}]: ${l.detail}`;
  const sent = lines.filter((l) => l.outcome === 'sent');
  const skipped = lines.filter((l) => l.outcome === 'skipped');
  return [
    `Reminders queued: ${sent.length}`,
    ...sent.map(row),
    skipped.length ? `\nNot reminded: ${skipped.length}` : '',
    ...skipped.slice(0, 15).map(row),
  ].filter(Boolean).join('\n');
}

export async function remindMenu(ctx: Ctx) {
  if (!demoMode(ctx.env)) return say(ctx, 'Demo tools are off.');
  if (!ctx.p.teaching.length) return say(ctx, 'Only a teacher can run reminders for a class.');
  return say(ctx, 'Run the reminder job now, as if the time were…', [
    [{ text: 'Now', data: 'rem:0' }, { text: '+5 hours', data: 'rem:5' }],
    [{ text: '+20 hours', data: 'rem:20' }, { text: '+30 hours', data: 'rem:30' }, { text: '+3 days', data: 'rem:72' }],
  ]);
}

export async function remindRun(ctx: Ctx, hours: number) {
  if (!demoMode(ctx.env)) return say(ctx, 'Demo tools are off.');
  const classIds = demoClassIds(ctx);
  if (!classIds.length) await deny(ctx.db, ctx.p, 'run reminders');
  if (!DEMO_JUMPS.includes(hours)) return;
  const asOf = new Date(ctx.now.getTime() + hours * 3600_000);
  const lines = await runReminders(ctx.env, { asOf, classIds });
  await flushOutbox(ctx.env, ctx.now);
  const tz = ctx.p.teaching[0].timezone;
  return say(ctx, `⏱ Reminder job, as of ${formatWhen(asOf, tz)}\n\n${describeRun(lines)}`);
}
