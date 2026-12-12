// Demo helper: run the reminder job by hand, optionally pretending time has passed.
// Only exists while DEMO_MODE is on, and only for staff, over their own classes.

import { demoMode } from '../env';
import { deny, managedFilter } from '../domain/access';
import { KIND_LABEL, runReminders, type ReminderKind, type ReminderLine } from '../domain/reminders';
import { flushOutbox, REQUEST_SEND_BATCH } from '../messaging/outbox';
import { formatWhen } from '../lib/time';
import { say, type Ctx } from './context';

export const DEMO_JUMPS = [0, 5, 20, 30, 72];

export function describeRun(lines: ReminderLine[]): string {
  if (!lines.length) return 'No open work to check.';
  // For a queued reminder the detail is its kind, a code the report puts into words.
  const why = (l: ReminderLine) => (l.outcome === 'sent' ? KIND_LABEL[l.detail as ReminderKind] : l.detail);
  const row = (l: ReminderLine) => `• ${l.student} — ${l.title.slice(0, 32)} [${l.status}]: ${why(l)}`;
  const sent = lines.filter((l) => l.outcome === 'sent');
  const skipped = lines.filter((l) => l.outcome === 'skipped');
  // A full class gives the same reason dozens of times: individual cases first, then one line each.
  const byReason = new Map<string, ReminderLine[]>();
  for (const l of skipped) byReason.set(l.detail, [...(byReason.get(l.detail) ?? []), l]);
  const groups = [...byReason.values()];
  const notReminded = [
    ...groups.filter((g) => g.length <= 3).flat().map(row),
    ...groups.filter((g) => g.length > 3).map((g) => `• ${new Set(g.map((l) => l.student)).size} students, ${g[0].detail}`),
  ];
  const capped = (rows: string[]) => (rows.length > 15 ? [...rows.slice(0, 15), `…and ${rows.length - 15} more`] : rows);
  return [
    `Reminders queued: ${sent.length}`,
    ...capped(sent.map(row)),
    skipped.length ? `\nNot reminded: ${skipped.length}` : '',
    ...capped(notReminded),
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
  if (!ctx.p.teaching.length) await deny(ctx.db, ctx.p, 'run reminders');
  if (!DEMO_JUMPS.includes(hours)) return;
  const asOf = new Date(ctx.now.getTime() + hours * 3600_000);
  const lines = await runReminders(ctx.env, { asOf, only: managedFilter(ctx.p) });
  await flushOutbox(ctx.env, ctx.now, REQUEST_SEND_BATCH);
  const tz = ctx.p.teaching[0].timezone;
  return say(ctx, `⏱ Reminder job, as of ${formatWhen(asOf, tz)}\n\n${describeRun(lines)}`);
}
