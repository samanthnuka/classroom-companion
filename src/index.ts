import { Hono } from 'hono';
import { runSetup } from './admin/setup';
import { safeEqual, webhookSecret } from './api/auth';
import { api } from './api/routes';
import { purgeUploads } from './domain/attachments';
import { sendMorningDigests } from './domain/digest';
import { runReminders } from './domain/reminders';
import type { Env } from './env';
import { getSetting, nowIso, run, setSetting } from './lib/db';
import { log } from './lib/log';
import { checkModel } from './llm/understand';
import { flushOutbox } from './messaging/outbox';
import { handleUpdate, type TgUpdate } from './telegram/webhook';

export const app = new Hono<{ Bindings: Env }>();

app.get('/healthz', async (c) => {
  try {
    return c.json({ ok: true, lastJobRun: await getSetting(c.env.DB, 'last_tick') });
  } catch {
    return c.json({ ok: false, error: 'Database not initialised. Open /setup.' }, 503);
  }
});

app.post('/telegram/webhook', async (c) => {
  const expected = await webhookSecret(c.env.TELEGRAM_BOT_TOKEN);
  if (!safeEqual(c.req.header('x-telegram-bot-api-secret-token') ?? '', expected)) return c.text('forbidden', 403);
  const update = await c.req.json<TgUpdate>().catch(() => null);
  if (update?.update_id != null) {
    try {
      await handleUpdate(c.env, update);
    } catch (err) {
      // Answer 200 anyway: a poisoned update must not be redelivered for hours.
      log('webhook_error', { updateId: update.update_id, error: (err as Error).message });
    }
  }
  return c.text('ok');
});

app.route('/api', api);

app.post('/admin/setup', async (c) => {
  const body = await c.req.json<{ secret?: string; action?: string }>().catch(() => ({}) as { secret?: string; action?: string });
  if (!c.env.SETUP_SECRET || !safeEqual(body.secret ?? '', c.env.SETUP_SECRET)) return c.json({ error: 'Wrong setup secret.' }, 403);
  if (!['init', 'seed', 'reset'].includes(body.action ?? '')) return c.json({ error: 'Unknown action.' }, 400);
  try {
    const origin = c.env.PUBLIC_URL?.replace(/\/+$/, '') || new URL(c.req.url).origin;
    const result = await runSetup(c.env, body.action!, origin);
    return c.json({ ...result, ai: await checkModel(c.env) });
  } catch (err) {
    log('setup_error', { error: (err as Error).message });
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.notFound((c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text('not found', 404)));

/** The background job. Everything it needs is in the database, so it simply resumes after a restart. */
export async function tick(env: Env, now: Date = new Date()) {
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      log('job_error', { step: name, error: (err as Error).message });
    }
  };
  await step('reminders', () => runReminders(env, { asOf: now }));
  await step('digests', () => sendMorningDigests(env, now));
  await step('outbox', () => flushOutbox(env, now));
  await step('housekeeping', async () => {
    await setSetting(env.DB, 'last_tick', nowIso(now));
    if (now.getUTCMinutes() === 0) {
      await run(env.DB, `DELETE FROM updates_seen WHERE received_at < ?`, nowIso(new Date(now.getTime() - 3 * 86400_000)));
      await run(env.DB, `DELETE FROM chat_state WHERE expires_at < ?`, nowIso(now));
      // A dashboard link is dead after ten minutes; its used-up mark is only kept a day.
      await run(env.DB, `DELETE FROM settings WHERE key LIKE 'link:%' AND value < ?`, nowIso(new Date(now.getTime() - 86400_000)));
      // An album's claim (see the teacher's chat) only matters for a minute.
      await run(env.DB, `DELETE FROM settings WHERE key LIKE 'album:%' AND json_extract(value, '$.at') < ?`, nowIso(new Date(now.getTime() - 3_600_000)));
      // A file someone chose but never attached is forgotten after two days.
      await purgeUploads(env.DB, now);
    }
  });
}

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(tick(env));
  },
} satisfies ExportedHandler<Env>;
