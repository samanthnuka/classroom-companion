// One-time setup and demo data, protected by SETUP_SECRET (see public/setup.html).

import type { Env } from '../env';
import { many, nowIso, one, run, setSetting } from '../lib/db';
import { applySchema, dropSchema } from '../schema';
import { addStudents, createClass, createInvite } from '../domain/onboarding';
import { tg } from '../telegram/api';
import { webhookSecret } from '../api/auth';
import { PILOT_STUDENTS, PILOT_TEACHERS } from './pilot';

/** Creates tables, points Telegram at this Worker and installs commands + the menu button. */
export async function connectBot(env: Env, origin: string) {
  await applySchema(env.DB);
  const me = await tg<{ username: string }>(env, 'getMe');
  await setSetting(env.DB, 'public_url', origin);
  await setSetting(env.DB, 'bot_username', me.username);
  await tg(env, 'setWebhook', {
    url: `${origin}/telegram/webhook`,
    secret_token: await webhookSecret(env.TELEGRAM_BOT_TOKEN),
    allowed_updates: ['message', 'callback_query', 'my_chat_member'],
  });
  await tg(env, 'setMyCommands', {
    commands: [
      { command: 'today', description: 'Teachers: who to talk to. Students: what is due' },
      { command: 'app', description: 'Open the app' },
      { command: 'dashboard', description: 'Open the dashboard in your browser' },
      { command: 'switch', description: 'Change role (teacher / student)' },
      { command: 'help', description: 'What can I say?' },
    ],
  });
  if (origin.startsWith('https://')) {
    await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Open app', web_app: { url: origin } } });
  }
  return { bot: me.username, url: origin };
}

/** Runs `fill` only the first time a school of this name appears. */
async function addSchool(db: D1Database, name: string, fill: (schoolId: number) => Promise<void>) {
  if (await one(db, 'SELECT id FROM schools WHERE name = ?', name)) return;
  await run(db, `INSERT OR IGNORE INTO schools (name, created_at) VALUES (?,?)`, name, nowIso());
  await fill((await one<{ id: number }>(db, 'SELECT id FROM schools WHERE name = ?', name))!.id);
}

/** Fictional pilot data at the brief's size (see pilot.ts). Safe to run again: add a school here, run
 *  "First time" once more, and only the new one is created. */
export async function seedDemo(db: D1Database) {
  await addSchool(db, 'Greenfield Public School', async (green) => {
    const classes = { '8A': (await createClass(db, green, '8A'))!, '8B': (await createClass(db, green, '8B'))! };
    await createInvite(db, { schoolId: green, kind: 'coordinator', displayName: 'Meera' });
    // One invite per class a teacher has: opening each adds that class to their account.
    for (const t of PILOT_TEACHERS) {
      for (const c of t.classes) await createInvite(db, { schoolId: green, kind: 'teacher', classId: classes[c], subject: t.subject, displayName: t.name });
    }
    await addStudents(db, green, classes['8A'], PILOT_STUDENTS['8A']);
    await addStudents(db, green, classes['8B'], PILOT_STUDENTS['8B']);
  });

  // A second school, to show that nothing leaks across schools.
  await addSchool(db, 'Riverside High School', async (river) => {
    const r = (await createClass(db, river, '8A'))!;
    await createInvite(db, { schoolId: river, kind: 'teacher', classId: r, subject: 'Maths', displayName: 'Joseph Thomas' });
    await addStudents(db, river, r, ['Neha Verma']);
  });
}

export async function listOpenInvites(db: D1Database) {
  const bot = (await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = 'bot_username'`))?.value;
  const rows = await many<{ code: string; kind: string; display_name: string; subject: string | null; class_name: string | null; school: string }>(
    db,
    `SELECT i.code, i.kind, i.display_name, i.subject, c.name AS class_name, s.name AS school
       FROM invites i JOIN schools s ON s.id = i.school_id LEFT JOIN classes c ON c.id = i.class_id
      WHERE i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?
      ORDER BY s.id, CASE i.kind WHEN 'coordinator' THEN 0 WHEN 'teacher' THEN 1 ELSE 2 END, c.name, i.display_name`,
    nowIso(),
  );
  return rows.map((r) => ({
    school: r.school,
    role: r.kind,
    name: r.display_name,
    class: r.class_name,
    subject: r.subject,
    code: r.code,
    link: bot ? `https://t.me/${bot}?start=${r.code}` : null,
  }));
}

export async function runSetup(env: Env, action: string, origin: string) {
  if (action === 'init') return { ...(await connectBot(env, origin)) };
  if (action === 'reset') await dropSchema(env.DB);
  const bot = await connectBot(env, origin);
  if (action === 'seed' || action === 'reset') await seedDemo(env.DB);
  return { ...bot, invites: await listOpenInvites(env.DB) };
}
