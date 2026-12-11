// End-to-end run of the interview scenario on the real Workers runtime (`wrangler dev`,
// local D1), with a fake Telegram and a scripted model on localhost. No accounts needed.
//
//   npm run e2e            run the scenario, restart the Worker, check nothing was lost
//   npm run e2e -- --serve keep it running afterwards to poke at it
//
// The model here is a script, so this proves the plumbing, not language understanding.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { webhookSecret } from '../src/api/auth';
import { fakeModel } from '../test/helpers/fake-model';

const TOKEN = '123456:LOCAL-TEST-TOKEN';
const SETUP = 'local-setup-secret';
const [APP_PORT, TG_PORT, LLM_PORT] = [8787, 8788, 8789];
const APP = `http://127.0.0.1:${APP_PORT}`;
const STATE = '.wrangler/e2e';
const serve = process.argv.includes('--serve');

const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);
const photo = process.env.E2E_PHOTO ? readFileSync(process.env.E2E_PHOTO) : TINY_JPEG;

// ------------------------------------------------------------ fake services ---
interface Sent { chat_id: number; message_id: number; text: string; buttons: { text: string; callback_data?: string }[] }
const sent: Sent[] = [];
const names = new Map<number, string>();

const readBody = (req: IncomingMessage) =>
  new Promise<any>((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data.startsWith('{') ? JSON.parse(data) : {}));
  });

const telegram = createServer(async (req, res) => {
  if (req.url!.startsWith('/file/')) return void res.end(photo);
  const method = req.url!.split('/').pop()!;
  const body = await readBody(req);
  let result: unknown = true;
  if (method === 'getMe') result = { username: 'local_test_bot' };
  if (method === 'getFile') result = { file_path: 'photos/file_1.jpg' };
  if (method === 'sendMessage') {
    const buttons = (body.reply_markup?.inline_keyboard ?? []).flat();
    const message = { chat_id: body.chat_id, message_id: 5000 + sent.length, text: body.text, buttons };
    sent.push(message);
    const shown = buttons.length ? `\n      [${buttons.map((b: any) => b.text).join('] [')}]` : '';
    console.log(`   bot → ${names.get(body.chat_id)}: ${String(body.text).replace(/\n/g, '\n      ')}${shown}`);
    result = { message_id: message.message_id };
  }
  if (method === 'sendPhoto' || method === 'sendDocument' || method === 'sendVoice') {
    sent.push({ chat_id: body.chat_id, message_id: 5000 + sent.length, text: `[${method}] ${body.caption}`, buttons: [] });
    console.log(`   bot → ${names.get(body.chat_id)}: [${method}] ${body.caption}`);
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ok: true, result }));
});

let modelDown = false;
const model = createServer(async (req, res) => {
  const body = await readBody(req);
  res.setHeader('content-type', 'application/json');
  if (modelDown) return void res.writeHead(503).end('{"error":"model is down"}');
  if (req.url!.endsWith('/audio/transcriptions')) return void res.end(JSON.stringify({ text: 'stuck on question 5' }));
  const reply = fakeModel(body.messages[0].content, body.messages[1].content);
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
});

// ----------------------------------------------------------------- worker ---
let worker: ChildProcess | undefined;

async function startWorker() {
  const log = createWriteStream(`${STATE}/worker.log`, { flags: 'a' });
  const vars = {
    TELEGRAM_BOT_TOKEN: TOKEN, SETUP_SECRET: SETUP, LLM_API_KEY: 'local', DEMO_MODE: 'true',
    TELEGRAM_API_BASE: `http://127.0.0.1:${TG_PORT}`, LLM_BASE_URL: `http://127.0.0.1:${LLM_PORT}`,
  };
  worker = spawn('npx', [
    // --local leaves the AI binding unconnected, so no Cloudflare login is needed.
    'wrangler', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(APP_PORT), '--persist-to', `${STATE}/data`,
    '--test-scheduled', '--show-interactive-dev-session=false',
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  worker.stdout!.pipe(log);
  worker.stderr!.pipe(log);
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    if (await fetch(`${APP}/healthz`).then(() => true, () => false)) return;
  }
  throw new Error(`wrangler dev did not start; see ${STATE}/worker.log`);
}

async function stopWorker() {
  if (!worker?.pid) return;
  try { process.kill(-worker.pid, 'SIGTERM'); } catch { /* already gone */ }
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (!(await fetch(`${APP}/healthz`).then(() => true, () => false))) break;
  }
  worker = undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ acting users ---
const PEOPLE = {
  Meera: 1001, Anita: 1002, Vikram: 1004, Aarav: 2001, Diya: 2002,
} as const;
type Who = keyof typeof PEOPLE;
for (const [name, id] of Object.entries(PEOPLE)) names.set(id, name);

let updateId = Math.floor(Date.now() / 1000);
async function deliver(update: Record<string, unknown>) {
  const res = await fetch(`${APP}/telegram/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': await webhookSecret(TOKEN) },
    body: JSON.stringify(update),
  });
  if (!res.ok) throw new Error(`webhook ${res.status}`);
}
const from = (who: Who) => ({ id: PEOPLE[who], first_name: who });
const chat = (who: Who) => ({ id: PEOPLE[who], type: 'private' });

/** Returns what this person was sent as a result. */
async function say(who: Who, text: string, extra: Record<string, unknown> = {}) {
  console.log(`\n${who}: ${text || '[photo]'}`);
  const start = sent.length;
  const id = ++updateId;
  await deliver({ update_id: id, message: { message_id: id, from: from(who), chat: chat(who), ...(text ? { text } : {}), ...extra } });
  return sent.slice(start).filter((m) => m.chat_id === PEOPLE[who]);
}

async function press(who: Who, label: string) {
  const button = [...sent].reverse().filter((m) => m.chat_id === PEOPLE[who]).flatMap((m) => m.buttons).find((b) => b.text.includes(label));
  if (!button?.callback_data) throw new Error(`${who} has no "${label}" button`);
  console.log(`\n${who} taps [${button.text}]`);
  const start = sent.length;
  const id = ++updateId;
  await deliver({ update_id: id, callback_query: { id: String(id), from: from(who), data: button.callback_data, message: { message_id: 1, chat: chat(who) } } });
  return sent.slice(start).filter((m) => m.chat_id === PEOPLE[who]);
}

export function initData(who: Who) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), query_id: 'local', user: JSON.stringify(from(who)) });
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

async function api(who: Who, path: string, body?: unknown) {
  const res = await fetch(`${APP}/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `tma ${initData(who)}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

// ----------------------------------------------------------------- checks ---
let failures = 0;
function check(what: string, ok: boolean) {
  if (!ok) failures++;
  console.log(`   ${ok ? '✔' : '✘ FAILED:'} ${what}`);
}
const heading = (t: string) => console.log(`\n━━━ ${t} ━━━`);
const last = (m: Sent[]) => m.at(-1)?.text ?? '';

async function scenario() {
  heading('Setup (fresh database, seed data)');
  const setup = await fetch(`${APP}/admin/setup`, { method: 'POST', body: JSON.stringify({ secret: SETUP, action: 'reset' }) }).then((r) => r.json() as any);
  const code = (name: string) => setup.invites.find((i: any) => i.name === name).code;
  const pilot = setup.invites.filter((i: any) => i.school === 'Greenfield Public School');
  check('seeded at the pilot size: 62 students, 6 subject teachers',
    pilot.filter((i: any) => i.role === 'student').length === 62 && new Set(pilot.filter((i: any) => i.role === 'teacher').map((i: any) => i.name)).size === 6);
  const join = async (who: Who, name: string) => {
    await say(who, `/start ${code(name)}`);
    return press(who, 'Yes');
  };

  heading('1. One teacher, two students: one linked, one not yet');
  await join('Meera', 'Meera');
  const school = (await api('Meera', '/me')).body.coordinator[0].schoolId;
  await api('Meera', `/coordinator/schools/${school}/settings`, { quietStart: '00:00', quietEnd: '00:00' });
  console.log('   (quiet hours switched off so this run behaves the same at any time of day)');
  await join('Anita', 'Anita Rao');
  await join('Aarav', 'Aarav Sharma');

  heading('2. Assign with a relative deadline, then change it');
  const draft = await say('Anita', '8B maths: do exercise 4.2 q1 to q8, bring it day after. Those who did the extra sheet last week can skip q8.');
  check('draft shown for confirmation', last(draft).includes('Draft for 8B') && last(draft).includes('Whole class (31) — 30 not joined yet'));
  await press('Anita', 'Send to students');
  await say('Anita', 'Change of plan, maths is due Friday now');
  const changed = await press('Anita', 'Apply');
  check('change applied', last(changed).includes('Updated'));

  heading('3. One student reports progress, then is stuck; the other joins and stays silent');
  await say('Aarav', 'working on it, done 3 questions');
  const stuck = await say('Aarav', 'stuck on question 5, not understanding the formula');
  check('teacher is named in the reply to the stuck student', last(stuck).includes('Anita Rao'));
  const diya = await join('Diya', 'Diya Reddy');
  check('the late joiner receives the open task', diya.some((m) => m.text.includes('Exercise 4.2')));

  heading('4. Reminder job, five hours later: blocked and silent are treated differently');
  await say('Anita', '/remind');
  const before = sent.length;
  await press('Anita', '+5 hours');
  const after = sent.slice(before);
  check('blocked student gets a supportive check-in', after.some((m) => m.chat_id === PEOPLE.Aarav && m.text.includes('teacher knows')));
  check('silent student gets a "did you see this" nudge', after.some((m) => m.chat_id === PEOPLE.Diya && m.text.includes('did you see')));
  check('teacher is told the blocked student is still waiting', after.some((m) => m.chat_id === PEOPLE.Anita && m.text.includes('still stuck')));

  heading('5. Submit a photo, get feedback, see it in the Mini App');
  const received = await say('Aarav', '', { photo: [{ file_id: 'photo-file-1', file_unique_id: 'photo-1' }] });
  check('submission confirmed', last(received).includes('Received for'));
  await press('Anita', 'Give feedback');
  await say('Anita', 'Good work. Check the sign in question 5.');
  await press('Anita', 'Complete');
  check('student received the feedback', sent.some((m) => m.chat_id === PEOPLE.Aarav && m.text.includes('Check the sign')));
  const me = (await api('Aarav', '/me')).body.students[0].studentId;
  const mine = (await api('Aarav', `/student/${me}/work`)).body;
  check('student Mini App shows Done with feedback', mine.done[0]?.status === 'completed' && mine.done[0]?.feedback.length === 1);
  const tasks = (await api('Anita', '/teacher/assignments')).body.assignments;
  check('teacher Mini App shows 1 done, 1 no reply', tasks[0]?.completed === 1 && tasks[0]?.silent === 1);

  heading('6. Wrong people are refused by the server');
  await join('Vikram', 'Vikram Das');
  check("8A teacher cannot open 8B's assignment (404)", (await api('Vikram', `/teacher/assignments/${tasks[0].id}`)).status === 404);
  check('a student cannot use teacher routes (404)', (await api('Aarav', `/teacher/assignments/${tasks[0].id}`)).status === 404);
  const refused = await say('Vikram', '8B: do exercise 4.2 tomorrow');
  check('8A teacher cannot assign to 8B in chat', last(refused).includes('don’t teach 8B'));

  heading('7. The model is down: the teacher is told, nothing is sent, the form still works');
  modelDown = true;
  const fallback = await say('Anita', '8B: read chapter 3 by Friday');
  check('teacher is told nothing was sent and offered the form', last(fallback).includes('Nothing was sent') && fallback.some((m) => m.buttons.length));
  modelDown = false;

  heading('Restart the Worker: state survives, the job resumes, nothing is sent twice');
  await stopWorker();
  await startWorker();
  const countBefore = sent.length;
  const tick = await fetch(`${APP}/__scheduled?cron=*+*+*+*+*`);
  await sleep(1500);
  const again = (await api('Anita', '/teacher/assignments')).body.assignments;
  check('scheduled handler ran', tick.ok && !!(await fetch(`${APP}/healthz`).then((r) => r.json() as any)).lastJobRun);
  check('assignment state is still there', again[0]?.completed === 1);
  check('no duplicate messages after restart', sent.length === countBefore);
}

async function main() {
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });
  await new Promise<void>((r) => telegram.listen(TG_PORT, '127.0.0.1', r));
  await new Promise<void>((r) => model.listen(LLM_PORT, '127.0.0.1', r));
  await startWorker();
  await scenario();
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll end-to-end checks passed.');
  if (serve) {
    console.log(`\nSERVING ${APP} (Ctrl+C to stop)`);
    return;
  }
  await stopWorker();
  telegram.close();
  model.close();
  process.exit(failures ? 1 : 0);
}

process.on('SIGINT', () => void stopWorker().then(() => process.exit(0)));
process.on('SIGTERM', () => void stopWorker().then(() => process.exit(0)));
main().catch(async (err) => {
  console.error(err);
  await stopWorker();
  process.exit(1);
});
